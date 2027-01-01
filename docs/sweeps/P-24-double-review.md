# P-24 sweep: double review (HUB0001-12)

Step 5 of 5 of the double-review chain. This step only adds this document. It changes no code. Steps 1-4 built the atomic claim and the duplicate detection. Nothing below is "fixed in this change" unless it names the earlier step that fixed it.

Verdicts used in the tables:

- **goes through the claim**: the site runs only while this process holds the per-record review claim (`scripts/review-runner.sh` `claim_review_item`), or it is the claim itself.
- **goes through queue-owner.js**: the site moves the record with `src/queue-owner.js` `move()` / `placeNoClobber()`, which never overwrites.
- **fixed in this change (step N)**: an earlier step of this chain fixed it.
- **not a queue-record move**: the rename writes a state, cache, log or bundle file, or rewrites one file in place (tmp -> same path). It cannot leave a record in two folders.
- **test only**: a test fixture, not production code.
- **Open**: a direct queue-folder move that bypasses both the claim and queue-owner.js. It is listed under Open items with a follow-up title.

## Incident

- 2026-12-14: the history of work-queue record HUB0001-12 shows `review-started` at 07:17 and again at 07:18 (local time).
- 07:20: approved and applied (`queue/done`). 07:21: blocked (`queue/blocked`).
- Both files were present afterwards.
- An earlier incident on 2026-12-01 had the same shape and caused 31,685 re-reviews.

## Cause

Cause: the review claim was not atomic, and nothing checked for a record in two folders.

- The old claim was `mkdir <name>.d` followed by `printf ... > owner`. Between the two steps an empty `<name>.d` existed with no owner file. A second runner that read the claim in that window saw no owner, treated it as stale, took it over, and reviewed the same record. Each runner then moved its own result (approved -> done, blocked -> blocked).
- No code looked for one record id in two queue folders, so the two copies stayed in place.
- Fix for the claim (earlier step): the claim is built in a staging dir with its owner file, then renamed into place: `scripts/review-runner.sh:89` `install_review_claim`, staging `mkdir` at `scripts/review-runner.sh:92`, owner write at `scripts/review-runner.sh:93`, `mv -T` into place at `scripts/review-runner.sh:94`. A rename onto an existing claim fails, so exactly one runner wins, and a claim is never seen without its owner.
- Fix for detection (earlier step): `src/queue-reconcile.js` `reconcileDuplicates` (`src/queue-reconcile.js:45`), run at each runner start through `scripts/reconcile-all.js` (`scripts/review-runner.sh:73`). See Duplicate detection.

## reviewTask callers

| Site | What it does | Verdict | Evidence |
|---|---|---|---|
| `src/review-task.js:662` | Definition of `reviewTask`. | (definition) | - |
| `src/review-task.js:749` | CLI main: the only production caller. Run by `scripts/review-runner.sh:438` (`node review-task.js "$file"`). | **goes through the claim** | `scripts/review-runner.sh:380` `claim_review_item "$name" \|\| continue`, then a re-check that the file is still there at `scripts/review-runner.sh:381`. The claim is held until the next item starts (`scripts/review-runner.sh:371`) or the runner exits (`scripts/review-runner.sh:117`), so it outlives the approve/block move. |
| `src/review-task.js:335` | Comment naming `reviewTask()`. | not a caller | - |
| `python/dashboard/static/js/concepts-and-adhoc-tab.js:187` | Display string naming `reviewTask()`. | not a caller | - |
| `src/rereview-task.js:46` | `rereviewTask`: a different function, which sends a blocked/done record back to `queue/review/` (tmp write + `renameSync` at `src/rereview-task.js:90`, then `unlinkSync(src)` at `src/rereview-task.js:91`). Its CLI is `src/rereview-task.js:117`. | **Open** | Does not require `src/queue-owner.js` (its requires are `src/rereview-task.js:22-25`). `renameSync` overwrites an existing `review/` copy, and the copy is written before the source is removed, so a crash or a second runner between the two steps leaves two copies. Open item O-4. |
| `src/review-task.test.js`, `src/review-advisory-checks.test.js`, `src/review-repro.test.js`, `src/review-task.principles.test.js`, `src/review-mock-seam-wiring.test.js`, `src/review-vote-decision.test.js`, `src/review-prevote-checks.test.js`, `src/apply-group-a-brain-dump.test.js`, `src/review-grounding.test.js`, `src/review-deterministic-gates.test.js`, `src/review-task-empty-draft.test.js`, `src/review-early-gates.test.js`, `src/rereview-task.test.js`, `src/review-content-overlap.test.js` | Call `reviewTask()` with injected fixtures. | **test only** | `grep -rln "reviewTask(" --include=*.test.js .` (14 files). |

