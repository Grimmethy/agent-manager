"""Verdicts for the Unmerged Branches tab: what was decided about a branch, and for which commit.

Why this exists: in the 2026-09-25 review, of 37 unmerged branches 4 were already on master under a
different SHA, 30+ were redundant agent/triage-queue-rescued-* snapshots, and only ~7 needed a real
decision -- and none of that was visible in the app. A verdict (merge / needs-work / hold / discard) is recorded
per branch AND head SHA, so a verdict for an older commit reads back as stale instead of vouching for code
nobody looked at.

Standalone on purpose (same shape as branch_removals.py): app.py imports the route modules, so this file
must not `from app import ...` at top level. Everything it needs from app.py (the queue dir, a git runner,
the main-branch name) is passed in as a parameter.

A deterministic check NEVER produces "merge": green needs a real review (chat or manual).
"""
import json
import logging
import os
import re
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path

from branch_verdict_log import write_task_log, _task_file, apply_prior_verdict, _PRIOR_VERDICT_MAX_REASONS, _PRIOR_VERDICT_REASON_CHARS  # noqa: F401 -- re-exported so existing callers resolve
from verdict_store import (STORE_NAME, VerdictStoreCorruptError, load_verdicts, _store_path, _with_store_lock,  # noqa: F401 -- re-exported so bv.<name> callers resolve
                           _read_verdicts_strict, _atomic_write_json, _save_verdicts, _apply_verdicts_change)
save_verdicts = _save_verdicts

logger = logging.getLogger(__name__)

# "hold" (2026-10-31): a sound piece that cannot merge yet (its hub is unfinished, or a sibling must merge first). It is NOT needs-work: nothing in it is
# defective, so it is never fed to a redraft (apply_prior_verdict) and never counted as a defect. It is also never merge-ready.
VERDICTS = ("merge", "needs-work", "hold", "discard")
# "worker" (2026-11-02): the branch-verifier worker (agent-manager-pipeline-ops). Automated like "deterministic", but it ran the touched tests, so it ranks between the two:
# it replaces a deterministic verdict, never a chat/manual one (a human verdict wins), and a deterministic check never replaces it.
SOURCES = ("deterministic", "chat", "manual", "worker")
HUMAN_SOURCES = ("chat", "manual")
ROLLING_BRANCH = "agent/triage-queue"
STALE_NOTE = "verdict is for an older commit"
# Per branch, keep the newest few SHAs so the store cannot grow without bound.
_KEEP_SHAS = 5
# The queue dirs a task record can sit in and still be worth logging onto (same list as app.py QUEUE_STATES).
_TASK_DIRS = ("pending", "review", "approved", "blocked", "done", "needs-clarification", "awaiting-confirm", "coordinating", "adhoc")
# Same trailer app.py's _TASK_TRAILER_RE reads: apply-task.js stamps "Task: <id> (...)" on every commit it makes.
_TASK_TRAILER_RE = re.compile(r"^Task:\s*(\S+)", re.MULTILINE)
_CONFLICT_RE = re.compile(r"^CONFLICT \([^)]+\):.*\bin (.+)$", re.MULTILINE)
_BEHIND_COUNT_RE = re.compile(r"\b\d+ commits? behind\b")
_VERIFIED_AGE_RE = re.compile(r"\bverified \S+( h| days)? ago\b")
BEHIND_LIMIT = 50
REVERIFY_BEHIND_TEXT = "behind master past the limit; needs a fresh check on today's master"


def normalize_reasons(reasons):
    """The reasons without the counts that change on every merge, so two verdicts that differ only in a count compare equal."""
    return [_VERIFIED_AGE_RE.sub("verified ago", _BEHIND_COUNT_RE.sub("commits behind", r)) for r in (reasons or [])]


class VerdictReadbackError(RuntimeError):
    """Raised when a verdict just written by record_owner_merge_verdict does not read back from the store."""
    code = "verdict_readback_failed"


# A merge may not replace a standing needs-work or hold (with reasons) on the same commit, unless the request names that verdict's time and gives a reason.
SUPERSEDE_GUARDED = ("needs-work", "hold")


class VerdictSupersedeRefused(RuntimeError):
    """A merge verdict was refused because the commit already carries a needs-work or hold with reasons."""
    code = "verdict_supersede_refused"

    def __init__(self, current):
        self.current = dict(current)
        verdict, src, when = self.current.get("verdict"), self.current.get("source"), self.current.get("verifiedAt")
        super().__init__(f"this commit already has a {verdict} verdict from {src} at {when}; a merge cannot replace it unless the request names that time (replaces_time) and gives supersede_reason")

    def current_view(self):
        return {"verdict": self.current.get("verdict"), "verifiedAt": self.current.get("verifiedAt"), "source": self.current.get("source"), "reasons": list(self.current.get("reasons") or [])}


def _supersede_allowed(existing, replaces_time, supersede_reason):
    """True only when the request names the standing verdict's exact time and gives a non-empty reason."""
    return bool(replaces_time) and replaces_time == existing.get("verifiedAt") and isinstance(supersede_reason, str) and supersede_reason.strip() != ""


def _refuse_supersede(existing, verdict, source, replaces_time, supersede_reason):
    """Raise when a merge would replace a person's standing needs-work or hold (with reasons). Only a person may replace it, by naming its time and giving a reason."""
    if (verdict == "merge" and existing and existing.get("verdict") in SUPERSEDE_GUARDED and existing.get("reasons")
            and existing.get("source") in HUMAN_SOURCES and existing.get("reader_hold") is not True):
        if source not in HUMAN_SOURCES or not _supersede_allowed(existing, replaces_time, supersede_reason):
            raise VerdictSupersedeRefused(existing)


