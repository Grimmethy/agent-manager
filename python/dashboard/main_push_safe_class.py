"""The safe diff classes of the main-push gate: when a worker `merge` verdict is enough (owner decision 2026-11-10, "option 2").

The merge-ready checker worker (agent-manager-pipeline-ops, src/checker-execute.js) records `merge` verdicts with source `worker` for docs-only, tests-only and new-files-only branches, and the merger
worker then asks the dashboard to merge them. The gate (main_push_rules.py) accepts such a verdict ONLY when it re-derives the class from the diff itself, here, with the same rules as classOf in
pipeline-ops src/checker-evidence.js: it never trusts a class the worker wrote. Everything else still needs a chat or manual verdict.
"""
import re

CHECKER_PREFIX = "Merge-ready checker worker"
# The first reason the checker's code class writes (pipeline-ops src/checker-decide.js, only when its trial facts are all clean: trial merge clean, no new failures, invariants held, every mutant killed).
# Owner decision 2026-12-02 ("Proceed as proposed"): a checker merge that carries this sentence is READY for a class 'other' diff too; every other refusal stays.
CODE_CHECKED_PREFIX = CHECKER_PREFIX + " (deterministic): code-checked: class other, trial merge clean, no new failures, invariants held, every mutant killed"
# The checker's other code-checked MERGE wording (2026-12-10, owner: "huge pipeline blocking friction"): pipeline-ops src/checker-decide.js also merges with
# "code-checked: class other, trial merge clean of new failures, merged with a test follow-up (<gaps>)" when its code route says merge and it files a test task for
# surviving mutants. Accepting only the sentence above refused every one of those (MAIN_PUSH_NOT_READY, then the merger dropped them for the owner). Exactly these
# two sentences qualify; a near-miss, the shadow ("would merge ...") and the needs-work wording do not.
CODE_CHECKED_FOLLOW_UP_PREFIX = CHECKER_PREFIX + " (deterministic): code-checked: class other, trial merge clean of new failures, merged with a test follow-up"
CODE_CHECKED_PREFIXES = (CODE_CHECKED_PREFIX, CODE_CHECKED_FOLLOW_UP_PREFIX)
SAFE_WORKER_CLASSES = ("docs-only", "tests-only", "new-files-only")
# Generated index pages under docs/index/: their names contain design keywords (e.g. `-design-`, `-adr.md`), but they are docs, so the design match skips this prefix.
DOCS_INDEX_PREFIX = "docs/index/"

_DOC = re.compile(r"\.(md|txt|rst)$", re.I)
_TEST_DIR = re.compile(r"(^|/)tests?/")
_TEST_FILE = re.compile(r"(\.test\.(js|mjs|cjs|ts|tsx)$)|((^|/)test_[^/]*\.py$)|(_test\.py$)")
DESIGN_PATH = re.compile(r"(^|[/_.-])(decisions?|adr|design|spec|specs|proposals?|rfc|roadmap|plans?)([/_.-]|$)", re.I)
# The paths no branch may add or change: the same list as pipeline-ops src/forbidden-paths.js.
FORBIDDEN_PATTERNS = [
    re.compile(r"(^|/)node_modules(/|$)"), re.compile(r"(^|/)\.venv(/|$)"), re.compile(r"(^|/)queue/"), re.compile(r"(^|/)\.env($|\.)"),
    re.compile(r"(^|/)(secrets?|credentials?)(\.|/|$)", re.I), re.compile(r"(^|/)(plugins|projects|lanes)\.json$"), re.compile(r"(^|/)agent-manager\.env"),
    re.compile(r"\.pem$"), re.compile(r"(^|/)id_(rsa|ed25519)"),
]


def _is_doc(path):
    return bool(_DOC.search(path)) or path.startswith("docs/")


def _is_test(path):
    return bool(_TEST_DIR.search(path) or _TEST_FILE.search(path))


def _design_match(path):
    """True when the design-keyword regex applies to `path`. The docs/index/ prefix is tested first and exempts the path."""
    if path.startswith(DOCS_INDEX_PREFIX):
        return False
    return bool(DESIGN_PATH.search(path))


