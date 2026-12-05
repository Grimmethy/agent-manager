"""Redundancy checks for the Unmerged Branches tab: flag branches that are provably not worth merging.

Two deterministic signals, both feeding the card verdict in branch_verdicts.py (red = discard, yellow = needs-work):

1. RECURRING CANDIDATES (agent/triage-queue). The rolling triage branch appends refactor candidates to
   Docs/*_CANDIDATES.md. The candidate dedupe keys on file + first identifier, so a candidate filed under a file path
   that later moved (AC-198 applyBrainDumpSort vs the older AC-10) slips through. Here a candidate is a duplicate when
   its FUNCTION NAME, taken from the heading, already appears in a candidate heading on master, whatever file it names.
   Every added candidate a duplicate -> discard; a mix -> needs-work naming the new ones (so a genuinely new candidate
   like AC-197 is not thrown away with its duplicates).

2. SUPERSEDED ALTERNATIVES. Two open branches from DIFFERENT hubs that cannot both merge (they conflict with each
   other) are alternatives. If one actually rewires code (removes non-comment, non-export lines) and the other only
   adds unused helpers, the add-only one is superseded -> discard. Two add-only alternatives, or two rewiring ones, stay
   needs-work with the rival named: which to keep is a human call. Same-hub branches are never alternatives (stacked
   siblings legitimately touch the same lines), and a branch with no hub label is never compared.

What this does NOT do: an equivalent change that already landed on master under different code (an "already merged
rival") is not detectable without judging intent; that stays with the chat verifier (verify-unmerged-branches skill),
which records it as a discard verdict.

Standalone like branch_removals.py / branch_verdicts.py: no `import app`; the git runner is injected (app.py's _run_git).
"""
import re; from candidate_file_key import candidate_key, whole_file_path

_HEADING_RE = re.compile(r"^###\s+([A-Za-z]+-\d+)\s*[·\-–—:]\s*(.+?)\s*$")
_BACKTICK_RE = re.compile(r"`([A-Za-z_][\w.]*)`")
_TOKEN_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_HUB_LABEL_RE = re.compile(r"\b(HUB\d+)\b")
_TEST_PATH_RE = re.compile(r"(^|/)(test_[^/]+\.py|[^/]+\.test\.[jt]sx?|tests?/)")
_CANDIDATE_DOC_GLOB = "Docs/*_CANDIDATES.md"
_CONFLICT_RE = re.compile(r"^CONFLICT \(", re.MULTILINE)


def _git(run_git, args, cwd):
    """(ok, stdout). run_git raises RuntimeError (or an OSError) on a failing command."""
    try:
        return True, run_git(args, cwd)
    except Exception as exc:  # noqa: BLE001 -- every check here is best-effort and must never break the list
        return False, str(exc)


def candidate_identifier(title):
    """The function name a candidate is about, from its heading title, or None when there is no reliable one.

    Preference: the first backticked identifier (`api_queue_state`); else the first camelCase or snake_case token
    (applyBrainDumpSort, renderHardwareTab) of length >= 6. Plain words never count, so a title with no code name
    yields None and is treated as 'new' rather than guessed at.
    """
    m = None if whole_file_path(title) else _BACKTICK_RE.search(title or "")
    if m:
        return m.group(1).split(".")[-1]
    for tok in ([] if whole_file_path(title) else _TOKEN_RE.findall(title or "")):
        if len(tok) >= 6 and ("_" in tok.strip("_") or (re.search(r"[a-z][A-Z]", tok) is not None)):
            return tok
    return None


def parse_candidate_headings(doc_text):
    """[{id, title, ident, path, key}] for every '### AC-N · title' heading in a candidates doc."""
    out = []
    for line in (doc_text or "").splitlines():
        m = _HEADING_RE.match(line)
        if m:
            out.append({"id": m.group(1), "title": m.group(2), "ident": candidate_identifier(m.group(2)), "path": whole_file_path(m.group(2)), "key": candidate_key(m.group(2), candidate_identifier(m.group(2)))})
    return out


