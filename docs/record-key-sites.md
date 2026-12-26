# Record key sites (step 2 of 4)

Read-only inventory of every place a queue item, draft, or review vote is given a key, and every keyed lookup or delete. Built from `grep` over `src/queue-*.js`, `src/draft-*.js`, `src/review-vote-*.js`, `src/developer-case-queue.js`, and the adjacent modules listed below. No source was changed.

Columns: file, line, function, key expression, and operation (write, lookup, or delete). "Derives from path or model" marks keys built from a file path, a model name, or similar.

## Verified module paths

- Queue: `src/queue-adhoc-submit.js`, `src/queue-adhoc-task.js`, `src/queue-cache.js`, `src/queue-events.js`, `src/queue-owner.js`, `src/queue-owner-cli.js`, `src/queue-presence.js`, `src/queue-reconcile.js`
- Draft: `src/draft-attempt-record.js`, `src/draft-base-check.js`, `src/draft-file-guard.js`, `src/draft-preflight.js`, `src/draft-quota.js`, `src/draft-rate-limit.js`, `src/draft-stub-check.js`, `src/draft-truncation-guard.js`
- Review vote: `src/review-vote-decision.js`, `src/review-vote-discount.js`

## Queue, draft, and review-vote scope

### Queue

| File | Line | Function | Key expression | Operation | Notes |
|---|---|---|---|---|---|
| `src/developer-case-queue.js` | 35 | `taskKey(c)` | `${c.taskId}\|${c.causeClass}\|${c.attempt}` | write (builds key) | Queue item key. Set at `:54` as `key: taskKey(caseInput)`, with item id `dc-${seq}`. |
| `src/developer-case-queue.js` | 39 | `sharedKey(c)` | `${c.causeClass}\|${c.module}` | write (builds key) | Shared-fault key, a different shape from `taskKey`. |
| `src/developer-case-queue.js` | 54 | `makeRecord(caseInput)` | `taskKey(caseInput)` | write | Stores the queue item's `key`. |
| `src/developer-case-queue.js` | 60 | `enqueue(caseInput)` | `sharedKey(caseInput)` | lookup | `sharedFaults.get(key)` against the open shared-fault map. |
| `src/developer-case-queue.js` | 63 | `enqueue(caseInput)` | `taskKey(caseInput)` (`linkedKey`) and `sharedKey` (`key`) | write | Appends to `links` when a general case is linked into an open shared fault. |
| `src/queue-cache.js` | 142 | parse-failure tracking (opener pass) | `${dir}::${name}::${read.mtimeMs \|\| st.mtimeMs}` | write | Stores `state.parseFailures[key]`. Derives from file path and mtime. |
| `src/queue-cache.js` | 145 | parse-failure tracking (opener pass) | same as `:142` | delete | Clears the record when the file parses. |
| `src/queue-cache.js` | 154-161 | parse-failure cleanup | key split on `::` into `[dir, fileName, fileMtime]` | lookup and delete | Deletes records for files no longer present (`:158`) or whose mtime changed (`:161`). Derives from file path and mtime. |
| `src/queue-events.js` | 101-102 | stall recording (function containing `:101`) | `${project}\|${taskId}\|${stage}` | lookup | `activeStalls.has(key)`, then `activeStalls.add(key)` at `:122`. |
| `src/queue-events.js` | 122 | stall recording (function containing `:101`) | same as `:101` | write | `activeStalls.add(key)`. |
| `src/queue-events.js` | 130-131 | `clearStall({ taskId, project, stage })` | same as `:101` | delete | `activeStalls.delete(key)`. |
| `src/queue-owner.js` | 94 | task file write (function containing `:94`) | `path.join(dir, \`${taskId}.json\`)` | write | File path keyed by task id. Derives from task id. |
| `src/queue-owner.js` | 138, 187 | task move lock (function containing `:138`) | `taskMoveLockKey(taskId)` | lookup (lock acquire) | Lock key from `./single-flight-lock`. Derives from task id. |
| `src/queue-owner.js` | 213 | task move (function containing `:213`) | `path.join(dstDir, \`${taskId}.json\`)` | write | Destination path keyed by task id. |
| `src/queue-owner.js` | 164-165 | clash handling (function containing `:164`) | `path.join(clashDir, \`${taskId}.clash\`)` | write | Clash file keyed by task id. |
| `src/queue-presence.js` | 58, 65, 72-84, 96-98 | presence checks (task-id existence lookups) | `path.join(<dir>, \`${id}.json\`)` | lookup | Looks up a task by id across states, drafting lanes, and archive folders. Read-only. |
| `src/queue-reconcile.js` | 27, 57, 121, 135 | reconcile probes (function containing `:27`) | `path.join(<dir>, \`${id}.json\`)` and `${id}.reason.json` | lookup and write | Lookup by task id. `:57` writes `${id}.reason.json` in the stale folder. |
| `src/queue-adhoc-task.js` | 137 | `queueAdhocTask` (replaces check) | `path.join(dir, \`${id}.json\`)` | lookup | Confirms a replaces target exists. |
| `src/queue-adhoc-task.js` | 172 | `queueAdhocTask` | `adhoc-${capSlug(slugify(title))}-${Date.now()}` | write (generates id) | Task id; the file is written at `:221` as `${id}.json`. Id derives from title and time. |