def check_supersede(queue_dir, branch, sha, verdict, source, replaces_time=None, supersede_reason=None):
    """The same refusal for a verdict that is parked now and recorded later, so the caller hears it at once."""
    _refuse_supersede((load_verdicts(queue_dir).get(branch) or {}).get(sha), verdict, source, replaces_time, supersede_reason)
    # The parked verdict for the same head is overwritten by the next store, so the same rule applies to it; its time is parkedAt.
    import branch_verdicts_pending as bvp
    parked = bvp.parked_for_supersede(queue_dir, branch)
    if parked and parked.get("headSha") == sha:
        _refuse_supersede({"verdict": parked.get("verdict"), "source": parked.get("source"), "reasons": parked.get("reasons"), "verifiedAt": parked.get("parkedAt")}, verdict, source, replaces_time, supersede_reason)


def history_reasons(reasons, verdict, prior, supersede_reason):
    """The reasons written to the history line. A merge that replaced a standing needs-work or hold also names the replaced verdict (time, source, reasons) and why."""
    out = list(reasons)
    if verdict == "merge" and prior and prior.get("verdict") in SUPERSEDE_GUARDED and prior.get("source") in HUMAN_SOURCES:
        # First, because the task log keeps only the start of a long text.
        out.insert(0, f"replaced {prior.get('verdict')} verdict from {prior.get('verifiedAt')} ({prior.get('source')}), because: {supersede_reason} -- it said: " + "; ".join(prior.get("reasons") or []))
    return out


OWNER_MERGE_REASON = "owner clicked Merge in the dashboard"


def _now_iso():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def validate_verdict_body(verdict, reasons, source):
    """Returns an error string, or None when the body is acceptable."""
    if verdict not in VERDICTS:
        return f"verdict must be one of {', '.join(VERDICTS)}"
    if source not in SOURCES:
        return f"source must be one of {', '.join(SOURCES)}"
    if not isinstance(reasons, list) or not all(isinstance(r, str) for r in reasons):
        return "reasons must be a list of strings"
    return None


def _emit_verdict_event(queue_dir, branch, sha, verdict, source):
    """Announce a recorded verdict in the queue-events journal (ADR-0024: the writer announces, the sweeps react). Best-effort: a journal problem must never break
    recording a verdict, so everything is caught and logged. AGENT_MANAGER_QUEUE_EVENTS=off makes the writer skip it."""
    try:
        from queue_events import append_event
        pipeline_dir = os.path.dirname(os.path.abspath(str(queue_dir)))
        append_event(pipeline_dir, {"type": "verdict_recorded", "branch": branch, "sha": sha, "verdict": verdict, "source": source, "taskId": None})
    except Exception as exc:  # noqa: BLE001 -- never let the journal break a verdict
        logger.warning("queue-events: verdict_recorded not journaled for %s: %s", branch, exc)


# A hold that waits for a person to read the build, in the wordings the stored holds use: "waits for a fresh second reader", "waits for a short
# fresh read", "a second reader reads it before it merges", "held until ... a second reader". Not one that "no longer waits", and not a hold that says
# the build is replaced or never to be merged.
_WAITS_FOR_READER_RE = re.compile(
    r'(?<!no longer )(?<!not )\bwaits? for\b[^.;]*\bread(?:er|ing)?\b'
    r'|\b(?:second|fresh|independent) reader (?:reads|checks)\b'
    r'|\bheld (?:until|only while)\b[^.;]*\bsecond reader\b', re.IGNORECASE)
_NEVER_READ_RE = re.compile(r'\breplaced by\b|\bnever merge\b', re.IGNORECASE)


def _leave_reader_note(branch, sha, reasons):
    """Tell the chats a held build waits for a reader: a file in chat-handoff/news, written under a hidden name and then renamed.

    Only where that hand-off folder exists. Best-effort, as the verdict is already stored: a failure is logged."""
    text = [str(r) for r in reasons]
    if any(_NEVER_READ_RE.search(r) for r in text) or not any(_WAITS_FOR_READER_RE.search(r) for r in text):
        return
    hidden = None
    try:
        handoff = Path(os.environ.get('HOME') or '~').expanduser() / '.local/state/agent-manager/chat-handoff'
        if not handoff.is_dir():
            return
        # A build's head is a full commit id. A made-up one ('sha-A' of a test that did not set HOME) is no build and announces nothing.
        if not re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}', str(sha)):
            return
        task = re.search(r'(\d{13}(?:-\d+)?)$', branch)
        number = task.group(1) if task else re.sub(r'[^A-Za-z0-9._-]+', '-', branch)[-80:]
        news = handoff / 'news'
        news.mkdir(exist_ok=True)
        # One name per build: the chat tells each note name once, so a repaired build held again needs a new one.
        name = f'reader-wanted-{number}-{sha[:8]}.md'
        hidden = news / f'.{name}.{os.getpid()}'
        hidden.write_text(f'a build is ready to read: {number}\nbranch: {branch}\nhead: {sha}\n', encoding='utf-8')
        os.replace(hidden, news / name)
    except Exception as exc:  # noqa: BLE001 -- never let the note break a verdict
        logger.warning("reader note not written for %s: %s", branch, exc)
        if hidden is not None:
            try:
                hidden.unlink(missing_ok=True)
            except OSError:
                pass