def check_duplicate_candidates(run_git, repo_root, main_branch, branch):
    """(verdict, reasons) if the branch adds candidate headings to a Docs/*_CANDIDATES.md, else None.

    discard when every added candidate duplicates one already on master; needs-work when some do and some are new.
    """
    ok, names = _git(run_git, ["diff", "--name-only", f"origin/{main_branch}...origin/{branch}", "--", _CANDIDATE_DOC_GLOB], repo_root)
    docs = [n for n in names.splitlines() if n.strip()] if ok else []
    if not docs:
        return None
    added, existing = [], {}
    for doc in docs:
        ok, diff = _git(run_git, ["diff", "-U0", f"origin/{main_branch}...origin/{branch}", "--", doc], repo_root)
        if not ok:
            continue
        for line in diff.splitlines():
            if line.startswith("+###"):
                added.extend(parse_candidate_headings(line[1:]))
        ok, master_text = _git(run_git, ["show", f"origin/{main_branch}:{doc}"], repo_root)
        for c in parse_candidate_headings(master_text if ok else ""):
            if c["key"]:
                existing.setdefault(c["key"], c["id"])
    if not added:
        return None
    dups = [(c, existing[c["key"]]) for c in added if c["key"] and c["key"] in existing]
    new = [c for c in added if not (c["key"] and c["key"] in existing)]
    dup_txt = "; ".join(f"{c['id']} {c['key'][1]} = {orig} already on {main_branch}" for c, orig in dups)
    if dups and not new:
        return ("discard", [f"recurring: all {len(dups)} candidate(s) this branch adds are duplicates of ones on {main_branch} ({dup_txt})"])
    if dups:
        new_txt = ", ".join(f"{c['id']}" + (f" ({c['key'][1]})" if c["key"] else "") for c in new)
        return ("needs-work", [f"adds {len(new)} new candidate(s): {new_txt}", f"and {len(dups)} recurring duplicate(s) to drop: {dup_txt}"])
    return None


def hub_label(subject):
    m = _HUB_LABEL_RE.search(subject or "")
    return m.group(1) if m else None


def _changed_files(run_git, repo_root, main_branch, branch):
    ok, out = _git(run_git, ["diff", "--name-only", f"origin/{main_branch}...origin/{branch}"], repo_root)
    return [n for n in out.splitlines() if n.strip()] if ok else []


def rewires_code(run_git, repo_root, main_branch, branch):
    """True if the branch removes real code from a non-test file; False if it only adds; None if unknown.

    Removed comment lines, blank lines and module.exports / __all__ edits do not count: an add-only branch that
    just appends its new helper names to the export list is still add-only.
    """
    ok, diff = _git(run_git, ["diff", "-U0", f"origin/{main_branch}...origin/{branch}"], repo_root)
    if not ok:
        return None
    path = ""
    for line in diff.splitlines():
        if line.startswith("+++ b/"):
            path = line[6:]
            continue
        if not line.startswith("-") or line.startswith("---") or _TEST_PATH_RE.search(path):
            continue
        body = line[1:].strip()
        if not body or body.startswith(("//", "#", "*", "/*")):
            continue
        if re.match(r"(module\.exports\b|exports\.|__all__\b)", body):
            continue
        return True
    return False


# Python declarations, ported from the Python branch of declRe in extractChangedSymbols (src/review-verify.js):
# `def name` / `class name`, optionally async. The JS also matches const/let arrow functions; those are not Python.
_PY_DECL_RE = re.compile(r"^(?:async\s+)?(?:def\s+|class\s+)([A-Za-z_]\w*)")
# Lines that open a module-level export list. JS `module.exports` / `exports.x`, and Python `__all__ = ` or `__all__ += `.
_EXPORT_OPEN_RE = re.compile(r"^\s*(?:module\.exports\b|exports\.|__all__\s*\+?=)")
_HUNK_NEW_RE = re.compile(r"^@@ -\S+ \+(\d+)")


def _export_block_lines(text):
    """1-based line numbers that belong to an export statement, including multi-line ones.

    A statement starts at an export opener line and runs until its bracket depth returns to zero, so a multi-line
    `__all__ = [` ... `]` list is covered line by line. An opener with no brackets is a one-line block.
    Hits inside these lines are re-listings of a name, not uses, so they do not count as references.
    """
    lines = (text or "").splitlines()
    inside = set()
    i = 0
    while i < len(lines):
        if not _EXPORT_OPEN_RE.match(lines[i]):
            i += 1
            continue
        depth, j = 0, i
        while j < len(lines):
            inside.add(j + 1)
            depth += sum(lines[j].count(c) for c in "([{") - sum(lines[j].count(c) for c in ")]}")
            if depth <= 0:
                break
            j += 1
        i = j + 1
    return inside