### Draft

| File | Line | Function | Key expression | Operation | Notes |
|---|---|---|---|---|---|
| `src/draft-attempt-record.js` | 76-78 | grounding hit de-duplication (function containing `:76`) | `${m[1]}:${m[2]}` (file and line from grep output) | lookup and write | `seenHits.has(key)`, then `seenHits.add(key)`. Derives from a file path. |
| `src/agentic-draft-common.js` | 1352 | `resolveAgenticDraft(task, args)` | `(task.id \|\| task.target)` | lookup | `inFlight.has(key)` guard. Derives from the task id or target. |
| `src/agentic-draft-common.js` | 1356 | `resolveAgenticDraft(task, args)` | same as `:1352` | write | `inFlight.add(key)`. |
| `src/agentic-draft-common.js` | 1360 | `resolveAgenticDraft(task, args)` | same as `:1352` | delete | `inFlight.delete(key)` in `finally`. |

No keyed sites were found in the other `src/draft-*.js` files.

### Review vote

| File | Line | Function | Key expression | Operation | Notes |
|---|---|---|---|---|---|
| `src/review-vote-decision.js` | - | `runVoteAndDecide(ctx)` | none | - | No keyed write or lookup. Votes are arrays on `voteResult`. |
| `src/review-vote-discount.js` | - | - | none | - | No keyed write or lookup found by `grep -i key`. |

## Outside queue, draft and vote scope

These sites key something other than a queue item, draft, or review vote. They are listed so that the scope question stays visible.

| File | Line | Function | Key expression | Operation | Notes |
|---|---|---|---|---|---|
| `src/capability-debrief-bundle.js` | 51 | signature cluster build | `${e.source}\|${e.model}\|${signature}` | write (builds key) | Same shape as `clusterKey`; derives from a model name. |
| `src/capability-debrief-bundle.js` | 39 | `clusterKey(c)` | `${c.source}\|${c.model}\|${c.signature}` | write (builds key) | Derives from a model name. |
| `src/capability-debrief-bundle.js` | 77 | cluster filter | `clusterKey(c)` | lookup | `state[clusterKey(c)]`. |
| `src/capability-debrief-bundle.js` | 89 | cluster record | `clusterKey(cluster)` | write | `state[clusterKey(cluster)] = {...}`. |
| `src/capability-debrief-bundle.js` | 95 | `markDebriefedByKey(instancesDir, key, extra)` | the `key` argument | write | Keyed by the same string as `clusterKey`. |
| `src/capability-debrief-bundle.js` | 104 | cluster clear | `clusterKey(cluster)` | delete | `delete state[clusterKey(cluster)]`. |
| `src/capability-debrief-bundle.js` | 185 | cluster `signature` field | `clusterKey(cluster)` | write | `signature: clusterKey(cluster)`. |
| `src/apply-group-a-report-appenders.js` | 350 | `mark(extra)` | `key` argument | write | Calls `markDebriefedByKey(...)` with that key. |
| `src/fact-checker.js` | 214 | `vote(p, kind)` | `normalizeSplitPath(p)` | write (builds key) | Key for the tally map. Derives from a file path. |
| `src/fact-checker.js` | 215 | `vote(p, kind)` | `normalizeSplitPath(p)` | lookup | `votes.get(key)`. Derives from a file path. This is a fact-check tally, not a review vote. |
| `src/fact-checker.js` | 217 | `vote(p, kind)` | `normalizeSplitPath(p)` | write | `votes.set(key, v)`. |
| `src/adhoc-staleness-flag.js` | 331, 382, 387 | `sameHubKey(a, b)` | hub key | lookup | Pairing key for staleness flags. |
| `src/adhoc-staleness-flag.js` | 499 | `tickCacheKey(repoRoot, b)` | `tickCacheKey(...)` | write | Cache key. Derives from a repo root. |
| `src/chat-card.js` | 50 | lock key | `ollamaLockKey(laneUrl(...))` | lookup | Derives from a host URL. |

## Summary of key forms

- Task id: `taskKey` (`developer-case-queue.js:35`), `queue-owner.js` file and lock keys, `queue-presence.js`, `queue-reconcile.js`, `agentic-draft-common.js:1352`.
- Path and mtime: `queue-cache.js:142` and `:154-161`.
- Project, task id, and stage: `queue-events.js:101`.
- Derived from path or model name: `clusterKey` (model name), `normalizeSplitPath` in `fact-checker.js`, `queue-cache.js` (path and mtime), `draft-attempt-record.js:76` (file path and line).