def _is_protected(rec):
    # A person's verdict (chat/manual source) or an owner decision is never pruned by age, so it cannot silently vanish when newer heads are recorded.
    return rec.get('owner_decision') is True or _waits_for_owner(rec) or rec.get('source') in HUMAN_SOURCES


# A task asks for a reader with its own words: the fixed phrase, or a sentence that names a second reader (or another chat that reads)
# together with a coming merge. Quoted text, code and quoted lines are not a request; a report of what a reader found is not one either.
_QUOTED_RE = re.compile(r'^[ \t]*```.*?(?:^[ \t]*```[ \t]*$|\Z)|^[ \t]*>[^\n]*|`[^`\n]*`|"[^"\n]*"|\u201c[^\u201d\n]*\u201d', re.M | re.S)
_READER_PHRASE_RE = re.compile(r'(?i:\bHOLD AND SECOND READER\b)|\bNEEDS A READER\b')
_READER_NAMED_RE = re.compile(r'second[ -](?:read(?:er|ing)|chat)|(?:independent|fresh) reader|another (?:chat|session) (?:reads|checks)', re.I)
_MERGE_AHEAD_RE = re.compile(
    r'before (?:(?:the|any|its) )?merge\b|before (?:it|this(?: piece| branch| change)?) (?:may )?merges?\b|\bmerge (?:waits|is held)\b'
    r'|\b(?:needs?|waits? for|for) (?:a |an )?(?:hold and (?:a )?)?(?:fresh )?second[ -]read(?:er|ing)\b'
    r'|\bneeds a (?:hold|replay) and (?:a )?second[ -]reader\b'
    r'|before (?:merging|it (?:lands|is merged))\b|\b(?:do not|don\'t) merge\b[^.]{0,40}\b(?:until|without)\b|\bmerge only after\b', re.I)
READER_HOLD_REASON = ("the task asks for a second reader: waits for a second reader before it may merge (a reader's own chat merge "
                      "has a reason that starts with 'READER: <name>'; the owner's Merge button also lifts it)")


def _asks_for_reader(text):
    plain = _QUOTED_RE.sub(' ', text)
    if _READER_PHRASE_RE.search(plain):
        return True
    return any(_READER_NAMED_RE.search(line) and _MERGE_AHEAD_RE.search(line) for line in re.split(r'(?<=[.!?])\s+|\n', plain))


def _names_reader(reasons):
    return any(re.match(r'\s*READER:\s*\S', str(r), re.I) for r in reasons or [])


def _lifts_reader_hold(source, reasons):
    """A person's Merge press, or a chat that says it is the reader. A chat's plain merge (a writer's own, or by habit) does not."""
    return source == 'manual' or (source == 'chat' and _names_reader(reasons))


# The owner's yes. Announced by the writer: this line, alone at the start of a line of the task text, or a hold whose reason starts 'OWNER YES:' (a question
# found after filing). Only source 'manual' (the owner) lifts it: a reader's READER: merge does not. A chat never sends source 'manual'.
_OWNER_PHRASE_RE = re.compile(r'^[ \t]*HOLD FOR THE OWNER\b', re.M)
OWNER_HOLD_REASON = ("waits for the owner's yes; a reading does not lift this hold, only the owner's own merge does (source manual)")


def _asks_for_owner(text):
    return bool(_OWNER_PHRASE_RE.search(_QUOTED_RE.sub(' ', text)))


def _says_owner_yes(verdict, reasons):
    return verdict == 'hold' and any(re.match(r'\s*OWNER YES:\s*\S', str(r)) for r in reasons or [])


def _waits_for_owner(rec):
    # A hold written before this rule has no flag: its own 'OWNER YES:' reason says the same.
    return rec.get('owner_yes_hold') is True or _says_owner_yes(rec.get('verdict'), rec.get('reasons'))


def _task_text(queue_dir, branch):
    """The request text of the branch's task, or '' when there is no readable record."""
    if not branch.startswith('agent/'):
        return ''
    task_id = branch[len('agent/'):]
    path = _task_file(queue_dir, task_id)
    if path is None:  # a task sent back for a redraft sits in drafting/<lane>/, and its old head can still be judged
        path = next((found for found in sorted((Path(queue_dir) / 'drafting').glob('*/*.json')) if found.stem == task_id), None)
    if path is None:
        return ''
    try:
        rec = json.loads(path.read_text(encoding='utf-8'))
        return str((rec.get('promptContext') or {}).get('rawText') or '')
    except (OSError, ValueError, AttributeError) as exc:
        logger.warning("could not read what %s asks for: %s", branch, exc)
        return ''