def check_inert_additions(run_git, repo_root, main_branch, branch):
    """('needs-work', [message]) when the branch adds Python functions/classes and NONE of them is referenced; else None.

    Never returns 'red'. It only fires when every added name is unreferenced; if any added name is used, the branch
    is not inert and this returns None. A failed git call returns None, because a guess would flag a branch on
    missing evidence.

    Reference rule: `git grep -w` at origin/<branch> finds the name in a non-test .py file, outside its own definition
    line, and outside an export block (see _export_block_lines). Export blocks are handled as follows: a name that is
    only listed in `module.exports` or `__all__` is an inert re-export, so it does not count. Multi-line blocks are
    covered by the bracket-depth scan. If a file cannot be read for that scan, its hits count as references, so we
    lean toward not flagging.
    """
    ok, diff = _git(run_git, ["diff", "-U0", f"origin/{main_branch}...origin/{branch}", "--", "*.py"], repo_root)
    if not ok:
        return None
    added = {}  # (name, defining path) -> line number on the branch
    path, lineno, active = "", 0, False
    prev_added = ""  # the previous added line of this hunk (stripped): a def right under a decorator is registered, not unused
    for line in diff.splitlines():
        if line.startswith("+++ b/"):
            path = line[6:]
            active = path.endswith(".py") and not _TEST_PATH_RE.search(path)
            continue
        if line.startswith("+++"):
            active, path = False, ""
            continue
        m = _HUNK_NEW_RE.match(line)
        if m:
            lineno = int(m.group(1))
            prev_added = ""
            continue
        if not active or not line.startswith("+"):
            continue
        body = line[1:].lstrip()
        decl = _PY_DECL_RE.match(body)
        # 2026-12-04: a function under a decorator (@bp.route(...), @app.get(...), any @...) is registered by it -- a Flask route handler
        # is never called by name, so it was flagged as unused (failures_json, routes/failures.py). Count it as referenced.
        if decl and not prev_added.startswith("@"):
            added.setdefault((decl.group(1), path), lineno)
        if body:
            prev_added = body
        lineno += 1
    if not added:
        return None
    hits_by_name = {}
    for name in sorted({n for n, _ in added}):
        ok, out = _git(run_git, ["grep", "-n", "-w", "-e", name, f"origin/{branch}", "--", "*.py"], repo_root)
        if not ok:
            return None
        hits_by_name[name] = out.splitlines()
    export_cache = {}

    def export_lines(p):
        if p not in export_cache:
            ok_show, text = _git(run_git, ["show", f"origin/{branch}:{p}"], repo_root)
            export_cache[p] = _export_block_lines(text) if ok_show else set()
        return export_cache[p]

    prefix = f"origin/{branch}:"
    unreferenced = []
    for (name, defpath), defline in sorted(added.items()):
        referenced = False
        for h in hits_by_name[name]:
            if not h.startswith(prefix):
                continue
            parts = h[len(prefix):].split(":", 2)
            if len(parts) < 3 or not parts[1].isdigit():
                continue
            hpath, hline = parts[0], int(parts[1])
            if not hpath.endswith(".py") or _TEST_PATH_RE.search(hpath):
                continue
            if hpath == defpath and hline == defline:
                continue
            if hline in export_lines(hpath):
                continue
            referenced = True
            break
        if not referenced:
            unreferenced.append((name, defpath))
    if not unreferenced or len(unreferenced) != len(added):
        return None
    listed = ", ".join(f"{n} ({p})" for n, p in unreferenced)
    return ("needs-work", [f"adds {len(unreferenced)} Python function/class name(s) that nothing references: {listed}"])


_EXPORT_LINE_RE = re.compile(r"(module\.exports\b|exports\.|__all__\b)")
_TOKEN_RE_ALL = re.compile(r"\w+|[^\w\s]")


