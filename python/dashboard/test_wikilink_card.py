"""Tests for routes/wikilink_card.py: the script is stood in for, the routes are the real ones on a small app."""
import json
import shutil
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

from flask import Flask

sys.path.insert(0, str(Path(__file__).resolve().parent))
from routes import wikilink_card  # noqa: E402

# Runs the page's own script over a stand-in document and prints every line of text the card shows.
_DRAW = r"""
const [script, data] = JSON.parse(require('fs').readFileSync(0, 'utf8'));
const node = () => ({ children: [], textContent: '', className: '', appendChild(c) { this.children.push(c); }, addEventListener() {} });
const nodes = { card: node(), errors: node(), refresh: node() };
global.document = { getElementById: (id) => nodes[id], createElement: node };
global.fetch = () => Promise.resolve({ json: () => Promise.resolve(data) });
eval(script);
setImmediate(() => {
  const out = [];
  const walk = (n) => { if (n.textContent) out.push([n.textContent, n.className]); n.children.forEach(walk); };
  walk(nodes.card);
  console.log(JSON.stringify({ card: nodes.card.className, rows: out }));
});
"""


def _script_of(page):
    return page.split("<script>")[1].split("</script>")[0]


def _page(client):
    return _script_of(client.get("/wikilink-card").get_data(as_text=True))


def _draw(script, **data):
    answer = {"ok": True, "folders": [], "callers": [], "batch": None, **data}
    done = subprocess.run([shutil.which("node"), "-e", _DRAW], input=json.dumps([script, answer]), capture_output=True, text=True, check=True)
    drawn = json.loads(done.stdout)
    return drawn["card"], [(text, cls) for text, cls in drawn["rows"]]


CHECKED_FOLDER = {"folder": "F", "state": "checked", "dangling": 0, "ambiguous": 0, "unresolved": 0, "at": "2026-12-01T10:00:00Z"}
UNKNOWN_FOLDER = {"folder": "G", "state": "weird"}
ISLAND_REPOS = [
    {"name": "bad", "state": "checked", "files": 9, "reachable": 7, "islands": 2, "brokenLinks": [], "since": "T1"},
    {"name": "fine", "state": "checked", "files": 9, "reachable": 9, "islands": 0, "brokenLinks": [], "since": "T1"},
]