def record_verdict(queue_dir, branch, sha, verdict, reasons, source, replaces_time=None, supersede_reason=None):
    # Persist a verdict for (branch, sha). Returns (record, written).
    # A standing verdict that refuses this one (a deterministic or worker verdict against a person's) comes back with written False: nothing is written and nothing is announced.
    # Raises ValueError on a bad body; VerdictStoreCorruptError when the store cannot be parsed (the file is left as it was) or the entry is not in the file after the write.
    err = validate_verdict_body(verdict, reasons, source)
    if err:
        raise ValueError(err)
    if not sha:
        raise ValueError('sha is required')
    for name, val in (('replaces_time', replaces_time), ('supersede_reason', supersede_reason)):
        if val is not None and not isinstance(val, str):
            raise ValueError(f'{name} must be a string')
    # A 'merge' for a build whose task asks for a reader is stored as a hold, unless it is the reader's or the owner's, so no merge loop
    # and no writer's own chat verdict can be quicker than the reading. Only ever adds a hold.
    text = _task_text(queue_dir, branch) if verdict == 'merge' else ''
    as_hold = verdict == 'merge' and not _lifts_reader_hold(source, reasons) and _asks_for_reader(text)
    wants_owner = _asks_for_owner(text) or _says_owner_yes(verdict, reasons)
    out = {}

    def _apply(verdicts):
        per_branch = verdicts.setdefault(branch, {})
        existing = per_branch.get(sha)
        _refuse_supersede(existing, verdict, source, replaces_time, supersede_reason)
        # An owner's hold (owner_decision set) is never replaced by a merge from a non-human source: a drain or worker cannot merge over the owner's hold.
        if existing and existing.get('owner_decision') is True and verdict == 'merge' and source not in HUMAN_SOURCES:
            raise VerdictSupersedeRefused(existing)
        if existing and ((source == 'deterministic' and existing.get('source') != 'deterministic') or (source == 'worker' and existing.get('source') in HUMAN_SOURCES)):
            out['record'], out['written'] = existing, False
            return False
        # The owner's yes is asked for the change, not for one head: a flag on any head of the branch holds the later heads too.
        owner_flag = wants_owner or any(_waits_for_owner(rec) for rec in per_branch.values())
        owners_merge = verdict == 'merge' and source == 'manual'
        owner_held = owner_flag and verdict == 'merge' and not owners_merge
        if owner_held and existing and ((existing.get('verdict') == 'merge' and existing.get('source') == 'manual')
                                        or (_waits_for_owner(existing) and existing.get('verdict') != 'merge')):
            out['record'], out['written'] = existing, False
            return False
        # The guards above judge what was sent; only what is stored changes, and a hold that already stands is left as it is.
        if as_hold and not owner_held and existing and (existing.get('verdict') in ('hold', 'needs-work', 'discard')
                                     or (existing.get('verdict') == 'merge' and _lifts_reader_hold(existing.get('source'), existing.get('reasons')))):
            out['record'], out['written'] = existing, False
            return False
        # A hold this rule made stays until a reader or the owner lifts it, also when the task record can no longer be found.
        if (verdict == 'merge' and not owner_held and existing and existing.get('reader_hold') is True and not _lifts_reader_hold(source, reasons)):
            out['record'], out['written'] = existing, False
            return False
        stored = 'hold' if as_hold or owner_held else verdict
        why = ([OWNER_HOLD_REASON] if owner_held else []) + ([READER_HOLD_REASON] if as_hold else []) + list(reasons)
        # owner_decision: a person's hold, needs-work or discard. Derived from source only, never from reasons.
        owner_decision = not as_hold and not owner_held and stored in ('hold', 'needs-work', 'discard') and source in HUMAN_SOURCES
        record = {'verdict': stored, 'reasons': why, 'source': source, 'verifiedAt': _now_iso(), 'owner_decision': owner_decision}
        if as_hold:
            record['reader_hold'] = True  # made by this rule, not by a person: the reader's merge replaces it without naming its time
        if owner_flag and not owners_merge:
            record['owner_yes_hold'] = True
        per_branch[sha] = record
        # Only unprotected (non-human) records count toward _KEEP_SHAS and are pruned oldest-first. Human holds are kept regardless of count, so the store can grow past _KEEP_SHAS for human-owned heads (deliberate trade-off).
        unprotected = sorted((s for s in per_branch if not _is_protected(per_branch[s])), key=lambda s: per_branch[s].get('verifiedAt', ''))
        for old in unprotected[:max(0, len(unprotected) - _KEEP_SHAS)]:
            del per_branch[old]
        out['record'], out['written'] = record, True
        return True

    def _check_readback(verdicts):
        if (verdicts.get(branch) or {}).get(sha) != out['record']:
            raise VerdictStoreCorruptError(f'verdict for {branch} @ {sha} is not in {STORE_NAME} after the write')

    _apply_verdicts_change(queue_dir, _apply, after_write=_check_readback)
    if out['written']:
        _emit_verdict_event(queue_dir, branch, sha, out['record']['verdict'], source)
        if out['record']['verdict'] == 'hold':
            _leave_reader_note(branch, sha, out['record']['reasons'])
    return out['record'], out['written']


def record_owner_merge_verdict(queue_dir, branch, sha):
    """Record the owner's Merge click as a manual merge verdict for (branch, sha), then read it back.

    Goes through record_verdict (the single store writer). Returns the row as read back from the store.
    Raises VerdictReadbackError when the row is missing or does not match what was written.
    """
    # The owner's click is the explicit decision that the supersede guard asks for, so it names the standing verdict itself.
    standing = (load_verdicts(queue_dir).get(branch) or {}).get(sha) or {}
    record_verdict(queue_dir, branch, sha, "merge", [OWNER_MERGE_REASON], "manual",
                   replaces_time=standing.get("verifiedAt"), supersede_reason=OWNER_MERGE_REASON)
    stored = (load_verdicts(queue_dir).get(branch) or {}).get(sha)
    if (not isinstance(stored, dict) or stored.get("verdict") != "merge"
            or stored.get("source") != "manual" or stored.get("reasons") != [OWNER_MERGE_REASON]):
        raise VerdictReadbackError(f"owner merge verdict for {branch} @ {sha} did not read back from {STORE_NAME}")
    return {"branch": branch, "sha": sha, "verdict": stored["verdict"], "source": stored["source"],
            "reason": OWNER_MERGE_REASON, "reasons": list(stored["reasons"]), "verifiedAt": stored.get("verifiedAt")}