def _side_ordering_only(run_git, repo_root, main_branch, branch):
    """True when this branch's diff against main only adds code, or only edits export lists without dropping a name.

    Removed blank and comment lines do not count. Any other removed code line makes it False, and so does a git failure.
    """
    ok, diff = _git(run_git, ["diff", "-U0", f"origin/{main_branch}...origin/{branch}"], repo_root)
    if not ok:
        return False
    hunks = []
    for line in diff.splitlines():
        if line.startswith("@@"):
            hunks.append(([], []))
        elif not hunks or line.startswith(("--- ", "+++ ")):
            continue
        elif line.startswith("-"):
            hunks[-1][0].append(line[1:])
        elif line.startswith("+"):
            hunks[-1][1].append(line[1:])
    for removed, added in hunks:
        added_tokens = set(_TOKEN_RE_ALL.findall("\n".join(added)))
        for body in removed:
            s = body.strip()
            if not s or s.startswith(("//", "#", "*", "/*")):
                continue
            if not _EXPORT_LINE_RE.match(s):
                return False
            if not set(_TOKEN_RE_ALL.findall(s)) <= added_tokens:
                return False
    return True


def _ordering_only(run_git, repo_root, main_branch, a, b):
    """True when the two branches merge in order: neither side removes or rewrites existing code."""
    return _side_ordering_only(run_git, repo_root, main_branch, a) and _side_ordering_only(run_git, repo_root, main_branch, b)


_is_ordering_only_conflict = _ordering_only  # the same check, under the name the conflict rule uses


def _conflicts(run_git, repo_root, a, b):
    """True only when git reports a real content CONFLICT between the two branch heads (never on a git failure)."""
    ok, out = _git(run_git, ["merge-tree", "--write-tree", "--name-only", f"origin/{a}", f"origin/{b}"], repo_root)
    return (not ok) and bool(_CONFLICT_RE.search(out))