## scripts/review-runner.sh mv commands

`grep -n "mv " scripts/review-runner.sh` gives 4 hits. Lines 448 and 465 are comments ("migrated from review-move.js (direct mv ...)"). The two real `mv` commands are both inside the claim:

| Site | What it does | Verdict | Evidence |
|---|---|---|---|
| `scripts/review-runner.sh:94` | `mv -T "$stage" "$d"`: installs the staged claim dir (owner file already inside). Fails if the claim exists. | **fixed in this change (earlier step of this chain)**; this is the claim | `scripts/review-runner.sh:89-97`; tests `scripts/review-runner-claim.test.js:50`, `:65`. |
| `scripts/review-runner.sh:112` | `mv -T "$d" "$tomb"`: moves a stale claim aside before re-installing. Only one runner gets the `.takeover` marker (`scripts/review-runner.sh:109`) and the owner is re-read (`scripts/review-runner.sh:110`). | **goes through the claim** | `scripts/review-runner.sh:109-115`; test `scripts/review-runner-claim.test.js:73`. |
| `scripts/review-runner.sh:449` | Approved: record moved by `queue-owner.move()` (replaced the old direct `mv`). | **goes through queue-owner.js** | comment `scripts/review-runner.sh:448`; `src/queue-owner.js:203` `move`, which calls `placeNoClobber` at `src/queue-owner.js:215`. |
| `scripts/review-runner.sh:466` | Blocked: record moved by `queue-owner.move()`. | **goes through queue-owner.js** | comment `scripts/review-runner.sh:465`; `src/queue-owner.js:203`. |

## Draft claim path

| Site | What it does | Verdict | Evidence |
|---|---|---|---|
| `scripts/local-worker.sh:1611` | `mv -n "$wpath" "$new_wpath"` from `queue/pending/` into `queue/drafting/<instance>/`. Only one lane's `mv` can find the source. The exit code and the presence of the destination are checked, and a loser skips the item (`continue` at `scripts/local-worker.sh:1613`). | **goes through the claim** (atomic rename on the source, checked) | comment `scripts/local-worker.sh:1594-1610`. |
| `scripts/local-worker.sh:255`, `:263`, `:267`, `:284`, `:305`, `:308`, `:313`, `:347`, `:373`, `:489`, `:632`, `:636`, `:662`, `:748`, `:752`, `:767`, `:801` | `mv -n` of the lane's own `drafting/<instance>/` copy to its next folder (`review/` at `:313`, `blocked/`, `pending/`, `node-outbox/`, ...). Runs only after the lane won the draft claim above, and `-n` never overwrites a copy already in the destination. | **goes through the claim** | the draft claim at `scripts/local-worker.sh:1611`. |

## Apply claim path