def classify_changes(changes, deletions=0):
    """The diff class of `changes`, a list of (status letter, path) pairs from `git diff --name-status --no-renames`; `deletions` is the number of deleted lines."""
    added = [p for s, p in changes if s == "A"]
    deleted = [p for s, p in changes if s == "D"]
    edited = [p for s, p in changes if s not in ("A", "D")]
    everything = added + edited + deleted
    if not everything:
        return "other"
    if all(_is_doc(p) and not _design_match(p) for p in everything):
        return "docs-only"
    if all(_TEST_FILE.search(p) for p in everything) and not deletions > 0:
        return "tests-only"
    if not edited and not deleted and any(not _is_doc(p) and not _is_test(p) for p in added):
        return "new-files-only"
    return "other"


def forbidden_changed(changes):
    """The forbidden paths a branch adds or changes; a deleted path is never listed (deleting one is how a violation is repaired)."""
    return [p for s, p in changes if s != "D" and any(r.search(p) for r in FORBIDDEN_PATTERNS)]


def _default_base(run_git, repo_root):
    try:
        return run_git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], repo_root).strip()
    except (RuntimeError, OSError):
        pass
    for candidate in ("origin/master", "origin/main"):
        try:
            run_git(["rev-parse", "--verify", "--quiet", candidate], repo_root)
            return candidate
        except (RuntimeError, OSError):
            continue
    raise RuntimeError("no default branch ref (origin/HEAD, origin/master or origin/main) to diff against")


def read_diff_facts(run_git, repo_root, head_sha):
    """{"class", "files", "forbidden", "base"} for `head_sha` against the default branch. Raises on any git failure (the caller fails closed)."""
    base = _default_base(run_git, repo_root)
    span = f"{base}...{head_sha}"
    changes = []
    for line in run_git(["diff", "--name-status", "--no-renames", span], repo_root).splitlines():
        status, _, path = line.partition("\t")
        if status and path:
            changes.append((status[0], path))
    deletions = 0
    for line in run_git(["diff", "--numstat", span], repo_root).splitlines():
        parts = line.split("\t")
        if len(parts) >= 3 and parts[1].isdigit():
            deletions += int(parts[1])
    return {"class": classify_changes(changes, deletions), "files": len(changes), "forbidden": forbidden_changed(changes), "base": base}


def worker_class_applies(record, loader):
    """True when this verdict is the checker worker's own `merge` and a diff loader was supplied, i.e. the safe-class rule is the one to apply."""
    if loader is None or record.get("source") != "worker":
        return False
    reasons = record.get("reasons")
    first = reasons[0] if isinstance(reasons, list) and reasons else ""
    return isinstance(first, str) and first.startswith(CHECKER_PREFIX)


def code_checked_applies(record):
    """True when this checker worker merge is the code class's own: its first reason starts with one of CODE_CHECKED_PREFIXES (the two merge wordings; see above)."""
    reasons = record.get("reasons")
    first = reasons[0] if isinstance(reasons, list) and reasons else ""
    return isinstance(first, str) and first.startswith(CODE_CHECKED_PREFIXES)


def unsafe_reason(loader, allow_other=False):
    """Why the diff is not a safe worker class (None when it is), plus the facts: (reason or None, facts or None). A diff that cannot be read is unsafe.
    allow_other (a code-checked checker merge, see code_checked_applies) also accepts the class 'other'; forbidden paths and an unreadable diff are refused all the same."""
    try:
        facts = loader()
    except Exception as exc:  # noqa: BLE001 -- fail closed on any error reading the diff
        return f"the diff could not be read ({exc})", None
    if facts["forbidden"]:
        return f"the branch adds or changes forbidden paths: {', '.join(facts['forbidden'][:5])}", facts
    if facts["class"] not in SAFE_WORKER_CLASSES and not (allow_other and facts["class"] == "other"):
        return f"the diff class is '{facts['class']}', not one of {', '.join(SAFE_WORKER_CLASSES)}: a person must read it", facts
    return None, facts


def forbidden_reason(loader):
    """Why a worker merge is refused on the paths it touches (None when it is fine): a forbidden path, or a diff that cannot be read (fail closed)."""
    try:
        facts = loader()
    except Exception as exc:  # noqa: BLE001 -- fail closed on any error reading the diff
        return f"the diff could not be read ({exc})"
    if facts["forbidden"]:
        return f"the branch adds or changes forbidden paths: {', '.join(facts['forbidden'][:5])}"
    return None
