# Scanning tools sweep: full-body parses where only headers are needed

Date: 2026-12-24

## Scope

This is a record, not a fix. It lists read-only tool paths under `src/` that parse a whole queued-task JSON file where a header (summary) read would be enough. Each entry is marked as not fixed in this step. Examples are synthetic; no task body content appears here.

## Chain state (checked in this checkout)

- `scanTaskHeaders` does NOT exist in this checkout. `grep -rn scanTaskHeaders src` returns no hits. `src/task-anywhere.js` exports only `findTaskAnywhere`, `QUEUE_STATES` and `readJsonSafe`.
- The `search_tasks` result has NO `scanned`, `skipped`, `truncated` or `elapsed_ms` fields. `searchTasksTool` in `src/local-tool-task-tools.js` returns only `{ results }`.
- `elapsed_ms` appears only in `src/tool-timeout-log.js` (its timeout log line), not in any search result.
- So the earlier chain steps are not visible here. This doc does not claim that `search_tasks` uses `scanTaskHeaders`.
- Correction to the plan: `searchTasksTool` lives in `src/local-tool-task-tools.js` (defined at line 145), not in `src/local-tool-client.js`. `local-tool-client.js` only imports it.

## Method

1. `grep -rn "readJsonSafe(" src` returns 22 hits. All 22 are in Table A.
2. `grep -rn "JSON.parse(fs.readFileSync" src | wc -l` returns 852, counting test files. Table C lists only the non-test hits that were read, so it is partial.
3. Read `src/local-tool-task-tools.js` lines 1-217 to find the search path, which the grep did not show.

Limitation: an earlier grep was capped at 20 results, so the first attempt showed 20 of the 22 `readJsonSafe(` hits. The full list was taken in a second grep. Enclosing functions are recorded only where they were read.

## Table A: `readJsonSafe(` hits in `src` (all 22)

| file:line | enclosing function (call text) | header fields used | full body parsed | verdict |
|---|---|---|---|---|
| src/task-anywhere.js:25 | readJsonSafe definition | n/a (helper) | yes (whole file) | helper, see the callers below |
| src/task-anywhere.js:50 | findTaskAnywhere, readJsonSafe(...) drafting lane probe | returns the whole object to callers | yes | mixed: header-only for summary reads, body-needed for section reads (see readTaskTool) |
| src/task-anywhere.js:55 | findTaskAnywhere, readJsonSafe(...) QUEUE_STATES probe | as above | yes | mixed, as above |
| src/task-anywhere.js:59 | findTaskAnywhere, readJsonSafe(...) adhoc probe | as above | yes | mixed, as above |
| src/task-anywhere.js:62 | findTaskAnywhere, readJsonSafe(...) derived probe | as above | yes | mixed, as above |
| src/task-anywhere.js:65 | findTaskAnywhere, readJsonSafe(...) no-action archive probe | as above | yes | mixed, as above |
| src/task-anywhere.js:75 | findTaskAnywhere, readJsonSafe(...) dated archive probe | as above | yes | mixed, as above |
| src/chat-task-requeue.js:36 | readJsonSafe definition | n/a | n/a | helper, not read this pass |
| src/chat-task-requeue.js:49 | readJsonSafe(p) call, enclosing function not read this pass | not read this pass | yes | not assessed |
| src/done-unmerged-requeue.js:24 | readJsonSafe definition | n/a | n/a | helper, not read this pass |
| src/done-unmerged-requeue.js:42 | readJsonSafe(p) call, enclosing function not read this pass | not read this pass | yes | not assessed |
| src/done-unmerged-requeue.js:111 | readJsonSafe(taskPath) call, enclosing function not read this pass | not read this pass | yes | not assessed |
| src/fabricated-path-recheck-sweep.js:50 | readJsonSafe(filePath) call, enclosing function not read this pass | not read this pass | yes | not assessed |
| src/migrate-history-status-note.js:34 | readJsonSafe definition | n/a | n/a | helper, not read this pass |
| src/migrate-history-status-note.js:106 | readJsonSafe(file) call, enclosing function not read this pass | not read this pass | yes | not assessed (migration script, not a read-only tool) |
| src/node-stale-copies.js:43 | readJsonSafe definition | n/a | n/a | helper, not read this pass |
| src/node-stale-copies.js:145 | readJsonSafe(srcFile) call, enclosing function not read this pass | not read this pass | yes | not assessed |
| src/pool-projects.js:227 | readJsonSafe definition | n/a | n/a | helper, not read this pass |
| src/pool-projects.js:234 | readJsonSafe(...) dependency lookup, enclosing function not read this pass | not read this pass | yes | not assessed (dependency lookup) |
| src/queue-owner.js:87 | readJsonSafe(file) call, enclosing function not read this pass | not read this pass | yes | not assessed |
| src/queue-owner.js:119 | readJsonSafe(file) call, enclosing function not read this pass | not read this pass | yes | not assessed |
| src/queue-owner.js:168 | readJsonSafe(dst) call, enclosing function not read this pass | not read this pass | yes | not assessed |