| Site | What it does | Verdict | Evidence |
|---|---|---|---|
| `scripts/apply-claim.js:26` | `placeNoClobber(src, dst)` into `queue/done/`: a hard link that fails with EEXIST when done already holds that id (exit 3 = already claimed). | **goes through queue-owner.js** | require at `scripts/apply-claim.js:12`; definition `src/queue-owner.js:109`. |
| `scripts/apply-task.sh:138` | `claim_done_task`: runs `scripts/apply-claim.js`. Returns 0 only for the winner; a loser logs "already claimed" (`scripts/apply-task.sh:143`) and moves nothing. | **goes through queue-owner.js** | `scripts/apply-task.sh:140`. |
| `scripts/apply-task.sh:375` | Batch apply: claims done before the move. | **goes through queue-owner.js** | `scripts/apply-task.sh:138`. |
| `scripts/apply-task.sh:426` | Single apply: claims done before the move. | **goes through queue-owner.js** | `scripts/apply-task.sh:138`. |

## review-claims users

| Site | What it does | Verdict | Evidence |
|---|---|---|---|
| `scripts/review-runner.sh:81` | `CLAIM_DIR=${INSTANCES_DIR}/review-claims`: the claim owner. | **goes through the claim** (is the claim) | `scripts/review-runner.sh:89-117`. |
| `src/record-claim.js:66` | JS version of the same claim layout (`claimRecord`, renames at `src/record-claim.js:121`, `:174`, `:210`). No production caller. | **Open** (no users) | only `test/record-claim.test.js` requires it; `scripts/review-runner.sh:88` cites it as the layout reference. Open item O-1. |
| `src/review-unclaimed.js:48` | Read-only: lists `queue/review/` items without a live claim. Writes nothing. | **goes through the claim** (reads the claim rule) | comment `src/review-unclaimed.js:6`. |
| `src/pool-projects.js:674` | `--note-stalled-reviews` CLI: passes the claims dir to `noteStalledReviews`, which only writes history notes and a note marker. | **goes through the claim** (read-only on claims) | `scripts/review-runner.sh` `note_stalled_reviews`. |
| `test/record-claim.test.js:71`, `src/pool-projects.test.js:430`, `src/pool-projects.test.js:901`, `src/review-unclaimed.test.js:19`, `src/review-reachability.test.js:81`, `src/critical-review-pick.test.js:62`, `scripts/review-runner-claim.test.js:29`, `scripts/local-worker-review.test.js:55`, `scripts/local-worker-cloud-review.test.js:50` | Build claim dirs in fixtures. | **test only** | - |

## review-unclaimed users

| Site | What it does | Verdict | Evidence |
|---|---|---|---|
| `src/critical-review-pick.js:18` | Picks the oldest unclaimed critical draft. Read-only. The runner still claims it before reviewing. | **goes through the claim** | `scripts/review-runner.sh:380` (in the borrowed `--once` child). |
| `src/pool-projects.js:262` | Premium/borrow lookup skips drafts with a live claim. Read-only. | **goes through the claim** | `scripts/review-runner.sh:380`. |
| `scripts/agent-manager-common.sh:196` | Asks whether any review is unclaimed (exit code only), to decide whether to run a tick. | **goes through the claim** | `scripts/review-runner.sh:380`. |
| `scripts/agent-manager-common.sh:256` | Same check, second gate. | **goes through the claim** | `scripts/review-runner.sh:380`. |
| `src/scratch-rules.js:106` | Lists `review-unclaimed-` as a scratch-dir name prefix. Not a claim user. | not a claim user | - |
| `src/review-unclaimed.test.js`, `src/critical-review-pick.test.js`, `src/pool-projects.test.js:437`, `scripts/local-worker-cloud-review.test.js:141`, `scripts/lane-take-review-script.test.js` | Fixtures. | **test only** | - |

## renameSync in src (every hit of `grep -rn "renameSync(" src`, 126 lines)