class WikilinkCardRoutes(unittest.TestCase):
    def setUp(self):
        app = Flask(__name__, template_folder=str(Path(wikilink_card.__file__).resolve().parents[1] / "templates"))
        app.register_blueprint(wikilink_card.wikilink_card_bp)
        self.client = app.test_client()
        self.calls = []

    def _answering(self, stdout):
        def run(cmd, **kw):
            self.calls.append((cmd[-1], kw.get("input")))
            return subprocess.CompletedProcess(cmd, 0, stdout=stdout, stderr="")
        return mock.patch.object(wikilink_card.subprocess, "run", run)

    def test_the_page_is_one_column_for_a_phone(self):
        page = self.client.get("/wikilink-card").get_data(as_text=True)
        self.assertIn('content="width=device-width, initial-scale=1"', page)
        for label in ("Approve", "Change", "Callers still on the old link code", "Unchecked since"):
            self.assertIn(label, page)

    def _drawn(self, **data):
        page = self.client.get("/wikilink-card").get_data(as_text=True)
        script = page.split("<script>")[1].split("</script>")[0]
        answer = {"ok": True, "folders": [], "callers": [], "batch": None, **data}
        done = subprocess.run([shutil.which("node"), "-e", _DRAW], input=json.dumps([script, answer]), capture_output=True, text=True, check=True)
        drawn = json.loads(done.stdout)
        return drawn["card"], [text for text, _ in drawn["rows"]]

    def test_the_counts_are_rows_per_repo(self):
        repos = [
            {"name": "one", "state": "checked", "files": 9, "reachable": 7, "islands": 2, "brokenLinks": ["doc/x"], "missingDescriptions": 1, "since": "T1"},
            {"name": "two", "state": "unchecked", "since": "T2", "reason": "no command"},
        ]
        card, rows = self._drawn(repos=repos)
        self.assertEqual(card, "card attention")
        for row in ("one", "9 files, 7 reachable, 2 islands", "1 descriptions missing", "Broken link: doc/x", "Since T1", "two", "Unchecked since T2: no command"):
            self.assertIn(row, rows)
        many = [{**repos[0], "name": "r%d" % i, "islands": 0, "brokenLinks": []} for i in range(40)]
        card, rows = self._drawn(repos=many, maps={"state": "known", "at": "T", "missing": [], "failing": [], "unchecked": []})
        self.assertEqual((card, sum(r.endswith("0 islands") for r in rows)), ("card", 40))

    def test_absent_or_empty_counts_are_said_in_words(self):
        card, rows = self._drawn()
        self.assertEqual(card, "card attention")
        self.assertIn("The counts are not in the card answer: not checked.", rows)
        self.assertIn("No repo has been counted yet.", self._drawn(repos=[])[1])

    def test_repos_without_a_map_are_counted_then_listed_then_the_failures(self):
        missing = [{"name": "m%d" % i, "since": "T%d" % i} for i in range(30)]
        failure = {
            "name": "one",
            "files": ["a.js -> a.js"],
            "ranges": ["b.js:1-9"],
            "links": ["row x: [[doc/y]]"],
        }
        unchecked = {"name": "two", "reason": "no command"}
        maps = {"state": "known", "at": "T9", "missing": missing, "failing": [failure], "unchecked": [unchecked]}
        card, rows = self._drawn(repos=[], maps=maps)
        self.assertEqual(card, "card attention")
        start = rows.index("30 repos without a map")
        listed = rows[start + 1:start + 31]
        self.assertEqual(listed, ["m%d: no map since T%d" % (i, i) for i in range(30)])
        expected = [
            "one: map failures",
            "File: a.js -> a.js",
            "Range: b.js:1-9",
            "Link: row x: [[doc/y]]",
            "two: not checked: no command",
        ]
        for row in expected:
            self.assertIn(row, rows)
        self.assertGreater(rows.index("one: map failures"), start)
        self.assertGreater(start, rows.index("Files within three steps of the system index"))

    def test_an_unknown_map_status_is_said_in_words(self):
        card, rows = self._drawn(repos=[], maps={"state": "unknown", "reason": "nothing recorded"})
        self.assertEqual(card, "card attention")
        self.assertIn("Which repos have a codebase map is unknown: nothing recorded", rows)
        self.assertIn("Which repos have a codebase map is unknown: it is not in the card answer", self._drawn(repos=[])[1])

    def test_the_card_is_the_scripts_answer(self):
        with self._answering('{"ok":true,"folders":[],"callers":[],"batch":null}\n'):
            got = self.client.get("/api/wikilink-card")
        self.assertEqual((got.status_code, got.get_json()["folders"]), (200, []))
        self.assertEqual(self.calls, [("card", None)])

    def test_a_failure_is_said(self):
        with self._answering('{"ok":false,"detail":"WIKILINK_BIN is not set"}'):
            got = self.client.get("/api/wikilink-card")
        self.assertEqual((got.status_code, got.get_json()["detail"]), (500, "WIKILINK_BIN is not set"))
        with self._answering(""):
            got = self.client.get("/api/wikilink-card")
        self.assertIn("did not answer", got.get_json()["detail"])

    def test_approve_and_change_are_passed_on_and_a_refusal_is_409(self):
        with self._answering('{"ok":true}'):
            got = self.client.post("/api/wikilink-card/batch", json={"id": "b1", "action": "change", "note": "n"})
        self.assertEqual(got.status_code, 200)
        self.assertEqual(self.calls[0][0], "answer")
        self.assertEqual(json.loads(self.calls[0][1]), {"id": "b1", "action": "change", "note": "n"})
        with self._answering('{"ok":false,"detail":"no batch b1"}'):
            got = self.client.post("/api/wikilink-card/batch", json={"id": "b1", "action": "approve"})
        self.assertEqual((got.status_code, got.get_json()["detail"]), (409, "no batch b1"))

    def test_a_bad_body_never_reaches_the_script(self):
        with self._answering('{"ok":true}'):
            for body in ({"id": "b1", "action": "apply"}, {"action": "approve"}, ["b1"]):
                self.assertEqual(self.client.post("/api/wikilink-card/batch", json=body).status_code, 400)
            self.assertEqual(self.client.post("/api/wikilink-card/batch", data="id=b1").status_code, 400)
        self.assertEqual(self.calls, [])

    def test_a_skipped_copy_shows_its_node_repo_and_reason(self):
        skipped = [{"nodeId": "n1", "repo": "alpha", "reason": "dirty checkout"}]
        card, rows = self._drawn(repos=[], skipped=skipped)
        self.assertEqual(card, "card attention")
        line = [r for r in rows if r.startswith("Skipped:")]
        self.assertEqual(line, ["Skipped: node n1, repo alpha: dirty checkout"])

    def test_a_skipped_reason_is_shown_as_text_not_markup(self):
        skipped = [{"nodeId": "n1", "repo": "alpha", "reason": "<script>x</script>"}]
        _, rows = self._drawn(repos=[], skipped=skipped)
        self.assertIn("Skipped: node n1, repo alpha: <script>x</script>", rows)
        page = self.client.get("/wikilink-card").get_data(as_text=True)
        self.assertNotIn("innerHTML", page)

    def test_no_skipped_rows_draws_no_skipped_line(self):
        for extra in ({}, {"skipped": []}):
            _, rows = self._drawn(repos=[], **extra)
            self.assertEqual([r for r in rows if r.startswith("Skipped:")], [])

    def test_a_checked_folder_shows_its_time_in_local_time_not_raw(self):
        _, pairs = _draw(_page(self.client), folders=[CHECKED_FOLDER])
        checked = [text for text, _ in pairs if text.startswith("Checked ")]
        self.assertEqual(len(checked), 1)
        self.assertNotIn("2026-12-01T10", checked[0])

    def test_islands_are_marked_bad_only_when_there_are_some(self):
        _, pairs = _draw(_page(self.client), repos=ISLAND_REPOS)
        self.assertEqual([c for t, c in pairs if t == "9 files, 7 reachable, 2 islands"], ["bad"])
        self.assertEqual([c for t, c in pairs if t == "9 files, 9 reachable, 0 islands"], [""])

    def test_an_unknown_folder_state_is_said_in_a_bad_row(self):
        _, pairs = _draw(_page(self.client), folders=[UNKNOWN_FOLDER])
        self.assertIn(("Unchecked: no readable check record yet", "bad"), pairs)

    def test_each_removed_behaviour_is_caught(self):
        script = _page(self.client)

        def shows_local_date(pairs):
            return any(text.startswith("Checked ") and "2026-12-01T10" not in text for text, _ in pairs)

        def marks_islands(pairs):
            return [c for t, c in pairs if t == "9 files, 7 reachable, 2 islands"] == ["bad"] and [c for t, c in pairs if t == "9 files, 9 reachable, 0 islands"] == [""]

        def says_unknown(pairs):
            return ("Unchecked: no readable check record yet", "bad") in pairs

        mutants = [
            ("new Date(t).toLocaleString()", "text", {"folders": [CHECKED_FOLDER]}, shows_local_date),
            ("r.islands ? 'bad' : undefined", "undefined", {"repos": ISLAND_REPOS}, marks_islands),
            ("    } else {\n      box.appendChild(el('div', 'Unchecked: no readable check record yet', 'bad'));\n    }", "    }", {"folders": [UNKNOWN_FOLDER]}, says_unknown),
        ]
        for old, new, answer, holds in mutants:
            with self.subTest(old=old):
                self.assertEqual(script.count(old), 1)
                _, pairs = _draw(script, **answer)
                self.assertTrue(holds(pairs))
                _, mutated = _draw(script.replace(old, new, 1), **answer)
                self.assertFalse(holds(mutated))

    def test_the_dashboard_registers_the_routes(self):
        source = (Path(wikilink_card.__file__).resolve().parents[1] / "app.py").read_text()
        self.assertIn("app.register_blueprint(wikilink_card_bp)", source)