def clear_verdict(queue_dir, branch, sha):
    # Drop a DETERMINISTIC record whose finding no longer holds. Never removes a chat/manual one.
    # Returns True when it removed something; with nothing to remove the file is not written. Raises VerdictStoreCorruptError if the store cannot be parsed.
    def _apply(verdicts):
        rec = (verdicts.get(branch) or {}).get(sha)
        if not rec or rec.get('source') != 'deterministic':
            return False
        del verdicts[branch][sha]
        if not verdicts[branch]:
            del verdicts[branch]
        return True

    return _apply_verdicts_change(queue_dir, _apply)


def mark_owner_hold(pipeline_dir, branch, head_sha):
    # Flag the existing hold at (branch, head_sha) as an owner decision. Never creates an entry.
    # Returns True when it flagged something; False when there is no entry, the entry is not a hold, the sha is stale, or it is already flagged.
    # Raises VerdictReadbackError if the flag is not in the store after the write.
    changed = {}

    def _apply(verdicts):
        rec = (verdicts.get(branch) or {}).get(head_sha)
        if not rec or rec.get('verdict') != 'hold' or rec.get('owner_decision') is True:
            return False
        rec['owner_decision'] = True
        changed['yes'] = True
        return True

    def _check_readback(verdicts):
        if not changed.get('yes'):
            return
        if ((verdicts.get(branch) or {}).get(head_sha) or {}).get('owner_decision') is not True:
            raise VerdictReadbackError(f'owner hold flag for {branch} @ {head_sha} is not in {STORE_NAME} after the write')

    return _apply_verdicts_change(pipeline_dir, _apply, after_write=_check_readback)


def get_verdict(queue_dir, branch, head_sha, verdicts=None):
    """The card-facing view: {verdict, reasons, source, verifiedAt, stale}.

    No verdict at all -> verdict None. Only a verdict for an OLDER sha -> verdict None, stale True,
    reasons carries STALE_NOTE (the card shows it as unverified).
    """
    per_branch = (verdicts if verdicts is not None else load_verdicts(queue_dir)).get(branch) or {}
    rec = per_branch.get(head_sha)
    if rec:
        return {"verdict": rec.get("verdict"), "reasons": rec.get("reasons") or [], "source": rec.get("source"),
                "verifiedAt": rec.get("verifiedAt"), "stale": False}
    if per_branch:
        newest = max(per_branch.values(), key=lambda r: r.get("verifiedAt", ""))
        return {"verdict": None, "reasons": [STALE_NOTE], "source": newest.get("source"),
                "verifiedAt": newest.get("verifiedAt"), "stale": True}
    return {"verdict": None, "reasons": [], "source": None, "verifiedAt": None, "stale": False}


def hub_verdict(piece_branches, verdict_for):
    """Hub-level verdict across a hub's piece branches: 'pass' only when every piece is 'merge', 'pending' while any piece has no verdict.

    verdict_for(branch) returns that piece's verdict string, or None when it has none. Delegates to
    hub_piece_branches.aggregate_hub_verdict. The import is function-local because hub_piece_branches imports VERDICTS from this module at top level.
    """
    from hub_piece_branches import aggregate_hub_verdict
    return aggregate_hub_verdict([verdict_for(b) for b in piece_branches])


def _git_out(run_git, args, cwd):
    """(ok, stdout). run_git is app.py's _run_git, which raises RuntimeError on a nonzero exit."""
    try:
        return True, run_git(args, cwd)
    except (RuntimeError, OSError, subprocess.SubprocessError) as exc:
        return False, str(exc)


def _check_already_on_main(run_git, repo_root, main_branch, branch):
    ok, out = _git_out(run_git, ["cherry", f"origin/{main_branch}", f"origin/{branch}"], repo_root)
    lines = [ln for ln in out.splitlines() if ln.strip()] if ok else []
    if not lines or not all(ln.startswith("-") for ln in lines):
        return None
    reasons = ["already on master (patch-id match)"]
    # Cheap sanity check: reverse-applying the branch's own diff to origin/main's tree should succeed if
    # main really contains the change. Done in a throwaway detached worktree, removed straight after.
    ok, diff = _git_out(run_git, ["diff", f"origin/{main_branch}...origin/{branch}"], repo_root)
    if ok and diff.strip():
        ok_rev, detail = _reverse_applies(run_git, repo_root, main_branch, diff)
        if not ok_rev:
            reasons.append("hunks did not reverse-apply (master may have moved on): " + detail)
    return ("discard", reasons)


def _reverse_applies(run_git, repo_root, main_branch, diff_text):
    """Reverse-apply the branch's diff in a temporary detached worktree of origin/<main>. (ok, first line of git's complaint)."""
    with tempfile.TemporaryDirectory() as tmp:
        wt = str(Path(tmp) / "wt")
        try:
            run_git(["worktree", "add", "--detach", wt, f"origin/{main_branch}"], repo_root)
        except RuntimeError as exc:
            return False, f"check could not run ({str(exc)[:80]})"
        try:
            proc = subprocess.run(["git", "apply", "--reverse", "--check", "-"], cwd=wt, input=diff_text,
                                  capture_output=True, text=True, timeout=30)
        except (subprocess.SubprocessError, OSError) as exc:
            return False, f"check could not run ({type(exc).__name__})"
        finally:
            try:
                run_git(["worktree", "remove", "--force", wt], repo_root)
            except RuntimeError:
                pass
        if proc.returncode == 0:
            return True, ""
        lines = (proc.stderr or proc.stdout or "").strip().splitlines()
        return False, lines[0][:200] if lines else "unknown"