| Site | What it does | Verdict |
|---|---|---|
| `src/sandbox.js:122` | tmp -> file write | not a queue-record move |
| `src/hub-serial.js:50` | tmp -> serial counter file | not a queue-record move |
| `src/hub-serial.js:126` | tmp -> same record path (in-place rewrite, mtime-checked) | not a queue-record move |
| `src/record-claim.js:121` | stage -> claim dir | goes through the claim (unused module, O-1) |
| `src/record-claim.js:174` | claim -> tomb on takeover | goes through the claim (unused module, O-1) |
| `src/record-claim.js:210` | claim -> tomb on takeover | goes through the claim (unused module, O-1) |
| `src/branch-defect-readmit-sweep.js:75` | tmp -> state file | not a queue-record move |
| `src/implement-checkpoint.js:42` | tmp -> checkpoint file | not a queue-record move |
| `src/implement-checkpoint.js:71` | checkpoint -> instances archive (no-clobber name) | not a queue-record move |
| `src/stalled-task-question.test.js:598` | fixture | test only |
| `src/node-code-sync-run.js:81` | bundle .part -> bundle | not a queue-record move |
| `src/worktree-retire.js:156` | worktree dir -> retired dir | not a queue-record move |
| `src/done-record-index.test.js:58` | fixture | test only |
| `src/wait-for-change.test.js:98` | fixture | test only |
| `src/wait-for-change.test.js:233` | fixture | test only |
| `src/wait-for-change.test.js:254` | fixture | test only |
| `src/promote-adhoc.test.js:94` | fixture | test only |
| `src/concern.test.js:128` | fixture | test only |
| `src/concern.test.js:145` | fixture | test only |
| `src/review-test-coverage-counter.js:10` | comment | not a queue-record move |
| `src/review-test-coverage-counter.js:67` | tmp -> counts file | not a queue-record move |
| `src/pinned-lane.js:48` | tmp -> state file | not a queue-record move |
| `src/wok-recover.js:59` | tmp -> state file | not a queue-record move |
| `src/lib/failures-resolved.js:32` | tmp -> marks file | not a queue-record move |
| `src/lib/git-empty-files.js:73` | empty .git file -> quarantine dir | not a queue-record move |
| `src/lib/failures-cli.js:67` | tmp -> cache | not a queue-record move |
| `src/lib/failures-cli.js:97` | tmp -> cache | not a queue-record move |
| `src/lib/claim-audit.js:75` | tmp -> seen file | not a queue-record move |
| `src/lib/shared-branch.js:64` | tmp -> archive cache | not a queue-record move |
| `src/lib/draft-lifecycle.js:37` | tmp -> same task path (in-place rewrite) | not a queue-record move |
| `src/question-trust.js:52` | tmp -> state file | not a queue-record move |
| `src/critical-state.js:119` | tmp -> state file | not a queue-record move |
| `src/node-claim.js:213` | record renamed aside to stamp it, put back with a hard link that refuses to overwrite | not a queue-record move (same folder, no-clobber return) |
| `src/pool-claim-index.js:57` | corrupt index -> .corrupt aside | not a queue-record move |
| `src/pool-claim-index.js:72` | tmp -> index | not a queue-record move |
| `src/stuck-task-notifier.test.js:107` | fixture | test only |
| `src/worker-model-override.js:76` | tmp -> override file | not a queue-record move |
| `src/gpu-arbiter.js:137` | tmp -> lock state | not a queue-record move |
| `src/brain-dump-reconcile-sweep.js:257` | blocked record -> `approved/` (overwrites) | **Open** (O-5) |
| `src/node-package-send.js:84` | node-outbox record -> node-sent/ | **Open** (O-5) |
| `src/node-package-send.js:94` | node-outbox record -> refused dir | **Open** (O-5) |
| `src/node-package-send.js:157` | node-outbox record -> undeliverable dir | **Open** (O-5) |
| `src/node-package-send.js:188` | node-outbox record -> node-archive/ | **Open** (O-5) |
| `src/node-stale-copies.js:164` | node record copy -> stale dir | **Open** (O-5) |
| `src/node-stale-copies.js:209` | stale copy -> stamped aside name (never deleted) | **Open** (O-5) |
| `src/stall-announcer.test.js:103` | fixture | test only |
| `src/stall-announcer.test.js:136` | fixture | test only |
| `src/stall-announcer.test.js:205` | fixture | test only |
| `src/trajectory.js:157` | tmp -> trajectory file | not a queue-record move |
| `src/reclaim-orphaned-drafts.js:83` | orphaned drafting record -> pending/blocked (check-then-rename) | **Open** (O-5) |
| `src/reclaim-orphaned-drafts.js:174` | borrowed-tick orphan -> dest (check-then-rename) | **Open** (O-5) |
| `src/one-shot-lane.test.js:40` | fixture | test only |
| `src/node-repo-ensure.js:95` | clone dir -> repo path | not a queue-record move |
| `src/size-refactor-on-merge.js:51` | tmp -> state file | not a queue-record move |
| `src/manager-report.js:56` | tmp -> report | not a queue-record move |
| `src/wiki-index/machine-describe.js:27` | tmp -> store | not a queue-record move |
| `src/wiki-index/state.js:97` | tmp -> state | not a queue-record move |
| `src/node-code-publish.js:94` | bundle .part -> bundle | not a queue-record move |
| `src/done-archive.test.js:95` | fixture | test only |
| `src/apply-recovery.js:70` | failed apply record -> failed dir | **Open** (O-5) |
| `src/atomic-write.js:32` | shared tmp -> file helper | not a queue-record move |
| `src/notify.js:98` | log rotate | not a queue-record move |
| `src/queue-cache.js:179` | tmp -> cache | not a queue-record move |
| `src/queue-cache.js:240` | tmp -> snapshot | not a queue-record move |
| `src/premium-share.js:48` | tmp -> state file | not a queue-record move |
| `src/node-claim.test.js:578` | fixture | test only |
| `src/model-check.js:144` | tmp -> state file | not a queue-record move |
| `src/grill/facts-stage.js:195` | tmp -> facts file | not a queue-record move |
| `src/node-code-rollback.test.js:26` | fake fs | test only |
| `src/site-traffic-monitor.js:228` | tmp -> state file | not a queue-record move |
| `src/usage-rollup.test.js:129` | fixture | test only |
| `src/node-code-drain.js:60` | tmp -> drain record | not a queue-record move |
| `src/scheduler.test.js:292` | fixture | test only |
| `src/friction-report.js:30` | tmp -> report | not a queue-record move |
| `src/done-record-index.js:123` | tmp -> index | not a queue-record move |
| `src/expiry-sweep.js:101` | pending/approved record -> staging (ENOENT = a worker claimed it) | **Open** (O-5) |
| `src/expiry-sweep.js:104` | staging -> back to source | **Open** (O-5) |
| `src/expiry-sweep.js:108` | staging -> back to source when dest exists | **Open** (O-5) |
| `src/expiry-sweep.js:116` | staging -> archive | **Open** (O-5) |
| `src/expiry-sweep.js:126` | staging -> approved/ | **Open** (O-5) |
| `src/expiry-sweep.js:132` | staging -> source on error | **Open** (O-5) |
| `src/review-move.js:24` | legacy review move; no production caller since FF-4/4a (`scripts/review-runner.sh:448`, `:465`, `:604` now use queue-owner.move) | goes through queue-owner.js (callers migrated); module left for O-6 |
| `src/review-move.js:30` | legacy clash quarantine; same as above | goes through queue-owner.js (callers migrated); module left for O-6 |
| `src/review-grounding.js:44` | tmp -> domains file | not a queue-record move |
| `src/node-lease-handback.js:113` | record -> held/lease-handback | **Open** (O-5) |
| `src/draft-rate-limit.test.js:150` | fixture | test only |
| `src/live-checkout-drain.js:62` | tmp -> pending-drain record | not a queue-record move |
| `src/hub-add-piece.test.js:189` | fixture | test only |
| `src/rereview-task.js:90` | write review/ copy, then unlink source | **Open** (O-4) |
| `src/node-code-sync.js:71` | tmp -> state file | not a queue-record move |
| `src/hygiene-inventory.js:97` | tmp -> inventory | not a queue-record move |
| `src/hub-add-piece.js:50` | tmp -> same path | not a queue-record move |
| `src/manual-close.js:61` | tmp -> same path | not a queue-record move |
| `src/repo-upkeep.js:106` | tmp -> state file | not a queue-record move |
| `src/done-archive.js:122` | done record -> archive month dir | **Open** (O-5) |
| `src/node-stamp-task.js:49` | tmp -> same task path | not a queue-record move |
| `src/next-claimable-task.test.js:1191` | fixture | test only |
| `src/live-checkout-drain.test.js:24` | fake fs | test only |
| `src/branch-conflict-readmit-sweep.js:78` | tmp -> state file | not a queue-record move |
| `src/schedule-ledger.js:56` | corrupt ledger -> aside | not a queue-record move |
| `src/working-notes-store.js:35` | tmp -> notes | not a queue-record move |
| `src/queue-owner.test.js:135` | fixture | test only |
| `src/queue-owner.test.js:276` | fixture | test only |
| `src/branch-check-store.js:44` | tmp -> store | not a queue-record move |
| `src/queue-events.js:48` | tmp -> state file | not a queue-record move |
| `src/queue-events.js:90` | journal rotate | not a queue-record move |
| `src/review-task.js:119` | tmp -> same task path (review result written in place) | goes through the claim (`scripts/review-runner.sh:380`) |
| `src/claim-repeat-guard.js:46` | tmp -> state file | not a queue-record move |
| `src/worktree-retire.test.js:146` | fixture | test only |
| `src/task-state-hook.js:50` | tmp -> rows file | not a queue-record move |
| `src/node-intake-server.js:270` | adhoc record -> pending/ (check-then-rename) | **Open** (O-5) |
| `src/question.test.js:410` | fixture | test only |
| `src/question.test.js:620` | fixture | test only |
| `src/node-code-restart.test.js:30` | fake fs | test only |
| `src/node-code-rollback.js:67` | tmp -> state file | not a queue-record move |
| `src/node-code-rollback.js:194` | tmp -> state file | not a queue-record move |
| `src/pool-projects.js:135` | tmp -> state file | not a queue-record move |
| `src/pool-projects.js:426` | stalled-note marker dir replaced | not a queue-record move |
| `src/queue-owner.js:104` | owner's own tmp -> record write | goes through queue-owner.js |
| `src/queue-owner.js:120` | owner's `placeNoClobber` fallback on a filesystem without hard links | goes through queue-owner.js (see O-7) |
| `src/local-tool-client-depends-on.test.js:121` | fixture | test only |
| `src/one-shot-lane.js:132` | drafting/<lane> record -> pending/ (overwrites) | **Open** (O-5) |
| `src/node-code-restart.js:98` | tmp -> state file | not a queue-record move |
| `src/work-log.js:133` | tmp -> log | not a queue-record move |
| `src/dispatch-claim.js:254` | tmp -> stall record | not a queue-record move |
| `src/sweep-gate.js:75` | tmp -> state file | not a queue-record move |