class WikilinkCardMachines(unittest.TestCase):
    """The machine rows, drawn by the page's own script over the template as it is on disk."""

    def setUp(self):
        self.page = (Path(wikilink_card.__file__).resolve().parents[1] / "templates" / "wikilink_card.html").read_text()

    def _rows(self, **data):
        return [text for text, _ in _draw(_script_of(self.page), **data)[1]]

    def test_each_machine_is_one_row(self):
        rows = self._rows(machines={"state": "known", "rows": [
            {"name": "alpha", "indexed": True, "folders": 12, "indexedAt": "not-a-date"},
            {"name": "beta", "indexed": False, "folders": None, "indexedAt": None},
            {"name": "gamma", "indexed": True, "folders": None, "indexedAt": None},
        ]})
        for row in ("Machines", "alpha: 12 folders indexed, last indexed not-a-date", "beta: not indexed yet",
                    "gamma: number of folders unknown, last indexed date unknown"):
            self.assertIn(row, rows)

    def test_none_and_unknown_are_said(self):
        self.assertIn("No machine is listed in the system index yet.", self._rows(machines={"state": "none"}))
        self.assertIn("Which machines are indexed is unknown: no read", self._rows(machines={"state": "unknown", "reason": "no read"}))

    def test_the_card_stays_one_column_for_a_phone(self):
        self.assertIn('content="width=device-width, initial-scale=1"', self.page)
        self.assertNotIn("<table", self.page)


if __name__ == "__main__":
    unittest.main()