def _added_lines(run_git, repo_root, base, branch):
    ok, out = _git_out(run_git, ["diff", "--unified=0", f"{base}...{branch}"], repo_root)
    if not ok:
        return None
    return {ln[1:] for ln in out.splitlines() if ln.startswith("+") and not ln.startswith("+++") and ln[1:].strip()}


def _changed_lines(run_git, repo_root, base, branch):
    """Added AND removed lines of base...branch, tagged as ("+", text) / ("-", text). None if git fails."""
    ok, out = _git_out(run_git, ["diff", "--unified=0", f"{base}...{branch}"], repo_root)
    if not ok:
        return None
    changed = set()
    for ln in out.splitlines():
        if ln.startswith("+") and not ln.startswith("+++") and ln[1:].strip():
            changed.add(("+", ln[1:]))
        elif ln.startswith("-") and not ln.startswith("---") and ln[1:].strip():
            changed.add(("-", ln[1:]))
    return changed


def _check_redundant_snapshot(run_git, repo_root, main_branch, branch):
    if "-rescued-" not in branch or branch == ROLLING_BRANCH:
        return None
    ok, _ = _git_out(run_git, ["rev-parse", "--verify", "--quiet", f"origin/{ROLLING_BRANCH}"], repo_root)
    if not ok:
        return None
    mine = _changed_lines(run_git, repo_root, f"origin/{main_branch}", f"origin/{branch}")
    theirs = _changed_lines(run_git, repo_root, f"origin/{main_branch}", f"origin/{ROLLING_BRANCH}")
    if mine is None or theirs is None or not mine <= theirs:
        return None
    return ("discard", [f"snapshot of {ROLLING_BRANCH}, zero unique lines"])


def _check_conflicts(run_git, repo_root, main_branch, branch, past_limit=False):
    # `merge-tree --write-tree` exits 1 on conflicts, which _run_git raises on -- the detail carries the output.
    ok, out = _git_out(run_git, ["merge-tree", "--write-tree", "--name-only", f"origin/{main_branch}", f"origin/{branch}"], repo_root)
    if ok:
        return None
    files = sorted(set(_CONFLICT_RE.findall(out)))
    if not files:
        # No conflict markers: the check itself failed. Never report that as a conflict; past the behind limit say that it could not run.
        return ("needs-work", [f"merge test with {main_branch} could not run"]) if past_limit else None
    return ("needs-work", ["conflicts with " + main_branch + " on: " + (", ".join(files))])


def _check_repo_named_new_folder(run_git, repo_root, main_branch, branch):
    # A draft that prefixes the repo name into its paths (agent-manager/src/...) adds files under a folder
    # that master does not have. Deterministic: no model call, no added bounds.
    name = Path(repo_root).name
    if not name:
        return None
    ok, top = _git_out(run_git, ["ls-tree", "--name-only", f"origin/{main_branch}"], repo_root)
    if not ok or name in set(top.split()):
        return None
    ok, added = _git_out(run_git, ["diff", "--name-only", "--diff-filter=A", f"origin/{main_branch}...origin/{branch}"], repo_root)
    if not ok:
        return None
    for path in sorted(p.strip() for p in added.splitlines() if p.strip()):
        if "/" in path and path.split("/", 1)[0] == name:
            return ("needs-work", [f"new files under a folder named after the repo: {path}; did the draft prefix the repo name?"])
    return None


def _grep_hits(run_git, args, cwd):
    # git grep exits 1 when nothing matches, which the generic git helper reports as a failure. Here an empty
    # failure (no stderr, no stdout) is a clean 'no hits'; any real error text still counts as a failed call.
    try:
        return True, run_git(args, cwd)
    except Exception as exc:  # noqa: BLE001 -- best-effort: a failed call returns ok=False, never an exception
        detail = str(exc).split("failed:", 1)[-1].strip()
        return (True, "") if not detail else (False, str(exc))


def _check_unused_duplicate_name(run_git, repo_root, main_branch, branch):
    # A branch adding one new module that nothing calls, while another open branch adds a file with the exact same name.
    # Deterministic: git only, no model call, no added bounds. Any failed git call returns None (never a guess).
    ok, added = _git_out(run_git, ["diff", "--name-only", "--diff-filter=A", f"origin/{main_branch}...origin/{branch}"], repo_root)
    if not ok:
        return None
    mods = [p.strip() for p in added.splitlines() if p.strip().endswith((".js", ".py"))]
    if len(mods) != 1:
        return None
    mod = mods[0]
    stem, fname = Path(mod).stem, Path(mod).name
    # Called from master or from another file this branch adds? Then it is not unused.
    ok, on_main = _grep_hits(run_git, ["grep", "-l", "-w", "-e", stem, f"origin/{main_branch}"], repo_root)
    if not ok:
        return None
    if on_main.strip():
        return None
    ok, elsewhere = _grep_hits(run_git, ["grep", "-l", "-w", "-e", stem, f"origin/{branch}", "--", f":!{mod}"], repo_root)
    if not ok:
        return None
    if elsewhere.strip():
        return None
    # Open branches: remote branches not yet merged into master (the git refs the checker already reads).
    ok, refs = _git_out(run_git, ["branch", "-r", "--no-merged", f"origin/{main_branch}"], repo_root)
    if not ok:
        return None
    for ref in refs.splitlines():
        name = ref.strip()
        if not name.startswith("origin/") or "->" in name or name in (f"origin/{branch}", f"origin/{main_branch}"):
            continue
        ok_other, their = _git_out(run_git, ["diff", "--name-only", "--diff-filter=A", f"origin/{main_branch}...{name}"], repo_root)
        if not ok_other:
            continue
        if fname in {Path(p.strip()).name for p in their.splitlines() if p.strip()}:
            return ("needs-work", [f"unused, and another open branch adds {fname}"])
    return None


