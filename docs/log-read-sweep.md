# Log read sweep

Scope: whole-file reads (`readFileSync` / `readFile`) of `*.log` paths under `src/`.
This document is a record only. It changes no code and rotates no log. Rotation of
`queue-watchdog.log` and switching readers to bounded reads are later items (see "Later items").

## How the total was counted

- Same-line grep: `grep -rn 'readFileSync|readFile(' src | grep '\.log'` returns 45 lines.
- Not `*.log` reads (excluded, 8 lines): `src/sandbox.test.js:327` and `src/sweep-durations.test.js:46` (the word `console.log` only); `src/test-box.test.js:80` and `:220` (read `/proc`, the `seen.log` is a write); `src/stalled-task-question.test.js:392, 517, 554, 577` (`stalled-task-question.log.jsonl`, not a `*.log` suffix).
- Verified `*.log` whole-file reads by grep: 37 (table below).
- Production reads that the same-line grep cannot see, because the path is a variable: 2 (table below). Found by reading `src/pipeline-history.js` and `src/lane-idle-meter.js`.
- Total rows: 39.

## Production reads (src, not tests)

| file | line | function | log path | whole-file read | why it grows |
|---|---|---|---|---|---|
| src/pipeline-history.js | 75 | readPipelineHistory | `pipeline-history.log` under `pipelineDir` (path built from `p`; exact join not checked in this pass) | yes (`fs.readFileSync(p)`) | every pipeline event is appended and never trimmed |
| src/lane-idle-meter.js | 34 | readJsonLines (called from busyIntervals, line 48) | `pipeline-history.log` (the history path passed to busyIntervals) | yes (`fs.readFileSync(file, 'utf8')`) | every pipeline attempt row is appended and never trimmed |

Not counted as whole-file `*.log` reads:

- src/pipeline-health-audit.js, `readLogTail` (line 172): reads only the last `LOG_TAIL_MAX_BYTES` of each log with `openSync` / `readSync`. This is already bounded. It is the reader side of the `queue-watchdog.log` anomaly.
- src/lane-idle-meter.js line 44 and src/pipeline-health-audit.js line 67: whole-file reads of JSON, not `*.log` paths.

## Test-file reads (fixtures written by the tests, not production)

These read small fixture logs that each test writes itself. They do not grow in production.

| file | line | function | log path | whole-file read | why it grows |
|---|---|---|---|---|---|
| src/dispatch-tick.test.js | 114 | test body | dispatch-queue-history.log | yes | no (fixture) |
| src/local-client-resilience.test.js | 698 | test body | instances/pipeline-history.log | yes | no (fixture) |
| src/critical-chain.test.js | 239 | test body | critical-claim-audit.log | yes | no (fixture) |
| src/node-code-drain.test.js | 283 | test body | instances/code-restart.log | yes | no (fixture) |
| src/node-code-drain.test.js | 407 | test body | instances/code-restart.log | yes | no (fixture) |
| src/node-code-drain.test.js | 442 | test body | instances/code-restart.log | yes | no (fixture) |
| src/node-code-drain.test.js | 458 | test body | instances/code-restart.log | yes | no (fixture) |
| src/node-code-drain.lanes.test.js | 141 | test body | `s.log` | yes | no (fixture) |
| src/node-code-drain.lanes.test.js | 171 | test body | `s.log` | yes | no (fixture) |
| src/next-claimable-task.test.js | 965 | test body | instances/pipeline-history.log | yes | no (fixture) |
| src/next-claimable-task.test.js | 1026 | test body | instances/pipeline-history.log | yes | no (fixture) |
| src/next-claimable-task.test.js | 1588 | claimAudit | feature-rank-claim-audit.log | yes | no (fixture) |
| src/next-claimable-task.test.js | 1673 | capAudit | cloud-pass-cap-audit.log | yes | no (fixture) |
| src/next-claimable-task.test.js | 1721 | test body | critical-claim-audit.log | yes | no (fixture) |
| src/next-claimable-task.test.js | 1774 | test body | critical-claim-audit.log | yes | no (fixture) |
| src/post-op/__tests__/hook-wiring.test.js | 79 | logRows | on-merge.log | yes | no (fixture) |
| src/apply-group-a-brain-dump.test.js | 284 | test body | instances/pipeline-history.log | yes | no (fixture) |
| src/apply-group-a-brain-dump.test.js | 329 | test body | instances/pipeline-history.log | yes | no (fixture) |
| src/node-lease-handback.test.js | 43 | log helper | instances/lease-handback.log | yes | no (fixture) |
| src/scheduler.test.js | 248 | test body | logs/x_y.log | yes | no (fixture) |
| src/wiki-index/privacy.test.js | 40 | test body | on-merge.log | yes | no (fixture) |
| src/wiki-index/feature-status.test.js | 91 | test body | on-merge.log | yes | no (fixture) |
| src/wiki-index/on-merge.test.js | 58 | test body | on-merge.log | yes | no (fixture) |
| src/wiki-index/on-merge.test.js | 120 | test body | on-merge.log | yes | no (fixture) |
| src/wiki-index/on-merge.test.js | 243 | logRows | on-merge.log | yes | no (fixture) |
| src/dispatch-claim.test.js | 122 | test body | dispatch-queue-history.log | yes | no (fixture) |
| src/dispatch-claim.test.js | 175 | test body | dispatch-queue-history.log | yes | no (fixture) |
| src/dispatch-claim.test.js | 226 | test body | dispatch-queue-history.log | yes | no (fixture) |
| src/dispatch-claim.test.js | 239 | test body | dispatch-queue-history.log | yes | no (fixture) |
| src/dispatch-claim.test.js | 532 | stallHistory | dispatch-queue-history.log | yes | no (fixture) |
| src/task-sources.test.js | 3726 | test body | instances/pipeline-history.log | yes | no (fixture) |
| src/local-tool-client.test.js | 2532 | test body | instances/tool-loop-audit.log | yes | no (fixture) |
| src/pinned-lane.test.js | 44 | calls | systemctl.log | yes | no (fixture) |
| src/lib/git-empty-files.test.js | 76 | test body | moved.log | yes | no (fixture) |
| src/one-shot-lane-real.test.js | 80 | log helper | logs/local-worker-${laneId}.log | yes | no (fixture) |
| src/ollama-http.test.js | 77 | test body | instances/pipeline-history.log | yes | no (fixture) |
| src/ollama-http.test.js | 95 | test body | instances/pipeline-history.log | yes | no (fixture) |

Note: the "function" column for test rows is the enclosing helper where the line shows one (e.g. `claimAudit`, `logRows`); otherwise it is the test body. Enclosing names for the inline test rows were not each checked.

## Later items

- Rotate or cap `queue-watchdog.log` at its writer. Not done in this sweep.
- Switch `readPipelineHistory` in src/pipeline-history.js (line 75) to a bounded read (tail or streamed).
- Switch `readJsonLines` in src/lane-idle-meter.js (line 34, used by `busyIntervals`) to a bounded read of `pipeline-history.log`.
