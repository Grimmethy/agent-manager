"""Foreign-hub predecessor helpers (HUB0585 piece 1/4).

A hub piece must not merge while an earlier piece of a DIFFERENT hub that it stacks on
is still unmerged. This module only computes that fact. It wires nothing and writes nothing.

Formats used (copied from existing code, not invented):
- Task trailer: the `^Task:\\s*(\\S+)` pattern with re.MULTILINE, the same as
  `_TASK_TRAILER_RE` in app_branch_helpers.py. A trailer id looks like `HUB0113-01-...`.
- Hub id in a commit subject: the `^(HUB\\d{4,})(?:-\\d+)?\\b` pattern, the same as
  `_HUB_TITLE_LABEL_RE` in app_branch_helpers.py.
- Piece number: the digits after the hub id in a trailer id (`HUB0113-01-...` -> `01`).

Every git call goes through the injected `run_git(args, repo_root)` and raises on failure.
The caller handles the error, as branch_task_ids does.
"""

import re

_TASK_TRAILER_RE = re.compile(r"^Task:\s*(\S+)", re.MULTILINE)
_HUB_TITLE_LABEL_RE = re.compile(r"^(HUB\d{4,})(?:-\d+)?\b")
_PIECE_ID_RE = re.compile(r"^(HUB\d{4,})-(\d+)")

_FIELD_SEP = "\x1f"
_RECORD_SEP = "\x1e"
_LOG_FORMAT = "%H" + _FIELD_SEP + "%s" + _FIELD_SEP + "%b" + _RECORD_SEP


def _parse_log(text):
    """Yield (sha, subject, body) for each commit in the log text."""
    for record in (text or "").split(_RECORD_SEP):
        record = record.strip("\n")
        if not record.strip():
            continue
        parts = record.split(_FIELD_SEP, 2)
        if len(parts) != 3:
            continue
        yield parts[0].strip(), parts[1], parts[2]


def foreign_branch_commits(run_git, repo_root, main_branch, full_ref):
    """Commits on origin/<main_branch>..<full_ref>.

    Returns a list with one record per commit:
      {"commit": sha, "hubId": hub id from the subject or None,
       "pieceIds": [Task trailer ids from the body, in order]}
    Raises when git fails.
    """
    text = run_git(["log", f"origin/{main_branch}..{full_ref}", f"--format={_LOG_FORMAT}"], repo_root)
    out = []
    for sha, subject, body in _parse_log(text):
        m = _HUB_TITLE_LABEL_RE.match(subject.strip())
        out.append({
            "commit": sha,
            "hubId": m.group(1) if m else None,
            "pieceIds": _TASK_TRAILER_RE.findall(body),
        })
    return out


def merged_piece_ids(run_git, repo_root, main_branch):
    """Set of (hubId, pieceNo) pairs for every Task trailer reachable from origin/<main_branch>.

    pieceNo is the digit string from the trailer id, e.g. `01` from `HUB0113-01-...`.
    Raises when git fails.
    """
    text = run_git(["log", f"origin/{main_branch}", f"--format={_LOG_FORMAT}"], repo_root)
    pairs = set()
    for _sha, _subject, body in _parse_log(text):
        for token in _TASK_TRAILER_RE.findall(body):
            m = _PIECE_ID_RE.match(token)
            if m:
                pairs.add((m.group(1), m.group(2)))
    return pairs


def hubs_with_unmerged_foreign_pieces(foreign_commits, own_hub_id, pieces_by_hub, merged_pairs):
    """Map each foreign hub with unmerged pieces to its missing piece numbers.

    Pure: does no I/O and does not mutate its inputs.
    - A commit whose subject hub id equals own_hub_id is dropped. It stays in foreign_commits,
      so the caller can count it. The key is the subject hub id only, never body text.
    - pieces_by_hub maps a hub id to an iterable of piece number strings (e.g. "01").
    - A piece is missing when (hub, piece) is not in merged_pairs.
    Returns {hub_id: [missing piece numbers]} for hubs with at least one missing piece.
    """
    hubs = []
    for commit in foreign_commits:
        hub = commit.get("hubId")
        if not hub or hub == own_hub_id:
            continue
        if hub not in hubs:
            hubs.append(hub)
    result = {}
    for hub in hubs:
        missing = [p for p in (pieces_by_hub.get(hub) or []) if (hub, p) not in merged_pairs]
        if missing:
            result[hub] = missing
    return result


def format_refusal(results):
    """Refusal text naming each foreign hub and its missing piece numbers. `results` is the dict
    returned by hubs_with_unmerged_foreign_pieces."""
    lines = ["Refusing to merge: earlier foreign-hub pieces are unmerged."]
    for hub, missing in results.items():
        lines.append(f"{hub}: missing piece(s) {', '.join(missing)}")
    return "\n".join(lines)