## Duplicate detection

- `src/queue-reconcile.js:45` `reconcileDuplicates` finds a record id in two or more folders. It marks the older copies stale by writing `queue/stale/<id>.reason.json` and a `stale-marked` history entry.
- `scripts/reconcile-all.js` sweeps every state folder (`sweepDuplicates`, `src/queue-reconcile.js:160`) and calls it for each duplicated id.
- It runs once at each real review-runner start (`scripts/review-runner.sh:73`), never per borrowed `--once` tick. That is an event trigger, not a poll. A failure is logged and the runner still starts.
- It never moves or deletes a record (header `src/queue-reconcile.js:4`; `scripts/reconcile-all.js` header).
- Gap against WANTED ("the stale copy set aside"): today the stale copy is only marked, not moved aside. Open item O-3.
- Gap: detection runs only at runner start, so a duplicate made mid-run is not seen until the next start. With the atomic claim, two reviewers can no longer make one. Other Open moves (O-4, O-5) still can.

## Open items

- **O-1**: `src/record-claim.js` has no production users. Proposed follow-up: "Wire src/record-claim.js into the review claim or archive it (do not delete)".
- **O-2**: The shell takes over any claim at least 3 h old even when its owner process is alive: the liveness check is skipped when `age >= 10800` (`scripts/review-runner.sh:104`, `scripts/review-runner.sh:109`), and `scripts/review-runner-claim.test.js:83` pins that behaviour. No one is recorded asking for the 3 h limit (P-9). A review longer than 3 h can therefore still be reviewed twice. Proposed follow-up: "Check the owner pid before taking over a review claim older than 3 h".
- **O-3**: Reconcile marks the stale copy but does not set it aside. Proposed follow-up: "Move the stale duplicate copy to queue/stale/ (never delete) in reconcileDuplicates".
- **O-4**: `src/rereview-task.js:90` writes the `review/` copy without queue-owner.js and overwrites any copy already there. Proposed follow-up: "Route rereview-task.js through queue-owner.move".
- **O-5**: Direct queue-folder moves outside the review path that bypass queue-owner.js: `src/brain-dump-reconcile-sweep.js:257`, `src/node-package-send.js:84`, `:94`, `:157`, `:188`, `src/node-stale-copies.js:164`, `:209`, `src/reclaim-orphaned-drafts.js:83`, `:174`, `src/apply-recovery.js:70`, `src/expiry-sweep.js:101-132`, `src/node-lease-handback.js:113`, `src/done-archive.js:122`, `src/node-intake-server.js:270`, `src/one-shot-lane.js:132`. Proposed follow-up: "Route the remaining direct queue-folder renames in src through queue-owner.move".
- **O-6**: `src/review-move.js` has no production caller since FF-4/4a. Proposed follow-up: "Archive src/review-move.js (callers moved to queue-owner.move)".
- **O-7**: `src/queue-owner.js:120`, the fallback for a filesystem without hard links, is check-then-rename and not atomic against a concurrent creator (its own comment says so). Recorded only; no follow-up needed while the queue lives on a filesystem with hard links.