Rows marked "not assessed" are outside the chat read-only tools, so they are outside this sweep's tool scope. They are recorded so the count matches the grep.

## Table B: read-only tool paths (search_tasks and read_task)

| file:line | enclosing function | header fields used | full body parsed | verdict |
|---|---|---|---|---|
| src/local-tool-task-tools.js:194 | searchTasksTool (default, non-similar path) | id (from file name fallback), title, source (filter), then the taskSummary fields for output | yes, JSON.parse of every candidate until 15 matches | header-only on the default path: no body field is read to decide a match |
| src/local-tool-task-tools.js:176 | searchTasksTool (similar path, similar=true) | id, title, promptContext | yes | body-needed: promptContext is a body field |
| src/local-tool-task-tools.js:19 | taskSummary (output mapper, no parse) | id, title, domain, source, status, blockedReason, blockedStage, branch, compareUrl, doneMarker, createdAt, reviewedAt, appliedAt, localRejectCount, needsClarification, stalenessFlag, contextTrimFlag, subTasks, progress, coordinatorBlocked | n/a | header-only: all fields are top-level header fields |
| src/local-tool-task-tools.js:87 | readTaskTool (summary branch) | taskSummary fields, via findTaskAnywhere | yes (through findTaskAnywhere) | header-only for the summary; the full file is still parsed |
| src/local-tool-task-tools.js:145 | searchTasksTool (definition) | n/a | n/a | n/a |

## Table C: `JSON.parse(fs.readFileSync` hits in `src` (non-test, partial)

| file:line | enclosing function | header fields used | full body parsed | verdict |
|---|---|---|---|---|
| src/abandoned-recheck.js:24 | not read this pass | not read this pass | yes | not assessed |
| src/adhoc-staleness-flag.js:260 | not read this pass | not read this pass | yes | not assessed |
| src/adhoc-staleness-flag.js:276 | not read this pass | not read this pass | yes | not assessed |
| src/apply-adhoc-diff.js:670 | not read this pass | domain (filter) | yes | not assessed (apply path, not read-only) |
| src/apply-adhoc-diff.js:672 | not read this pass | not read this pass | yes | not assessed (apply path) |
| src/apply-group-a-brain-dump.js:37 | not read this pass | not read this pass | yes | not assessed (registry file, not a task) |
| src/apply-group-a-brain-dump.js:166 | not read this pass | not read this pass | yes | not assessed (brain-dump file, not a task) |
| src/apply-group-a-brain-dump.js:412 | not read this pass | not read this pass | yes | not assessed (domains file, not a task) |

Table C is partial. The grep counts 852 hits including test files, and the rest were not read.

## Follow-up list (not fixed in this step)

1. src/local-tool-task-tools.js:194, searchTasksTool default path. Header-only; the match uses only id, title and source. Follow-up: read the header fields without parsing the body fields, and stop at the match cap. Not fixed here.
2. src/local-tool-task-tools.js:87 and src/task-anywhere.js:50 to :75, readTaskTool summary branch. Header-only for summary reads; still parses the whole file through findTaskAnywhere. Follow-up: a summary-only header read. Not fixed here.
3. Finish the sweep: read the enclosing functions for the "not read this pass" rows in Tables A and C, and rerun the greps with narrower directories to cover the rest of the 852 JSON.parse hits. Not done in this step.

## Notes

- Time limit context: the 4.5-minute search matches the full-body parse of every candidate file when a query matches few or no tasks. The 15-result break only helps when matches are found early.
- No timings were measured in this step.