def run_deterministic_checks(repo_root, main_branch, branch, run_git, extra_reasons=(), past_limit=False):
    """(verdict|None, reasons). Never returns "merge". None means nothing decisive found (stays grey).

    Order matters: a branch already on master or a pure snapshot is a discard even if it would also conflict.
    `extra_reasons` are warnings the caller already computed (sibling conflicts); they turn a
    quiet branch yellow but never override a discard.
    """
    for check in (_check_already_on_main, _check_redundant_snapshot):
        hit = check(run_git, repo_root, main_branch, branch)
        if hit:
            return hit
    import branch_redundancy  # lazy: standalone sibling module, same convention as app.py's own lazy imports
    dupes = branch_redundancy.check_duplicate_candidates(run_git, repo_root, main_branch, branch)
    if dupes and dupes[0] == "discard":
        return dupes  # every candidate is a recurring duplicate: nothing here is worth keeping
    reasons = list(dupes[1]) if dupes else []
    inert = branch_redundancy.check_inert_additions(run_git, repo_root, main_branch, branch)
    if inert:
        reasons.extend(inert[1])
    misplaced = _check_repo_named_new_folder(run_git, repo_root, main_branch, branch)
    if misplaced:
        reasons.extend(misplaced[1])
    unused_dupe = _check_unused_duplicate_name(run_git, repo_root, main_branch, branch)
    if unused_dupe:
        reasons.extend(unused_dupe[1])
    conflict = _check_conflicts(run_git, repo_root, main_branch, branch, past_limit)
    if conflict:
        reasons.extend(conflict[1])
    reasons.extend(r for r in extra_reasons if r)
    if reasons:
        return ("needs-work", reasons)
    return (None, [])


def resolve_owner(repo_root, main_branch, branch, run_git, queue_dir=None, hub_lookup=None, fallback_task_id=None):
    """(task_ids, hub_id) for the task(s) and coordinator hub that own this branch.

    The join the branch detail view uses (routes/pipeline_1_more.py api_git_branch_commits): the `Task: <id>`
    trailer on each of the branch's commits names the owning task, and hub_lookup(queue_dir, branch, task_ids)
    (app.py's hub_for_branch, via get_hub_data_provider) names the hub. The branch NAME is not that id for
    hub sub-task branches (agent/decompose-function-length-fix-ac-12 carries task HUB0063-02-...), so it is
    only the last-resort fallback. Best-effort: any failure yields fewer ids, never an exception.
    """
    task_ids = []
    ok, out = _git_out(run_git, ["log", f"origin/{main_branch}..origin/{branch}", "--format=%b"], repo_root)
    if ok:
        for tid in _TASK_TRAILER_RE.findall(out):
            if tid not in task_ids:
                task_ids.append(tid)
    if fallback_task_id and fallback_task_id not in task_ids:
        task_ids.append(fallback_task_id)
    hub_id = None
    if hub_lookup:
        try:
            hub = hub_lookup(Path(queue_dir) if queue_dir else None, branch, task_ids)
            hub_id = (hub or {}).get("id")
        except Exception as exc:  # a hub-provider failure must never block recording a verdict
            logger.warning("Hub lookup failed for %s (non-fatal): %s", branch, exc)
    return task_ids, hub_id


def _listed_heads(run_git, repo_root):
    """{branch: sha} for every origin ref, from one for-each-ref. A failed command gives {}: the caller then reads each head with rev-parse."""
    try:
        out = run_git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes/origin/"], repo_root)
    except Exception:  # noqa: BLE001 -- the table only saves git calls; rev-parse per branch is the fallback
        return {}
    heads = {}
    prefix = "refs/remotes/origin/"
    for line in out.splitlines():
        ref, _, sha = line.rpartition(" ")
        if ref.startswith(prefix) and sha:
            heads[ref[len(prefix):]] = sha
    return heads