## Test result

- Date: 2026-12-27.
- Repo test command (`package.json` line 17): `npm test` = `node scripts/with-test-tmp.js node --test src/*.test.js src/**/*.test.js scripts/*.test.js test/*.test.js test/search/*.test.js test/search/adapters/*.test.js test/scoring/*.test.js *.test.js`.
- Result: **not run in this sandbox.** The sandbox refused it with this message, verbatim: "The whole test suite is not run from run_bash (it holds the shared lock and load for 25-50 minutes). No changed file has a covering test yet: name the test file explicitly, e.g. `node --test src/<name>.test.js` or `python3 -m unittest <dir>/test_<name>.py`. When the acceptance criterion says all tests pass or the full suite is green, name the covering test files you ran and write that the full run belongs to the merge checker." The full run belongs to the merge checker. No pass is claimed for it here.
- Covering test files run instead:
  - `node --test scripts/review-runner-claim.test.js test/record-claim.test.js`: 32 tests, 32 pass, 0 fail, 0 skipped.
  - `node --test src/review-unclaimed.test.js src/queue-owner.test.js scripts/reconcile-all.test.js test/queue-reconcile-retire.test.js`: 43 tests, 43 pass, 0 fail, 0 skipped.
- Two-reviews-of-one-record acceptance test: `scripts/review-runner-claim.test.js:50` "two daemons racing for the same item: exactly one wins" (with `scripts/review-runner-claim.test.js:65`, eight daemons on one item, and `test/record-claim.test.js` "(12b) 10 concurrent processes: exactly one claims"): **pass**.
