"""After a branch is merged into ANOTHER project's main, fast-forward that project's own checkout so the merged code is the code that runs.

Why (2026-11-30): the merge route fast-forwarded only the dashboard's own repo. The workers of a plugin repo (the verifier, the merger, the grill trigger ...) run from that
repo's checkout and replace themselves when its files change, but nothing changed them: merged worker code sat on origin, unused, until a person ran `git merge --ff-only` in
the checkout. That day two merged pieces of a new worker waited that way, and the pieces built on them could not be reviewed against a live prerequisite.

Safe by refusal. The checkout is fast-forwarded ONLY when every one of these holds; otherwise it is left exactly as it is and the reason is returned for the merge answer:
  - it is a git checkout and its current branch IS the project's main branch (an apply may have it on an agent/* branch: never touched then);
  - no tracked file is modified (uncommitted work is never discarded or merged over);
  - the local branch has no commit that origin lacks (a real fast-forward, never a merge commit);
  - no file the incoming commits ADD already exists there untracked (git would refuse halfway).
Never a reset, a force, a stash or a checkout. AGENT_MANAGER_SYNC_PROJECT_CHECKOUT=off turns it off. The dashboard's own repo keeps its own path (app._sync_live_checkout),
which also decides about restarting the dashboard.

Layout note: scripts/size-ratchet-check.js measures a top-level python def to the end of the FILE, so the steps live in a small class and the entry point comes last.
"""
import os


class Steps:
    @staticmethod
    def skipped(code, reason):
        return {"synced": False, "reason_code": code, "reason": reason}

    @staticmethod
    def lines(text):
        return [line.strip() for line in str(text or "").splitlines() if line.strip()]

    @staticmethod
    def refusal(repo, main_branch, run_git):
        """The reason this checkout must not be fast-forwarded now, as a result dict, or None when it may be."""
        try:
            current = run_git(["rev-parse", "--abbrev-ref", "HEAD"], repo).strip()
        except Exception as e:  # noqa: BLE001
            return Steps.skipped("not-repo", f"not a git checkout or git failed: {e}")
        if current != main_branch:
            return Steps.skipped("other-branch", f"the checkout is on '{current}', not '{main_branch}' -- left untouched")
        if Steps.lines(run_git(["status", "--porcelain", "--untracked-files=no"], repo)):
            return Steps.skipped("tracked-dirty", "the checkout has uncommitted changes to tracked files -- left untouched, sync it by hand")
        remote = f"origin/{main_branch}"
        ahead = int(run_git(["rev-list", "--count", f"{remote}..HEAD"], repo).strip() or "0")
        if ahead:
            return Steps.skipped("local-ahead", f"local '{main_branch}' has {ahead} commit(s) not on {remote} -- left untouched")
        added = set(Steps.lines(run_git(["diff", "--name-only", "--diff-filter=A", f"HEAD..{remote}"], repo)))
        if added:
            collisions = sorted(added & set(Steps.lines(run_git(["ls-files", "--others"], repo))))
            if collisions:
                return Steps.skipped("untracked-collision", f"untracked files block the fast-forward: {', '.join(collisions[:10])}")
        return None


def sync_project_checkout(repo_path, main_branch, run_git, env=None):
    """Fast-forward `repo_path`'s checkout of `main_branch` to origin, when it is safe (see the module text). Never raises.

    run_git(args, cwd) -> stdout, raising on failure (app._run_git). Returns {"synced": True, "changed": bool, "from": sha, "to": sha, "files": n} or
    {"synced": False, "reason_code": ..., "reason": ...}.
    """
    env = os.environ if env is None else env
    if str(env.get("AGENT_MANAGER_SYNC_PROJECT_CHECKOUT") or "on").strip().lower() == "off":
        return Steps.skipped("off", "AGENT_MANAGER_SYNC_PROJECT_CHECKOUT=off")
    repo = str(repo_path)
    try:
        run_git(["fetch", "-q", "origin", main_branch], repo)
        refused = Steps.refusal(repo, main_branch, run_git)
        if refused:
            return refused
        before = run_git(["rev-parse", "HEAD"], repo).strip()
        run_git(["merge", "--ff-only", f"origin/{main_branch}"], repo)
        after = run_git(["rev-parse", "HEAD"], repo).strip()
        if before == after:
            return {"synced": True, "changed": False, "from": before, "to": after, "files": 0}
        files = Steps.lines(run_git(["diff", "--name-only", before, after], repo))
        return {"synced": True, "changed": True, "from": before, "to": after, "files": len(files)}
    except Exception as e:  # noqa: BLE001 -- the merge already landed: a failed sync is reported, never raised
        return Steps.skipped("git-failed", str(e)[:300])
