# Dirty-Clone Release Notes — Schema & Clean-State Trigger Verification

This document records the verified in-code facts about how dirty-clone blocks
are stamped, what fields a blocked record carries, and how the clean-state
trigger fires. No code changes were made; every value below was confirmed by
reading the real source.

---

## 1. Exact stored reason text for dirty-clone blocks

**Constant:** `DIRTY_CLONE_ERROR_PREFIX` in `src/git-runner.js:58`

```js
const DIRTY_CLONE_ERROR_PREFIX = 'apply clone is dirty';
```

**Full reason string actually stored on the task** (one of three call sites in
`src/git-runner.js` that throw with this prefix; the "real" uncommitted-changes
path is the canonical one):

```
apply clone is dirty (uncommitted tracked changes: <files>) -- refusing to switch branches; this is a git-state problem, not a draft problem. Find what wrote to <repoRoot> and clean it.
```

- Source: `src/git-runner.js:459`
- The `<files>` and `<repoRoot>` placeholders are filled in at throw time from
  the caller's local variables.

The other two call sites (used by tests / simulated runs) produce:

- `src/git-runner.js:726` — `apply clone is dirty (uncommitted tracked changes: <dirtyTree>) -- simulated`
- `src/apply-task.test.js:1516` confirms the prefix is stable and the file list
  is included: `assert.ok(result.reason.startsWith(DIRTY_CLONE_ERROR_PREFIX) && /ARCH_REVIEW_CANDIDATES\.md/.test(result.reason), result.reason);`

**Where the reason lands on the task:** `src/apply-task.js:692`

```js
if (applyStage === 'apply-failed') {
  task.blockedStage = 'apply';
  task.blockedReason = result.reason;
}
```

So the full `DIRTY_CLONE_ERROR_PREFIX` string (with interpolated files and
repoRoot) is what ends up as `task.blockedReason` in `queue/blocked/<id>.json`.

---

## 2. Blocked-record schema (fields actually present)

A blocked record in `queue/blocked/<id>.json` carries at minimum:

| Field                | Set where                                          | Notes                                                                 |
|----------------------|----------------------------------------------------|-----------------------------------------------------------------------|
| `id`                 | task creation                                      | Stable task identifier                                                |
| `status`             | `apply-task.js` (via `apply-task.sh` move)         | `'blocked'` at this point                                             |
| `blockedStage`       | `src/apply-task.js:691`                            | `'apply'` for apply-failed; `'review'` for review rejection           |
| `blockedReason`      | `src/apply-task.js:692`                            | Full `result.reason` string; for dirty clone this is the `DIRTY_CLONE_ERROR_PREFIX` message |
| `applyRetryCount`    | `src/apply-retry-check.js:462` (incremented)       | Integer, defaults to 0 if absent (`Number(task.applyRetryCount) || 0`) |
| `applyRepoRoot`      | `src/config.js:133`                                | `process.env.AGENT_MANAGER_APPLY_REPO_ROOT \|\| repoRoot`             |
| `history`            | `src/lib/history.js` via `appendHistoryEvent`      | Array of `{stage, when, message, ...}` events                         |
| `implementResponse`  | implement pass output                              | Present on tasks that went through an implement stage                 |
| `source`             | task creation                                      | Origin of the task                                                    |

### Field that does NOT exist

`ownerRequeueCount` — grep for `ownerRequeueCount` in `src/` returns **zero
hits**. The equivalent counter that does exist is `applyRetryCount`. There is no
per-owner requeue tracking in the current code.

---

## 3. Clean-state trigger at `src/apply-retry-check.js:235`

**Exact line at `src/apply-retry-check.js:235`:**

```js
const holdRepo = getConfig().applyRepoRoot;
```

**Context (the full trigger, lines 230–246):**

```js
if (isInfraApplyFailure(task)) {
  if (approvedDirResolved && isApplyCloneClean()) {
    // Repo-level apply hold (set by apply-task.js on unattributable dirt): cleared only here,
    // once the apply clone is verifiably clean on a subsequent apply attempt. No timers.
    const holdRepo = getConfig().applyRepoRoot;
    if (holdRepo && getRepoApplyHold(holdRepo)) clearRepoApplyHold(holdRepo);
    step = 'record';
    if (isGitTimeoutApplyFailure(task)) task.applyTimeoutReleases = (Number(task.applyTimeoutReleases) || 0) + 1;
    delete task.blockedReason;
    delete task.blockedStage;
    task.status = 'approved';
    appendHistoryEvent(task, 'approved', 'apply-retry-check: apply-clone infrastructure failure cleared -- re-applying the already-approved result, no redraft');
    step = 'write';
    fs.mkdirSync(approvedDirResolved, { recursive: true });
    fs.writeFileSync(path.join(approvedDirResolved, name), JSON.stringify(task, null, 2));
    step = 'unlink';
    fs.unlinkSync(filePath);
    summary.released++;
  } else {
    // ... held branch (no retry burned) ...
  }
  continue;
}
```

**The two conditions that must BOTH be true for the clean-state trigger to fire:**

1. `isInfraApplyFailure(task)` is true — i.e. the task's `blockedReason` matches
   `INFRA_APPLY_RE` (defined at `src/apply-retry-check.js:117`):
   ```
   /apply clone is dirty|local changes to the following files would be overwritten|cannot rebase: you have unstaged changes|is outside repository at|did not match any file/i
   ```
2. `isApplyCloneClean()` returns true — i.e. the apply clone repo has no
   uncommitted tracked changes on the next tick.

When both are true: the repo-level apply hold is cleared, `blockedReason` and
`blockedStage` are deleted, the task status is set to `'approved'`, a history
event `'approved'` is appended, and the file is moved from `blocked/` to
`approved/`. **No redraft is burned.**

---

## 4. Acceptance checks

1. **Exact stored reason text for dirty-clone blocks**
   - Check: `grep -n "DIRTY_CLONE_ERROR_PREFIX = " src/git-runner.js`
   - Result: `src/git-runner.js:58: const DIRTY_CLONE_ERROR_PREFIX = 'apply clone is dirty';`
   - Full message confirmed at `src/git-runner.js:459`
   - **PASS**

2. **Blocked-record schema fields documented**
   - Check: fields `blockedStage`, `blockedReason`, `applyRetryCount`, `applyRepoRoot` all present in code; `ownerRequeueCount` absent.
   - Result: `blockedStage` at `src/apply-task.js:691`; `blockedReason` at `src/apply-task.js:692`; `applyRetryCount` at `src/apply-retry-check.js:428,462`; `applyRepoRoot` at `src/config.js:133`; `ownerRequeueCount` returns 0 grep hits in `src/`.
   - **PASS**

3. **Clean-state trigger at `src/apply-retry-check.js:235` confirmed**
   - Check: `sed -n '233,237p' src/apply-retry-check.js`
   - Result: line 235 is `const holdRepo = getConfig().applyRepoRoot;` inside the `if (approvedDirResolved && isApplyCloneClean())` branch that clears the hold, deletes `blockedReason`/`blockedStage`, sets `status = 'approved'`, and moves the file to `approved/`.
   - **PASS**

4. **No code changes made (only docs file created)**
   - Check: only `docs/dirty-clone-release-notes.md` was written; no `.js` file was edited.
   - Result: this pass used `write_file` once, for the notes file only.
   - **PASS**
