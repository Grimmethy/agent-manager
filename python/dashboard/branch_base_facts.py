"""Answers ahead and behind for every unmerged branch from one git call, so the listing does not start one rev-list per branch.

memo_for runs one for-each-ref with %(ahead-behind:origin/<main>) over refs/remotes/origin/agent/ and keeps {head sha: (ahead, behind)}.
ahead and behind are answered from that table. The trailers of a branch are remembered under 'ahead:<ahead>' in place of the base sha: they are the
commits of the branch that are not on the default branch, and the default branch only moves forward, so while the head and that count are the same
the commits are the same. Every other call, and every call for a head that is not in the table, goes to the memo unchanged. When the command fails or a
line cannot be read, the table is left empty (or without that line) and one warning is logged."""
import logging

logger = logging.getLogger(__name__)


def _parse(out):
    table = {}
    bad = 0
    for line in out.splitlines():
        parts = line.split(' ')
        if len(parts) != 3 or not parts[0]:
            bad += 1
            continue
        try:
            table[parts[0]] = (int(parts[1]), int(parts[2]))
        except ValueError:
            bad += 1
    return table, bad


def _load(repo_root, main_branch, run_git):
    fmt = '--format=%(objectname) %(ahead-behind:origin/' + main_branch + ')'
    try:
        out = run_git(['for-each-ref', fmt, 'refs/remotes/origin/agent/'], repo_root)
    except Exception as exc:  # noqa: BLE001 -- the table only accelerates; any failure falls back to per-branch git
        logger.warning('branch facts: combined for-each-ref failed, using per-branch git (%s: %s)', type(exc).__name__, exc)
        return {}
    table, bad = _parse(out)
    if bad:
        logger.warning('branch facts: %d unreadable line(s) of the combined for-each-ref left out', bad)
    return table


def memo_for(repo_root, main_branch, run_git, memo):
    table = _load(repo_root, main_branch, run_git)

    def get(root, base_sha, head_sha, kind, compute, final=lambda value: True, extra=''):
        facts = table.get(head_sha) if head_sha else None
        if facts is None or kind not in ('ahead', 'behind', 'trailers', 'candidates'):
            return memo(root, base_sha, head_sha, kind, compute, final=final, extra=extra)
        if kind == 'ahead':
            return facts[0]
        if kind == 'behind':
            return facts[1]
        return memo(root, 'ahead:' + str(facts[0]), head_sha, kind, compute, final=final, extra=extra)

    return get
