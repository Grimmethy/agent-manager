# runBashTool drafting path holds the machine-wide lock with no time limit

Source entry (brain dump):

> runBashTool drafting path holds the machine-wide lock with no time limit
>
> `src/local-tool-fs-tools.js:548` wraps the command in `withApplyLock`, and `withApplyLock` at `:461-470` calls `flock` without `-n` or a timeout. The drafting path has no time limit. If a command hangs, every merge and apply on the machine waits indefinitely. This is not changed by this plan, because the task asks for no timeout.

Code references (checked against the source):

- `src/local-tool-fs-tools.js:469` -- `function withApplyLock(fn, lockPath = applyLockPath())`, which runs `execFileSync('flock', [String(APPLY_LOCK_CHILD_FD)], ...)` with no `-n` and no timeout.
- `src/local-tool-fs-tools.js` -- `runWithWriteLock` (about line 543) falls through to `withApplyLock` for non-worktree roots.
- `runBashTool` (around line 548 per the entry; verify the exact line before relying on it) wraps the command in the lock on the drafting path.

Other callers of `withApplyLock`: `src/local-tool-client.js` (import and turn lock use), `src/local-tool-task-tools.js` (import).

Later: bounding the apply-lock wait (`-n` or a timeout in `withApplyLock`) is a separate fix task and is not part of this plan.
