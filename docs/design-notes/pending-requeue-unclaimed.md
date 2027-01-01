# Diagnosis: apply-retry requeue to pending is not claimed

Status: diagnosis only. No file under `src/`, `scripts/` or `queue/` was changed. The cause of the observed 8 to 15 minute stall is NOT confirmed.

## 1. Requeue path (failed apply to a record in pending)

- `src/apply-retry-check.js:48` `function isApplyFailure(task) {` returns `task.blockedStage === 'apply'`.
- `src/apply-retry-check.js:200` `function applyRetryCheck({ blockedDir, pendingDir, ... })` receives `pendingDir` injected by its caller.
- `src/apply-retry-check.js:496` `recordModelOutcome({ callId: task.abCallId, outcome: 'requeued', ... })`.
- `src/apply-retry-check.js:497` `appendHistoryEvent(task, 'requeued', task.blockedReason || undefined);`.
- `src/apply-retry-check.js:500` `const newPath = path.join(pendingDir, name);`.
- `src/apply-retry-check.js:501` `fs.mkdirSync(pendingDir, { recursive: true });`.
- `src/apply-retry-check.js:504` `fs.unlinkSync(filePath);` removes the blocked copy after the pending copy is written.
- `main()` (the end of `src/apply-retry-check.js`) builds `pendingDir` as `path.join(queueDir, 'pending')` and runs as a one-shot node process.

Open discrepancy: the file's own comments (around the `INFRA_APPLY_RE` and `GIT_TIMEOUT_RE` definitions) say DNS and git-timeout apply failures take the approved-release path, not the requeue path. The observed DNS and timeout requeues therefore do not match those comments. This is not resolved here.

## 2. Claim rules (what makes a pending record unclaimable)

The claim reader is `pickClaimableTasks` in `src/next-claimable-task.js`. Per candidate record, the following skip it:

- `src/next-claimable-task.js:272` a hold with `hold.active === true` and `hold.id === task.id`.
- `src/next-claimable-task.js:274` a `superseded by` replaced-by link (`supersededNote`, defined at `:103`).
- `src/next-claimable-task.js:228` `const coreGate = (t) => {`: a `scope: 'core'` source is not claimable off the core project. Uses `sourceEligibleHere` (`src/lib/source-scope.js:55`) and `activeRepoIsCore` (`src/lib/source-scope.js:32`).
- `src/next-claimable-task.js:294` `taskMatchesScope(...)`: a lane-scope mismatch skips the record and records `scopeSkipReason(...)` (`:295`). `taskMatchesScope` is defined at `src/lane-scope-filter.js:25` and `scopeSkipReason` at `src/lane-scope-filter.js:58`.
- `src/next-claimable-task.js:279` `if (pinnedWorker === instanceId) {`: a record pinned to this instance is taken first.

No `activeProject` tie-break was found in `src/next-claimable-task.js` (grep for `activeProject` returns no hits in that file). The body of `taskMatchesScope` (`src/lane-scope-filter.js:25` to `:57`) was not read, so whether it excludes a pool-project record while another project is active is NOT yet shown.

Protected case (must stay claimable): a pool-project record in pending with one `requeued` history entry, while a different project is active. Required invariant: the record's own eligibility is checked before any project-level tie-break or freshness deferral, and any skip is keyed on the record id plus its project, never the active project alone.

## 3. Measured ages of requeued records in queue/pending/

Status: unmeasured: `pendingDir` is not reachable from this checkout (`ls -d queue` returns `No such file or directory`). No count, oldest age or median is quoted here. The 2026-11-10 observations (8 to 15 minutes, three times) are reported, not measured.

Re-runnable command, from the repo root of the live pipeline checkout:

```
node -e "const fs=require('fs'),path=require('path');const {pipelineDir}=require('./src/config.js').getConfig();const d=path.join(pipelineDir,'queue','pending');const now=Date.now();const ages=[];for(const f of fs.readdirSync(d).filter(n=>n.endsWith('.json'))){const t=JSON.parse(fs.readFileSync(path.join(d,f),'utf8'));if(!(t.history||[]).some(e=>e&&e.event==='requeued'))continue;ages.push(now-fs.statSync(path.join(d,f)).mtimeMs)}ages.sort((a,b)=>a-b);console.log(JSON.stringify({count:ages.length,oldestMs:ages.length?ages[ages.length-1]:null,medianMs:ages.length?ages[Math.floor((ages.length-1)/2)]:null}))"
```

Age source: file mtime. Unverified: the `history` and `event` field names (not checked against `src/task-history.js`) and the `getConfig().pipelineDir` export (not read). Verify both before trusting the output.

## 4. Recommendation

No code defect is proven. Two candidates remain open: (a) the lane-scope predicate excludes the record, or (b) the delay is lane capacity. Do not choose a mechanism fix until both are measured.

Next step (read-only): run the section 3 command on the live pipeline, and read `taskMatchesScope` (`src/lane-scope-filter.js:25` to `:57`).

If (a) is confirmed, the single candidate fix is in `src/lane-scope-filter.js` and `src/next-claimable-task.js`. Its named test: a pool-project apply-retry record in pending, with another project active, is still claimed by a lane. Rollback: revert those two files. Manual re-carry of a record is a workaround; the fix task is the one that makes this test pass.

## Constraints

No change to `queue/`. No constants, thresholds or timeouts were added in this note. No model is chosen. The note contains no user email or record contents.