def enrich_branches_with_verdicts(queue_dir, repo_root, branches, run_git, hub_lookup=None):
    """Mutates `branches` in place: adds verdict/reasons/source/verifiedAt/stale/headSha, then reverify/verdictAgeHours/duplicateOf (branch_reverify.py).
    Deterministic checks run only when this head SHA has no verdict (a chat/manual one is never replaced; a conflicting 'merge' is demoted, branch_reverify.py).
    Best-effort: a failure on one branch leaves it grey and never breaks the list."""
    if not queue_dir:
        return branches
    verdicts = load_verdicts(queue_dir)
    # Cross-branch pass (needs the whole list): open rivals from different hubs that cannot both merge.
    import branch_redundancy, branch_reverify
    try:
        alternatives = branch_redundancy.find_alternatives(branches, repo_root, (branches[0].get("mainBranch") if branches else None) or "master", run_git, verdicts=verdicts)
    except Exception as exc:  # noqa: BLE001 -- best-effort; a failure here must never break the branch list
        logger.warning("Alternative-branch check failed (non-fatal): %s", exc)
        alternatives = {}
    heads = _listed_heads(run_git, repo_root)
    for b in branches:
        branch = b["branch"]
        if branch in heads:
            sha = heads[branch]
        else:
            ok, sha = _git_out(run_git, ["rev-parse", f"origin/{branch}"], repo_root)
            sha = sha.strip() if ok else ""
        b["headSha"] = sha
        try:
            existing = (verdicts.get(branch) or {}).get(sha)
            if sha and existing and branch_reverify.demote_or_restore(queue_dir, repo_root, branch, sha, existing, b, run_git, hub_lookup):
                b.update(get_verdict(queue_dir, branch, sha, load_verdicts(queue_dir)))
                continue
            # A chat/manual verdict for this exact SHA is final. A deterministic one is recomputed each build (a conflict can clear, a branch can land) and only rewritten/logged when it changed.
            if sha and (existing is None or existing.get("source") == "deterministic"):
                extra = []
                if b.get("hubSiblingConflicts"):
                    extra.append("would conflict with unmerged hub sibling(s): " + ", ".join(b["hubSiblingConflicts"]))
                past_limit = isinstance(b.get("behind"), int) and b["behind"] > BEHIND_LIMIT
                verdict, reasons = branch_redundancy.merge_results(
                    run_deterministic_checks(repo_root, b.get("mainBranch") or "master", branch, run_git, extra, past_limit), alternatives.get(branch))
                if verdict:
                    unchanged = existing and existing.get("verdict") == verdict and normalize_reasons(existing.get("reasons")) == normalize_reasons(reasons)
                    if not unchanged:
                        record, written = record_verdict(queue_dir, branch, sha, verdict, reasons, "deterministic")
                        if written:
                            task_ids, hub_id = resolve_owner(repo_root, b.get("mainBranch") or "master", branch, run_git,
                                                             queue_dir, hub_lookup, b.get("taskId"))
                            failed: list[str] = []
                            logged = write_task_log(queue_dir, task_ids, hub_id or (b.get("hub") or {}).get("id"), branch, verdict, reasons, "deterministic", sha, failed=failed)
                            if failed:
                                logger.warning(
                                    "branch %s: wrote %d of %d task logs for verdict %s; failed ids: %s",
                                    branch, logged, logged + len(failed), verdict, ", ".join(failed),
                                )
                        verdicts = load_verdicts(queue_dir)
                elif existing is not None:
                    clear_verdict(queue_dir, branch, sha)
                    verdicts = load_verdicts(queue_dir)
                if past_limit and not verdict:
                    b["reverify"] = REVERIFY_BEHIND_TEXT  # on the row: a clean branch has no stored verdict; branch_reverify.Reasons.of reads it
        except (ValueError, OSError, RuntimeError) as exc:
            logger.warning("Deterministic verdict check failed for %s (non-fatal): %s", branch, exc)
        b.update(get_verdict(queue_dir, branch, sha, verdicts))
    branch_reverify.annotate_reverify(branches)
    return branches


def _piece_result(piece_name, hub_name, verdict, status):
    return {"piece_name": piece_name, "hub_name": hub_name, "verdict": verdict, "status": status}


def compute_piece_branch_verdict(branch_name, *, repo_root=None, main_branch="master", run_git=None,
                                 queue_dir=None, hub_lookup=None):
    """Per-piece verdict for one hub piece branch: {piece_name, hub_name, verdict, status}.

    Judges the PIECE's own diff (origin/<main>...origin/<branch>) and whether it touches tests, never the whole hub:
    the hub is resolved only to name it (resolve_owner) and never changes the verdict. Like every deterministic
    check this never returns "merge" (that needs a real review): a clean piece is "hold", a problem is
    "needs-work" or "discard". Dependencies (run_git, repo_root, hub_lookup) are injected, as elsewhere in this
    module. Never raises: any failure yields a "hold" result whose status names the cause.
    """
    piece_name = str(branch_name or "").split("/", 1)[-1]
    hub_name = None
    if not branch_name or run_git is None or repo_root is None:
        return _piece_result(piece_name, hub_name, "hold", "cannot verify: no branch, repo root or git runner")
    try:
        task_ids, hub_id = resolve_owner(repo_root, main_branch, branch_name, run_git, queue_dir, hub_lookup)
        hub_name = hub_id
        if task_ids:
            piece_name = task_ids[0]
    except Exception as exc:  # noqa: BLE001 -- best-effort owner lookup
        logger.warning("Owner lookup failed for %s (non-fatal): %s", branch_name, exc)
    try:
        verdict, reasons = run_deterministic_checks(repo_root, main_branch, branch_name, run_git)
    except Exception as exc:  # noqa: BLE001 -- never break the hub card listing
        logger.warning("Piece verdict checks failed for %s (non-fatal): %s", branch_name, exc)
        return _piece_result(piece_name, hub_name, "hold", f"checks could not run: {type(exc).__name__}")
    if verdict in VERDICTS and verdict != "merge":
        return _piece_result(piece_name, hub_name, verdict, "; ".join(reasons) or verdict)
    ok, out = _git_out(run_git, ["diff", "--name-only", f"origin/{main_branch}...origin/{branch_name}"], repo_root)
    if not ok:
        return _piece_result(piece_name, hub_name, "hold", "could not read the piece's diff")
    files = [ln.strip() for ln in out.splitlines() if ln.strip()]
    if not files:
        return _piece_result(piece_name, hub_name, "hold", "piece has no diff against " + main_branch)
    tests = [f for f in files if re.search(r"(^|/)(test_[^/]*|[^/]*_test\.py|[^/]*\.test\.[a-z]+|tests?)(/|$)", f)]
    if not tests:
        return _piece_result(piece_name, hub_name, "hold", f"no conflicts; {len(files)} file(s) changed, no tests touched")
    return _piece_result(piece_name, hub_name, "hold", f"no conflicts; {len(files)} file(s) changed, {len(tests)} test file(s)")
