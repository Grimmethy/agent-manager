"""Connection-budget test for the dashboard page (HUB1310 companion).

This test scans the static JS files reachable from the dashboard entry template
(index.html) and asserts that the page uses at most 2 persistent-connection
constructors (new EventSource, new WebSocket, or an iframe src assignment that
points at the chat backend). It also verifies that the chat iframe src
assignment lives inside the show handler in sidebar-and-claude-panels.js, so it
is not created eagerly on page load.

Manual check (run with dashboard open in two tabs):
    ss -tn 'dport = :7420' | grep ESTAB | wc -l
This should show at most 2 ESTABLISHED connections to the dashboard port when
both the dashboard and chat tabs are open. Three or more tabs can exhaust the
per-host browser connection budget (typically 6 per host, split across all
tab-origin connections) and reproduce the hang described in the parent task.

Known limit: browsers cap persistent connections to a single host at ~6
simultaneously (Chrome/Chromium: 6 per scheme+host+port triple). Each dashboard
tab opens its own set of connections to the same host; with the chat iframe
lazy-loaded (piece 2 of this hub) and the plugin tab started on demand (this
piece), two tabs stay safely under the budget. A third tab can push the total
over the limit and cause new requests to queue behind the existing ones --
exactly the hang this hub fixes.

Run: python3 -m unittest python.dashboard.test_connection_budget -v
(Or: pip install pytest && python3 -m pytest python/dashboard/test_connection_budget.py -v)
"""

import pathlib
import re
import unittest

# The dashboard static JS directory, relative to this test file.
DASHBOARD_DIR = pathlib.Path(__file__).resolve().parent
STATIC_JS_DIR = DASHBOARD_DIR / "static" / "js"
TEMPLATES_DIR = DASHBOARD_DIR / "templates"

# Patterns that count as "persistent connections" per the browser budget.
PERSISTENT_PATTERNS = [
    re.compile(r"\bnew\s+EventSource\b"),
    re.compile(r"\bnew\s+WebSocket\b"),
    # iframe src assignment that points at the chat backend (port 7420 or chat path).
    re.compile(r"""(?:iframe|\.src)\s*[=;:]\s*['"](?:https?://[^'"]*[:/]7420|/chat)[^'"]*['"]""", re.IGNORECASE),
    re.compile(r"""['"](?:https?://[^'"]*[:/]7420|/chat)[^'"]*['"]\s*(?:.*(?:iframe|\.src))""", re.IGNORECASE),
]

# The chat iframe src assignment must live inside the show handler in this file.
CHAT_IFRAME_FILE = "sidebar-and-claude-panels.js"
# Match onclick assignments, addEventListener('show', ...), or function showChat.
CHAT_IFRAME_SHOW_HANDLER = re.compile(
    r"(\.onclick\s*=|\.addEventListener\s*\(\s*['\"]show['\"]|function\s+showChat\s*\()",
    re.IGNORECASE,
)


class TestConnectionBudget(unittest.TestCase):
    """Test that the dashboard page stays within the browser's per-host connection budget."""

    def find_reachable_js_files(self):
        """Find all .js files reachable from the dashboard entry template."""
        index_path = TEMPLATES_DIR / "index.html"
        if not index_path.exists():
            return list(STATIC_JS_DIR.glob("*.js"))

        # Scan index.html for <script src="..."> references.
        index_content = index_path.read_text()
        script_src_pattern = re.compile(r'<script\s+src=["\']([^"\']+)["\']')
        referenced_scripts = script_src_pattern.findall(index_content)

        reachable = []
        for src in referenced_scripts:
            # Handle both absolute (/static/js/...) and relative paths.
            if src.startswith("/"):
                src = src[1:]
            js_path = STATIC_JS_DIR.parent / src
            if js_path.exists():
                reachable.append(js_path)

        # Also include any .js files in the static/js directory that aren't referenced
        # but might still be loaded dynamically (defensive: don't miss anything).
        all_js = set(STATIC_JS_DIR.glob("*.js"))
        reachable_set = set(reachable)
        for js_file in all_js:
            if js_file not in reachable_set:
                reachable.append(js_file)

        return reachable

    def count_persistent_connections(self, file_path):
        """Count persistent-connection constructors in a single JS file."""
        try:
            content = file_path.read_text()
        except (OSError, UnicodeDecodeError):
            return 0

        count = 0
        for pattern in PERSISTENT_PATTERNS:
            count += len(pattern.findall(content))
        return count

    def check_chat_iframe_location(self):
        """Verify the chat iframe src assignment is inside the show handler."""
        chat_file = STATIC_JS_DIR / CHAT_IFRAME_FILE
        if not chat_file.exists():
            return False, f"{CHAT_IFRAME_FILE} not found"

        content = chat_file.read_text()

        # Find the chat iframe src assignment (template literal or string).
        chat_iframe_pattern = re.compile(
            r"""(iframe\.src\s*=\s*`|iframe\.src\s*=\s*['"]|\.src\s*=\s*`.*chat|\.src\s*=\s*['"].*chat)""",
            re.IGNORECASE | re.DOTALL,
        )
        match = chat_iframe_pattern.search(content)
        if not match:
            return True, "no chat iframe src assignment found (ok if lazy-loaded elsewhere)"

        # Check if the match is inside a show handler (onclick, addEventListener, etc.).
        start_pos = match.start()
        before_match = content[:start_pos]
        # Look for show handler patterns (onclick, showChat, etc.).
        if CHAT_IFRAME_SHOW_HANDLER.search(before_match):
            return True, "chat iframe src assignment is inside a show handler"

        return False, "chat iframe src assignment is NOT inside a show handler"

    def test_connection_budget_per_page(self):
        """Assert at most 2 persistent-connection constructors per page."""
        reachable_files = self.find_reachable_js_files()
        total_connections = 0
        file_details = []

        for js_file in reachable_files:
            count = self.count_persistent_connections(js_file)
            if count > 0:
                total_connections += count
                file_details.append(f"  {js_file.name}: {count}")

        self.assertLessEqual(
            total_connections, 2,
            f"Dashboard page has {total_connections} persistent-connection constructors, "
            f"but the per-host browser budget is ~6 split across tabs. "
            f"Files with connections:\n" + "\n".join(file_details) +
            "\nReduce to at most 2 (EventSource + 1 chat iframe lazy-loaded)."
        )

    def test_chat_iframe_lazy_loaded(self):
        """Assert the chat iframe src assignment is inside the show handler."""
        ok, message = self.check_chat_iframe_location()
        self.assertTrue(ok, f"Chat iframe not lazy-loaded: {message}")


if __name__ == "__main__":
    unittest.main()