def find_alternatives(branches, repo_root, main_branch, run_git, verdicts=None, stats=None):
    """{branch: (verdict, reasons)} for branches that have a rival from a different hub.

    `branches` are the tab's branch dicts (need 'branch' and 'subject'). See the module docstring for the rule.

    `verdicts` is the per-branch verdict store from branch_verdicts.load_verdicts():
    ``{branch: {sha: {verdict, reasons, source, verifiedAt}}}``. Branches whose latest recorded verdict is
    ``discard`` are treated as decided and are never presented as a live rival (a discarded branch cannot
    itself land, so it cannot be a genuine conflict for anything still open). Both the branch being judged
    and the potential rival are filtered this way; a discarded branch is never named in another branch's
    'alternative to' / 'superseded by' reason.

    A logger.info line is emitted for every branch skipped because of its discard verdict, so the filter
    is auditable without changing the return shape.
    """
    import logging
    _log = logging.getLogger(f"{__name__}.find_alternatives")
    v = verdicts or {}

    def _is_discarded(branch):
        """True if any recorded verdict for `branch` is 'discard' (latest by verifiedAt)."""
        per_branch = v.get(branch) or {}
        if not per_branch:
            return False
        latest_ts = None
        for sha, rec in per_branch.items():
            if not isinstance(rec, dict):
                continue
            if rec.get("verdict") != "discard":
                continue
            ts = rec.get("verifiedAt", "") or ""
            if latest_ts is None or ts > latest_ts:
                latest_ts = ts
        return latest_ts is not None

    info = {}
    for b in branches:
        name = b["branch"]
        if _is_discarded(name):
            _log.info("find_alternatives: skipping %s (branch has a discard verdict)", name)
            continue
        label = hub_label(b.get("subject"))
        if label:
            info[name] = {"label": label, "files": set(_changed_files(run_git, repo_root, main_branch, name)), "rewires": None}
    dirty_cache = {}
    behind_cache = {}

    def _dirty_on_main(branch):
        """True when the branch does not merge cleanly onto the main branch (memoized per call)."""
        if branch not in dirty_cache:
            dirty_cache[branch] = _conflicts(run_git, repo_root, main_branch, branch)
        return dirty_cache[branch]

    def _behind(branch):
        """Commits the main branch has that the branch lacks, or None when git cannot say (memoized per call)."""
        if branch not in behind_cache:
            ok, text = _git(run_git, ["rev-list", "--count", f"origin/{branch}..origin/{main_branch}"], repo_root)
            try:
                behind_cache[branch] = int(text.strip()) if ok else None
            except ValueError:
                behind_cache[branch] = None
        return behind_cache[branch]

    out = {}
    names = sorted(info)
    for i, a in enumerate(names):
        for b in names[i + 1:]:
            ia, ib = info[a], info[b]
            if ia["label"] == ib["label"] or not (ia["files"] & ib["files"]):
                continue
            if not _conflicts(run_git, repo_root, a, b):
                continue
            if _ordering_only(run_git, repo_root, main_branch, a, b):
                # Both sides only add (or extend export lists): they merge in order, so this is not an alternative.
                if stats is not None:
                    stats["ordering_only_dismissals"] = stats.get("ordering_only_dismissals", 0) + 1
                    stats.setdefault("ordering_only", []).append({"branches": [a, b], "reason": f"{a} and {b} merge in order; the second needs a restack onto {main_branch} after the first merges"})
                continue
            # A rival that does not merge cleanly onto the main branch is never a live alternative: skip the pair (no verdict is set).
            dirty = [n for n in (a, b) if _dirty_on_main(n)]
            if dirty:
                _log.info("find_alternatives: skipping pair %s / %s (not clean on %s: %s)", a, b, main_branch, ", ".join(dirty))
                if stats is not None:
                    stats["not_clean_on_main_skipped"] = stats.get("not_clean_on_main_skipped", 0) + 1
                    stats.setdefault("not_clean_on_main", []).append({"branches": [a, b], "notCleanOnMain": dirty, "reason": f"{' and '.join(dirty)} does not merge cleanly onto {main_branch}"})
                continue
            for name in (a, b):
                if info[name]["rewires"] is None:
                    info[name]["rewires"] = rewires_code(run_git, repo_root, main_branch, name)
            ra, rb = info[a]["rewires"], info[b]["rewires"]
            shared = ", ".join(sorted(ia["files"] & ib["files"]))
            for me, rival, mine, theirs in ((a, b, ra, rb), (b, a, rb, ra)):
                # A rival that already carries a discard verdict is not a live option: never name it.
                if _is_discarded(rival):
                    _log.info("find_alternatives: skipping rival %s for %s (rival has a discard verdict)", rival, me)
                    continue
                rl = info[rival]["label"]
                if mine is False and theirs is True:
                    res = ("discard", [f"superseded by {rival} ({rl}): the two cannot both merge (they conflict in {shared}), and {rival} rewires the code while this branch only adds unused helpers"])
                elif mine is True and theirs is True and _behind(me) is not None and _behind(rival) is not None:
                    # Different goals, both rewire the same code: the fresher branch (fewer commits behind, then lower hub label) is not held.
                    key_me, key_rival = (_behind(me), info[me]["label"]), (_behind(rival), rl)
                    if key_me <= key_rival:
                        continue
                    res = ("needs-work", [f"restack after {rival} ({rl}) merges: the two conflict in {shared} and both rewire the same code; {me} is {key_me[0]} commits behind {main_branch}, {rival} is {key_rival[0]}"])
                elif mine is not None and mine == theirs:
                    # Same class on both sides: which to keep is a human call. (A rewiring branch against an add-only rival
                    # is the winner and gets no flag at all.)
                    kind = "both only add helpers" if mine is False else "both rewire the same code"
                    res = ("needs-work", [f"alternative to {rival} ({rl}): the two cannot both merge (they conflict in {shared}) and {kind}; keep one, close the other"])
                else:
                    continue
                prev = out.get(me)
                if prev is None or (res[0] == "discard" and prev[0] != "discard"):
                    out[me] = res
                elif prev[0] == res[0]:
                    out[me] = (prev[0], prev[1] + res[1])
    return out


def merge_results(base, extra):
    """Combine two (verdict|None, reasons) results: discard beats needs-work beats nothing; reasons are concatenated."""
    if not extra:
        return base
    if not base or not base[0]:
        return extra
    rank = {"needs-work": 1, "discard": 2}
    verdict = base[0] if rank.get(base[0], 0) >= rank.get(extra[0], 0) else extra[0]
    reasons = list(base[1])
    reasons += [r for r in extra[1] if r not in reasons]
    return (verdict, reasons)
