# agent-manager: scripts/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## agent

- `scripts/agent-manager-common-holder.test.js` -- This JavaScript test file checks that a single-flight lock's holder record is written on acquire, reported on timeout, marked stale when its endpoint is refused, and that a failed holder write does not fail an acquired lock.
- `scripts/agent-manager-common-skip.test.js` -- Tests that verify the skip argument to the bash single-flight lock bypasses the Discuss-priority backoff, while non-skip calls still block.
- `scripts/agent-manager-common.sh` -- This bash file defines shared helper functions for agent managers, including task-database mirroring, per-model-call stats logging, reading per-instance model overrides from dashboard settings, and checking whether an Ollama endpoint is reachable.

## apply

- `scripts/apply-claim.js` -- A Node.js script that claims an approved task record by hard-linking its source file into a queue/done destination with no-clobber semantics, exiting with codes for success, already-claimed, source-gone, bad arguments, or other errors.
- `scripts/apply-claim.test.js` -- Two Node.js tests spawn apply-claim.js on concurrent claims of the same record, checking one winner and one untouched loser, and a claim of a non-standard file name.
- `scripts/apply-loop.sh` -- Runs the recurring loop that re-applies approved tasks across the active project and borrowed or premium-reach pool projects, waking on queue changes.
- `scripts/apply-task-blocked-reason.test.js` -- Test file for the 'ensure_blocked_reason' function in 'scripts/apply-task.sh', checking it handles 1–3 arguments under 'set -u' and fills in a blocked reason on task records.
- `scripts/apply-task-id.test.js` -- Node.js tests verifying that the apply-task.sh script's resolve_task_id and report_id_mismatch functions correctly file task records under their own IDs rather than their file basenames.
- `scripts/apply-task-order.test.js` -- This file contains three Node.js tests, written with node:test, for an 'orderCriticalFirst' function that reorders filenames so items marked critical come first while keeping each group in filename order.
- `scripts/apply-task-push-pending.test.js` -- Test that checks apply-task.sh keeps a record in approved/ when its push is refused, then pushes the kept agent branch on the next run.
- `scripts/apply-task-quarantine.test.js` -- Tests that verify the quarantine_dirty_clone function in scripts/apply-task.sh stashes tracked changes while leaving untracked files, including app data, in place.
- `scripts/apply-task-requeue.test.js` -- It's a Node test that runs apply-task.sh against a throwaway repo and queue to confirm a split request is requeued to adhoc/ behind its earlier step.
- `scripts/apply-task-stale-apply-root.test.js` -- A Node.js test file that uses node:test to check that a stale AGENT_MANAGER_APPLY_REPO_ROOT makes apply-task.sh exit 64 with a stderr message, leaves queue/approved untouched, and covers APPLY_REPO selection and env-var restore behavior.
- `scripts/apply-task.sh` -- A bash script that runs src/apply-task.js once against each task in queue/approved/, files results into queue/done/ or queue/blocked/, and quarantines uncommitted tracked changes in the apply clone by stashing them.

## backfill

- `scripts/backfill-arch-discovery-content-hashes.js` -- One-time script that backfills 'lastReviewedContentHash' into community-coverage.json for already-reviewed architecture-discovery communities, so the content-hash staleness fix doesn't re-queue the whole backlog.
- `scripts/backfill-friction-kind.js` -- One-time script that marks previously filed friction tasks with kind 'friction' in the Feature Forge work queue, with a dry run by default and an apply mode that uses a reviewed list.
- `scripts/backfill-friction-kind.test.js` -- Tests for backfill-friction-kind.js, checking that it finds friction tasks lacking a kind, applies the kind safely, and skips non-friction or unreadable records.
- `scripts/backfill-requeue-attribution.js` -- Re-classifies the existing blocked and needs-clarification task backlog with the requeue-attribution classifier so burn-rate windows start with historical data.

## carry

- `scripts/carry-task.js` -- A hand-carry CLI helper that prepares, checks, reviews, and places pipeline task records, guarding against stale grounding text and unapproved placement.
- `scripts/carry-task.test.js` -- Tests for the carry-task.js CLI and library, covering prepare, check, review, and place behavior on temporary record files.

## check

- `scripts/check-brain-dump-targets.js` -- Reads a brain-dump entry from stdin and returns an "ok" or "suspect" verdict on its targets, failing open so a broken check never blocks queueing.
- `scripts/check-duplicate-task-ids.js` -- Scans every queue state directory for task ids, reporting any .json task id that appears in more than one state.
- `scripts/check-duplicate-task-ids.test.js` -- Tests that verify the duplicate-task-ID checker script reports IDs appearing in more than one queue state and exits with the correct codes.
- `scripts/check-instance-liveness.test.js` -- This file is a Node.js test suite with cases checking that check_instance_liveness refuses or allows a lane to start based on recorded owner process IDs in heartbeat files.
- `scripts/check-instances-dir.js` -- Read-only checker that compares the shared instances directory across GPU-touching worker, review, and chat-child processes and reports mismatches as JSON.
- `scripts/check-plugin-imports.js` -- Checks that plugin repos import only public agent-manager modules, failing on new violations against a frozen allowlist.
- `scripts/check-plugin-imports.test.js` -- Tests for the derivePublicModules function in check-plugin-imports.js, verifying it reads public module names from a doc's "## The contract" section and fails on missing headings or nonexistent modules.

## client

- `scripts/client-gate.js` -- The client-gate.js script is a pre-commit style gate that scans a unified diff for added terms, ID patterns, secrets, and hard-coded client-data paths, using a deny-list to block or advise.
- `scripts/client-gate.test.js` -- It's a Node.js test suite that checks the client-data leak-prevention gate, covering deny-list parsing, blocking and advisory findings, hard-coded path detection, and dry-run mode.
- `scripts/client-scan.js` -- A Node.js script that scans a git repository for deny-listed client terms, reporting findings or masking them, while skipping repos not authored by the owner.
- `scripts/client-scan.test.js` -- Tests for the client-scan script, checking deny-list scanning, masking, and owner-commit detection in temporary git repositories.

## dispatch

- `scripts/dispatch-claim.js` -- Node.js CLI wrapper that claims the next eligible dispatch entry for a worker lane by calling dispatchClaimNext, mapping its results and errors to exit codes 0, 1, 2 and 3.
- `scripts/dispatch-claim.test.js` -- Tests for scripts/dispatch-claim.js that run the CLI as a child process against temp queue files.
- `scripts/dispatch-cleanup.js` -- Removes all dispatch-queue entries for a given task ID by reading and atomically rewriting the queue through the store, invoked after a task leaves draft.
- `scripts/dispatch-cleanup.test.js` -- Test file that checks the dispatch-cleanup CLI removes a task's entry from a temporary queue file while preserving the others in order.
- `scripts/dispatch-enqueue.js` -- Command-line wrapper around the dispatch-enqueue module that lets the Python dashboard enqueue tasks or released dependents and prints a JSON result.

## ensure

- `scripts/ensure-task-domains.sh` -- Ensures a project pipeline's task-domains.json contains every standard task domain from the registry, adding missing ones without altering existing entries.
- `scripts/ensure-task-domains.test.js` -- Tests that the ensure-task-domains.sh script correctly fills a task-domains.json config with the standard domains from a template, backing up and preserving existing entries, and that related provisioning scripts call it.

## export

- `scripts/export-repo-bundle.sh` -- Exports one git branch as a verified single-file bundle, for copying a repo to a node without GitHub access.
- `scripts/export-repo-bundle.test.js` -- Tests that verify scripts/export-repo-bundle.sh exports git repos as verified bundles, covering success, reruns, refusals, and verification failure.

## extract

- `scripts/extract-core-ui.js` -- Extracts a named set of top-level JavaScript functions verbatim from dashboard index.html into a standalone core-ui.js module, using Node's V8 parser to locate them.
- `scripts/extract-core-ui.test.js` -- Regression tests for the extract-core-ui.js script, checking that it correctly parses tricky JavaScript (comments inside template literal expressions, apostrophes in template text, async/await, missing declarations, call sites) and that its --write mode moves functions into core-ui.js without disturbing the rest of the HTML.

## gpu

- `scripts/gpu-arbiter-cli-endpoint.test.js` -- Test file that checks the chat's GPU takeover only cancels draft work on the local 3090 GPU and never touches the P40 lane.
- `scripts/gpu-arbiter-cli.js` -- Thin CLI wrapper around the GPU arbiter module that lets non-Node callers check status, cancel lower-priority GPU work, or hold a GPU endpoint reservation.
- `scripts/gpu-arbiter-cli.test.js` -- Tests for the GPU arbiter CLI ('gpu-arbiter-cli.js'), covering the cancel-below, status, unknown-subcommand, and hold/lease behaviors against temporary pipeline directories.
- `scripts/gpu-broker-url.test.js` -- Tests that check the shell and JavaScript versions of the GPU broker URL resolution agree, and that the launch.sh yield block picks the same URL.

## hub

- `scripts/hub-branch-assumptions-report.js` -- Generates a markdown evidence table, listing every occurrence of four hub-branch patterns across the src, python, and scripts folders, for the FF-4 branch investigation.
- `scripts/hub-branch-assumptions-report.test.js` -- Tests for the hub branch assumptions report script, checking row formatting, file skipping rules, size limits, sorting, totals, and CLI behavior.
- `scripts/hub-branch-assumptions.js` -- Read-only scanner that finds hub-branch assumption terms in src, python, and scripts, then regenerates the evidence block in Docs/PARALLEL_HUB_BRANCHES.md.
- `scripts/hub-branch-assumptions.test.js` -- Tests that verify the hub-branch-assumptions script collects term occurrences from source files and writes them into a documentation block.

## idle

- `scripts/idle-cost-audit.py` -- A Python script that samples /proc for a set duration and reports, per minute, the node, python, and git process launches grouped by originating lane or daemon, plus disk IOPS, throughput, busy percent, and fork counts, using only the standard library.
- `scripts/idle-cost-audit.test.js` -- A Node test that checks scripts/idle-cost-audit.py by feeding it a fake /proc tree and verifying its counts of process launches by origin and its disk I/O metrics.

## import

- `scripts/import-cycles.js` -- Ratchet script that detects import cycles among the Kernel's source files and fails when new or grown cycles appear beyond an allowlist.
- `scripts/import-repo-bundle.sh` -- Imports a git repo bundle onto a node without GitHub access, creating a remote-less clone or fast-forwarding an existing one, with no network use.
- `scripts/import-repo-bundle.test.js` -- Tests for the import-repo-bundle.sh script, checking that git bundles import, update, and refuse dirty or diverged clones correctly.

## install

- `scripts/install-crash-recovery.sh` -- Installs crash-recovery systemd units into a chosen directory, prints the manual enable steps and SSH/sshd setup, and enables nothing itself.
- `scripts/install-crash-recovery.test.js` -- The file contains Node test checks for crash-recovery systemd units and an installer that runs only into a temporary directory.
- `scripts/install-searxng.sh` -- Installs SearXNG as a loopback-only systemd user service on wok, writing its settings and unit file without enabling or starting it.
- `scripts/install-skills.sh` -- Symlinks the repo's shipped Claude Code skills from docs/agents/skills into ~/.claude/skills so they load in every session, refreshing existing links and skipping real directories.

## lane

- `scripts/lane-gpu-session.test.js` -- Tests that verify a lane records its heartbeat as paused during a GPU session and reloads its Ollama model afterward, using a stubbed curl.
- `scripts/lane-idle-meter.js` -- Prints the lane idle meter's results as JSON, with daily rows per lane and a 7-day total per lane by default.
- `scripts/lane-take-review-script.test.js` -- This Node test file checks that a script lane with AGENT_MANAGER_LANE_PROVIDER=script does not start a reviewer, using a fake runner and a node shim, and compares against a control lane that does start one.

## launch

- `scripts/launch-blocked-retry-lock.test.sh` -- This bash test script checks that the blocked-retry drain in scripts/launch.sh is started through a non-blocking lock in the instances directory, using a fake node binary, and it asserts whether a second start runs a second drain and whether the run command points to src/reject-retry-check.js with --drain.
- `scripts/launch-loaded-sha.test.js` -- Tests that check the launch script records each lane's loaded sha exactly once, in the right place in the lane loop, without ever letting a failed write stop the launch.
- `scripts/launch-ollama-proxy.test.js` -- This file is a Node.js test script that checks, as text without starting any process, that the ollama-proxy entry in scripts/launch.sh appears once between the queue-watchdog and plugin trigger pass entries and uses the pid-file start_bg guard instead of pgrep.
- `scripts/launch-plugin-trigger-pass.test.js` -- Test file that checks the plugin trigger pass in scripts/launch.sh, which runs the watchdog helper once at startup, detached.
- `scripts/launch-required-plugins.test.js` -- Tests that verify launch.sh refuses to start the pipeline daemons when a required plugin is missing or out of range, by running its real check block against fixture plugins.
- `scripts/launch.sh` -- A bash launcher that starts the agent-manager dashboard and pipeline daemons as background processes, clears stale state and GPU leases, and checks required plugins.

## local

- `scripts/local-worker-borrow.test.js` -- A Node.js test file that runs local-worker.sh in a sandbox with two throwaway projects, a private HOME, and a closed Ollama URL, and tests the --once tick and borrowing behavior, but the file is cut off mid-test.
- `scripts/local-worker-cloud-dial.test.js` -- This Node test file checks that the local worker script turns cloud lanes off via a cloud-agent dial count, using sandboxed real ticks and a bash harness.
- `scripts/local-worker-cloud-plan-limit.test.js` -- Tests that a cloud worker lane holds itself (claims no tasks, heartbeats disabled with pass "planlimit") when its gateway reports a plan limit, and otherwise ticks normally.
- `scripts/local-worker-cloud-review.test.js` -- This file is a Node.js test suite that runs a cloud worker's review-first tick in a temp sandbox with a fake review runner, checking when the runner is called and when the worker proceeds to draft.
- `scripts/local-worker-dispatch.test.js` -- A Node.js test file that sets up sandboxed projects, a temporary dispatch queue, and a lane runner, then checks that a lane claims a dispatched task in that entry's own project rather than its home project.
- `scripts/local-worker-host-pause.test.js` -- It is a Node test file that checks a local worker pauses and returns drafts to pending/ uncounted when its model host is paused.
- `scripts/local-worker-lane-off-release.test.js` -- Test file that checks a worker script returns a draft to pending/ without a failure count when its cloud lane was switched off mid-task, while other failures still count.
- `scripts/local-worker-lane-rules.test.js` -- The file is a Node test suite that checks local-worker.sh reloads lanes.json lane rules each tick, without a restart, and skips re-reading when the file is unchanged.
- `scripts/local-worker-node-outbox.test.js` -- A Node.js test file that checks a worker on a node with AGENT_MANAGER_NODE_ID set files successful drafts in queue/node-outbox/ instead of queue/review/, while wok workers and other results keep their existing destinations.
- `scripts/local-worker-once-release.test.js` -- Test file that checks a '--once' worker tick returns released or deferred drafts (failed, GPU-paused, or rate-limited) from drafting/ back to pending/ in a sandboxed run.
- `scripts/local-worker-question.test.js` -- This file is a Node.js test suite that runs the real local-worker.sh and local-draft.js in a temp sandbox for a single tick, stubbing only the model call to check how a claimed question is routed between holders.
- `scripts/local-worker-ram-hold-once.test.js` -- Node test file that runs --once worker ticks in a sandbox and checks that RAM-pressure yields are recorded as paused.
- `scripts/local-worker-ram-hold.test.js` -- Test file that checks a worker script yields on host RAM pressure and records a "paused" heartbeat with pass "ram" for every worker lane.
- `scripts/local-worker-recorded.test.js` -- This file is a Node test script that checks how a local worker shell script files draft results into done, blocked, or review queue folders, and it ends partway through a second test helper.
- `scripts/local-worker-review.test.js` -- This Node test file checks that the cloud review-first gate runs a pending review before the local worker claims a new draft task, by running the worker tick against a fake review runner in a temporary sandbox.
- `scripts/local-worker-task-sources-dedupe.test.js` -- It is a Node test file that checks how local-worker.sh dedupes task-sources.js runs per pipeline directory using a time-window stamp and lock.
- `scripts/local-worker.sh` -- A Bash daemon script for a local worker that claims pending drafts, invokes a client to plan or implement them, and moves each draft to a drafting folder, with a one-shot mode and duplicate-instance checks.

## manager

- `scripts/manager-act.js` -- Node.js script that runs one action (correction, rewrite, file-fix, and similar) on a case from a developer, dev manager, or CEO chat, refusing merge, discard, archive, and critical-list actions, and printing a JSON result line.
- `scripts/manager-act.test.js` -- The file is a Node.js test suite that checks the manager-act command, covering role permissions, refused actions, stale tasks, invalid input, and question filing when a refusal is recorded.

## manifest

- `scripts/manifest-tab-dispatch.test.js` -- This Node test file checks that the dashboard's core-ui.js loads plugin tab scripts and contains failures, such as a 404, a script that never registers a renderer, or a renderer that throws, to the #main panel.
- `scripts/manifest-tab-fixture-e2e.test.js` -- Node test file that runs the real fixture plugin's ui/example-tab.js through core-ui.js's renderer in a vm sandbox to verify the manifest-driven dashboard tab works end to end.
- `scripts/manifest-tab-lazy-start.test.js` -- Tests that verify the core dashboard lazily starts manifest-driven plugin tabs by POSTing to the ensure-started endpoint before rendering, including error handling and retry behavior.
- `scripts/manifest-tab-merge.test.js` -- Node test file that checks the manifest-driven plugin tab merge logic in core-ui.js, loading it in a vm sandbox to verify validation and merging of plugin tabs.
- `scripts/manifest-tab-redirect.test.js` -- A Node test file that checks the dashboard's active-tab redirect when a plugin-declared tab is disabled or removed, by loading core-ui.js in a VM sandbox with stubbed dependencies.

## measure

- `scripts/measure-llama-server.js` -- The file is a Node.js script that compares Ollama with a hand-started llama-server on one local model from HDD and SSD stores and writes the results into a plan.md table.
- `scripts/measure-llama-server.test.js` -- A Node.js test file that stubs every effect and checks the behavior of scripts/measure-llama-server.js, including its refusal cases, its four-run ordering, and its lock handling.

## memory

- `scripts/memory-pressure-report.js` -- A read-only Node.js script that reports on demand where host memory goes, grouping /proc processes into pipeline categories, without killing or changing anything.
- `scripts/memory-pressure-report.test.js` -- Its tests check that a memory-pressure report script correctly parses canned /proc data, groups processes, and never writes, deletes, spawns, or kills anything.

## migrate

- `scripts/migrate-brain-dump-sort-backlog.js` -- One-time script that requeues obsolete LLM-review-rejected brain-dump sort tasks from queue/blocked/ to queue/pending/ and resets their entries' sortAttempt counters.
- `scripts/migrate-second-brain-taxonomy.collision.test.js` -- Tests that the migration script's collision-suffix helper names renamed files after their parent folder, or "root" for vault-root files.
- `scripts/migrate-second-brain-taxonomy.js` -- One-time script that consolidates the Second Brain vault's notes onto the canonical top-level folder taxonomy, logging moves and renaming collisions instead of overwriting.
- `scripts/migrate-second-brain-taxonomy.test.js` -- Test file that checks the second-brain vault migration script moves folders onto the canonical taxonomy, handles name collisions, and stays idempotent.

## mutate

- `scripts/mutate.js` -- Runs each mutation from a JSON spec against a test command, restoring original files and verifying their hashes, to check whether tests catch code changes.
- `scripts/mutate.test.js` -- Tests for scripts/mutate.js, checking that a mutated source file is killed or survives correctly, is marked inapplicable when its find text occurs zero or multiple times, and is always restored after a runner error or timeout.

## mutation

- `scripts/mutation-check.js` -- A Node.js CLI that runs a test command against each mutation listed in a JSON file, reporting which mutations the tests fail to catch.
- `scripts/mutation-check.test.js` -- Its tests check that the mutation-check CLI correctly reports killed, survived, and baseline-red outcomes and restores mutated files.
- `scripts/mutation-spot-check.js` -- Mutation spot-check script that tries one operator swap per added JS line on a branch, runs the tests, and reports which mutants survive.
- `scripts/mutation-spot-check.test.js` -- Test suite for scripts/mutation-spot-check.js, checking that its mutation testing correctly detects surviving and killed mutants in temp git repos.

## orc

- `scripts/orc-common.sh` -- It's the shared bash setup script that loads environment variables, validates required settings, and defines paths and logging for the four agent-manager daemons.
- `scripts/orc-common.test.sh` -- Test script that sources scripts/orc-common.sh as a worker would and fails if stderr reports a readonly variable error.

## pool

- `scripts/pool-sweeps-fingerprint.test.js` -- Tests that verify the pool-sweeps.sh script skips unchanged project queues via a fingerprint, while still forcing a sweep after the idle limit and on any file change.
- `scripts/pool-sweeps.sh` -- Runs project-scoped housekeeping sweeps for a borrowed pool project, skipping runs when the queue is idle or unchanged since the last pass.

## provision

- `scripts/provision-node-gateway.sh` -- Writes systemd user unit and confirmation-template files that set up the cloud-providers gateway on a node, without enabling, starting, or granting confirmation.
- `scripts/provision-node-gateway.test.js` -- Tests for the provision-node-gateway.sh script, checking that it writes the correct systemd unit files, keeps secrets and subscription confirmation out of the unit, and validates its arguments.
- `scripts/provision-node-lane-workers.test.js` -- This Node.js test file checks that provisioning creates one worker systemd unit per cloud lane and that the lane wrapper launches local-worker.sh with each lane's environment.
- `scripts/provision-node-pull.test.js` -- Tests that verify the provision-node.sh script generates correctly configured systemd units (pull, send, retry) and node.env without starting them.
- `scripts/provision-node.sh` -- The file is a bash script that provisions a node's pipeline directory, writes unit files and config without starting services, and detects GPU VRAM to choose lanes.
- `scripts/provision-node.test.js` -- A Node.js test file that uses node:test and spawnSync to exercise scripts/provision-node.sh across simulated GPU setups (24 GB, 23.5 GiB, and no GPU) and checks the resulting nodes.json lane assignments, with a mirror test that is cut off mid-assertion.
- `scripts/provision-plugin-repo.sh` -- Provisions a new private plugin repo, its dedicated pipeline directory, and registration in projects.json and Second Brain in one repeatable step.

## publish

- `scripts/publish-node-code.sh` -- A bash wrapper that runs publishFromSweep once for the active project through a Node call, prints one result line, and exits 0 on skipped or published.
- `scripts/publish-node-code.test.js` -- This Node.js test file checks that scripts/publish-node-code.sh calls publishFromSweep once with the right directories, handles throws and empty results, and that queue-watcher.sh starts it under a lock other than READMIT_SWEEPS_LOCK.

## queue

- `scripts/queue-duplicates.test.js` -- A test file that uses Node's test runner to check a queue reconciliation function, which marks older duplicate task copies as stale across temp-directory queue folders.
- `scripts/queue-watch-latency.test.js` -- A Node.js test that starts a queue watcher in a temp directory, writes a task file to queue/pending, and asserts the doorbell rings within 3000 ms.
- `scripts/queue-watch.js` -- Watches queue/pending, refreshing the queue cache and touching a doorbell file on debounced changes, with periodic full revalidation.
- `scripts/queue-watch.test.js` -- This file contains Node.js tests for a queue-watch module, covering doorbell rings on file create and delete, debounced bursts, periodic revalidation of in-place edits, and clean SIGTERM exit.
- `scripts/queue-watcher-reconcile-detach.test.js` -- Test file that checks the queue watcher launches the brain-dump reconcile sweep detached and single-instance, not inline, by running the real launch line against a fake slow 'node'.
- `scripts/queue-watcher-required-plugins.test.js` -- Tests that the queue-watcher script's required-plugins check runs correctly on each tick, reports unmet plugins as errors, and sits before the hub-tasks sweeps.
- `scripts/queue-watcher-slow-detach.test.js` -- This file is a Node test script that checks queue-watcher.sh launches three slow scripts detached, runs the real launch lines with a fake slow node, and verifies the watchdog tick returns promptly while the flag runs before the triage.
- `scripts/queue-watcher-stale-report.test.js` -- This file is a Node.js test suite that checks the stale-pending report in queue-watcher.sh by running its real shell lines in temporary folders and asserting on the output.
- `scripts/queue-watcher-stall-start.test.js` -- Test file that checks a stall-announcer listener is started once, first in dead_process_pass, using stand-in commands in temporary directories.
- `scripts/queue-watcher.sh` -- This bash script runs a daemon that periodically checks whether draft queue items are progressing and starts a loop for plugin watchdogs, heartbeats, and dead-process restarts.

## readmit

- `scripts/readmit-sweeps.sh` -- This script runs the branch-conflict and branch-defect re-admission sweeps for the active pipeline project and, when AGENT_MANAGER_SWEEP_POOL is true, for each pool project, gating each project with sweep_gate_skips and exiting 0.
- `scripts/readmit-sweeps.test.js` -- This test file runs the readmit-sweeps.sh script against stub node scripts in a temporary directory and checks the order and environment of the branch-conflict and branch-defect sweeps for the active project and each pool project.

## reconcile

- `scripts/reconcile-all.js` -- The script runs a start-time backfill that finds duplicated queue record ids across state folders and writes stale reason markers for them via reconcileDuplicates, without moving or deleting records, and prints a JSON summary.
- `scripts/reconcile-all.test.js` -- Node.js tests for a reconcile-all script check that an ID present in both pending and done folders gets a stale reason marker, that an existing marker is reported as already-marked with its copy count, and that a missing pipeline directory exits with code 2.

## record

- `scripts/record-acceptance.js` -- Records real command or mutation results to a JSON log and renders them as an "Acceptance:" block for parsing.
- `scripts/record-acceptance.test.js` -- Tests the record-acceptance CLI by running commands and mutations, checking the logged results, and verifying rendered output parses correctly.

## release

- `scripts/release-model-cache.py` -- Python script that finds the llama-server process's --model file path, asks the kernel to drop that file's cached pages, and always exits 0 while logging memory before and after.
- `scripts/release-model-cache.test.js` -- This test file checks that a Python release helper is called correctly for llama-server model paths, that it handles OSError and non-llama processes, and that launch.sh calls the helper exactly once after the pre-warm success message.

## replay

- `scripts/replay-branch-conflict-readmit.js` -- Replays the branch-conflict re-admission sweep in dry-run mode twice, the second run after the settle window, to preview its results without changing the pipeline.
- `scripts/replay-candidates-doc-merge.js` -- Replays the candidates-doc merge driver on three git refs of a repo and reports which AC candidate ids it removes from and adds to the ours version.
- `scripts/replay-edit-set-syntax.js` -- Replays the edit-set syntax gate over queued edit sets and unmerged agent branches, reporting what it flags and what it must skip.
- `scripts/replay-find-recheck.js` -- Replays the find-string recheck over a pipeline's unmerged queue tasks to confirm it flags apply failures caused by missing find strings, exiting 1 if any are missed.
- `scripts/replay-gate-readmit.js` -- Replays the plan-target and ungrounded-value gate predicates over stuck needs-clarification tasks to report which would be re-admitted (P or Q) and which stay blocked.
- `scripts/replay-inert-target.js` -- Replays the inert-target rule over every derived_task record in a pipeline to flag would-be matches and exit 1 on false positives (merged or applied tasks).
- `scripts/replay-leftover-references.js` -- Replays the draft-time leftover-reference gate over historical git diffs (merged commits or a given ref) to check for false positives and true positives.
- `scripts/replay-prune-retracted.js` -- A dry-run replay script that checks whether retracted acceptance-criteria IDs from branch Docs/*_CANDIDATES.md files would be pruned without removing any that still appear on main's tip.
- `scripts/replay-shared-branch.js` -- Dry-run replay that reports what re-checking abandoned pipeline records would correct or restore on a shared branch, exiting nonzero if any restore lacks stacking or ledger support.
- `scripts/replay-test-count-claim.js` -- Scans pipeline queue directories for tasks flagged 'false-test-count-claim' and prints a read-only report comparing claimed test counts against added tests.
- `scripts/replay-test-framework.js` -- Replays a pipeline's stored task history against the current repo to check whether the test-framework gate would flag test files that merged and still exist, exiting 1 if so.
- `scripts/replay-vote-discounts.js` -- A Node.js script that replays stored task vote records from a directory and prints each vote whose counted result changes once the passing-test rule and discount rules are applied, without writing files or making model calls.

## restart

- `scripts/restart-lane.sh` -- Restarts one worker lane by verifying its daemon pid, writing a restart marker, and sending SIGTERM so the watchdog relaunches it.
- `scripts/restart-lane.test.js` -- Tests that verify restart-lane.sh signals only the lane's own local-worker.sh process, writes the restart marker, and refuses mismatched or missing pids.

## review

- `scripts/review-404.test.js` -- A Node.js test file that checks how the review runner handles HTTP 404 responses from the model URL, verifying that such failures leave the task in the review queue uncounted while other failures count.
- `scripts/review-quality-report.js` -- Read-only Node.js script that prints a per-task-family review-quality table from the agent-manager pipeline's done, blocked, and approved queues over a configurable day window.
- `scripts/review-quality-report.test.js` -- Tests for the review-quality report script, using node:test fixtures in temp directories to check vote, redraft, reversal, and empty-family counts.
- `scripts/review-runner-borrow-critical.test.js` -- A Node.js test file that uses stubbed picker, pool-projects, and child review-runner scripts to check that a borrowed critical draft from another project is reviewed before a home premium draft, and that failure cases leave the tick unchanged.
- `scripts/review-runner-claim.test.js` -- This file is a Node.js test suite that runs the per-item claim functions extracted from scripts/review-runner.sh in real bash and checks claim, takeover, race, and release behavior.
- `scripts/review-runner-lock-key.test.js` -- Regression tests confirming the review daemon takes the same Ollama endpoint lock as worker drafts, so a review and a draft on one GPU can't overlap.
- `scripts/review-runner-order.test.js` -- This test file checks that the review runner's 'order_blocking_first' function lists automatic change-review items after all other review items, while keeping each group's original order.
- `scripts/review-runner-urgent-elsewhere.test.js` -- A Node.js test file that uses bash-based stubs to check when the review runner looks for a critical or premium draft in another project between home-list items.
- `scripts/review-runner.sh` -- A bash daemon script that scans queue/review/*.json for tasks marked "needs-review" and runs a review gate on each, with a --once mode and per-instance logging.

## role

- `scripts/role-call-check.js` -- Node.js script that runs the newest waiting question for the "dev-manager" role through the Claude client with read-only tools, then prints a pass or fail line.
- `scripts/role-call-check.test.js` -- The file is a Node.js test suite that checks a role-call script, covering passing and failing replies, sign-in failures, missing questions, and unknown roles, using a stand-in Claude CLI binary.

## run

- `scripts/run-brain-dump-reconcile.js` -- Runs the brain-dump reconciliation over its JSON data from the command line, with options for dry-run, JSON output, and help.
- `scripts/run-plugin-watchdog-scripts.sh` -- Runs each enabled plugin's watchdog scripts once per tick with timeouts and logging, always exiting 0 so failures don't stop the queue watcher.
- `scripts/run-plugin-watchdog-scripts.test.js` -- Shell-level tests that run the watchdog helper script against real fake plugin scripts in a temp directory to verify logging, timeouts, stdin handling, the kill switch, and empty manifests.

## setup

- `scripts/setup-merge-drivers.sh` -- Installs a local git merge driver for candidate docs ('Docs/*_CANDIDATES.md') and cleans up stale '.gitattributes' changes left by earlier versions.
- `scripts/setup-merge-drivers.test.js` -- Node.js test suite verifying that scripts/setup-merge-drivers.sh activates the candidates-doc merge driver without modifying tracked files or leaving stray .gitattributes edits.

## size

- `scripts/size-ratchet-check.js` -- Read-only merge-gate script that reports files and functions over their size caps against a git base ref, listing them without failing unless run with --strict.
- `scripts/size-ratchet-check.test.js` -- It's a Node test suite that checks the size-ratchet script, verifying that growing or adding oversized files is only listed (not failed) unless '--strict' is used.
- `scripts/size-ratchet-regen.js` -- Regenerates the size-ratchet allowlist, which freezes existing over-limit files and functions and lets their caps only shrink, with an optional '--init' to rebuild it.
- `scripts/size-ratchet-regen.test.js` -- Tests for the size-ratchet regen script, checking that it lists only over-limit files and functions, writes caps at init, lowers but never raises caps, and refuses unlisted offenders.

## sweep

- `scripts/sweep-dirty-clone-blocks.js` -- Manually run, one-time script that releases blocked dirty-clone apply records into the approved queue for repos whose apply hold has cleared.
- `scripts/sweep-gate-wiring.test.js` -- This file is a Node.js test suite that checks the sweep gate's bash helper 'sweep_gate_skips' against stub scripts and verifies in text that the redo and readmit sweeps are wired into 'scripts/queue-watcher.sh'.
- `scripts/sweep-idle-cost.js` -- Measures how much idle queue-scanning each watchdog sweep costs on a fixture of finished tasks, with the queue-events journal on versus off.
- `scripts/sweep-idle-cost.test.js` -- Test file checking that the sweep-idle-cost benchmark reports the expected six rows, shows the journal mode skips done/ listings on idle passes, and cleans up its temp fixtures.
- `scripts/sweep-overwritten-holds.js` -- Node.js script that sweeps the verdict store and queue-events journal to list branch heads where a person's hold was overwritten by a later automatic merge, writing a report file and exiting non-zero if the journal is unreadable.
- `scripts/sweep-overwritten-holds.test.js` -- This test file checks a script that sweeps a queue journal for chat or manual holds later overwritten by merges on the same commit, using temp-directory fixtures and asserting findings, malformed-line handling, CLI usage errors, and argument parsing.
- `scripts/sweep-task-domains.sh` -- Sweeps every registered project to add missing standard task domains to its task-domains.json and requeue tasks blocked only by 'Unknown task domain'.

## tailnet

- `scripts/tailnet-gateway.js` -- A gateway script that forwards TCP traffic from the machine's Tailscale address to the loopback-only dashboard and plugin servers, admitting only callers owned by configured Tailscale users.
- `scripts/tailnet-gateway.test.js` -- Unit tests for the Tailnet gateway, checking owner-only access via Tailscale whois, Tailscale address binding, authorizer caching, and TCP forwarding to loopback dashboard and plugin servers.
- `scripts/tailnet-lazy-start.js` -- Helpers for a tailnet gateway that find a lazy-start plugin by port, ask the dashboard to start it, and wait for its port.
- `scripts/tailnet-lazy-start.test.js` -- Tests for the tailnet lazy-start helper, covering plugin lookup, deduplicated start requests, the 3-second timeout, and upstream readiness polling.

## test

- `scripts/test-lane-guard.js` -- Starts a guard process that kills a detached test lane's process group once the test runner dies, so the lane can't be left behind.
- `scripts/test-lane-guard.test.js` -- Regression tests confirming that a guarded test lane is killed within 15 seconds when its SIGKILLed test runner dies, while an unguarded lane survives.
- `scripts/test-rust-fixture-gitignore.sh` -- A bash script that checks whether fixtures/rust-fixture/.gitignore contains exactly /target and Cargo.lock, then confirms git ignores those paths and reports PASS or FAIL.
- `scripts/test_idle_cost_audit.py` -- Tests that the origin_of() function in idle-cost-audit.py labels a process as "forge plugin server" only when its command line names the forge plugin server, and as "other" otherwise, using a fake proc directory.
- `scripts/test_managed_section.py` -- Unit tests for the 'refresh_managed_section' and 'write_if_changed' helpers, which replace marked text blocks and write files only when content changes.

## watchman

- `scripts/watchman-trial.js` -- A Node.js script that names directory changes since a stored clock using Watchman, with an optional verify flag.
- `scripts/watchman-trial.test.js` -- A Node.js test file that checks a Watchman-based script's handling of record changes, clock files, and Watchman errors using a fake client and a stand-in watchman executable.

## with

- `scripts/with-test-tmp.js` -- It's a Node.js launcher that runs a command (usually the test suite) with TMPDIR redirected to a RAM-backed directory, capped in size, to reduce disk I/O on the shared HDD.
- `scripts/with-test-tmp.test.js` -- Tests for a launcher that runs a command with TMPDIR pointed at a size-capped, auto-removed RAM-backed run directory, plus stale-directory cleanup.

## other

- `scripts/adopt-existing-project.sh` -- Adopts an existing externally-hosted repo by cloning it and registering it with the pipeline, using a dedicated pipeline directory, as a sibling to the script that creates new repos.
- `scripts/candidates-doc-merge-driver.js` -- Git merge driver entrypoint that merges Docs/*_CANDIDATES.md files by calling the candidates-doc reconciliation logic, falling back to conflict markers on failure.
- `scripts/comfyui-lease-endpoint.test.js` -- This test file checks that the shell and JavaScript versions of the GPU lease check give the same answer for each lease shape and endpoint, and that each lane daemon passes its own endpoint.
- `scripts/core-ui-ensure-timeout.test.js` -- Tests that a never-resolving plugin start request times out after 15 seconds, shows a retry error panel, and returns 'failed' in core-ui.js.
- `scripts/endpoint-budget.test.js` -- Integration tests that check whether an Ollama endpoint is reachable and whether a gateway's hourly token budget blocks it, running the real bash check against stub HTTP servers.
- `scripts/feature-search.js` -- A Node.js script that runs a feature_search task for one Feature Forge feature, writes prior-art.md, and then runs a python3 adopt-or-build decision step.
- `scripts/fix_stale_disposition.py` -- One-time sweep script that strips stale 'mergedAt', 'mergedAtSource', and 'autoMergeCommit' stamps from non-merged task records in the done, superseded, and archived queue folders.
- `scripts/force-arch-discovery-sweep.js` -- Queues one arch_discovery task for each community lacking an in-flight or terminal task, forcing a full-coverage architecture-review sweep instead of the normal one-per-tick rotation.
- `scripts/forge-mode.sh` -- Toggles the pipeline into a paused forge mode for image runs, with options to turn it off, check status, or expire it, via src/forge-mode.js.
- `scripts/llama-supervisor.js` -- This Node.js script starts a per-host llama-supervisor that serves an Ollama-shaped endpoint from a config file, loads no models at startup, and handles SIGTERM/SIGINT by unloading and stopping.
- `scripts/managed_section.py` -- Provides helper functions that idempotently replace the lines between a pair of start and end marker lines in a text, and write a file only when its contents change.
- `scripts/mem-pressure-marker.test.js` -- A Node.js test file that checks whether lanes read a memory-pressure marker from a broker, instead of launching mem-guard.js, and counts node launches in each case.
- `scripts/model-override-reset.test.js` -- Regression tests confirming that clearing a worker-model override restores the lane's launch model, including in bash-spawned child processes.
- `scripts/module-knowledge.js` -- Command-line tool that scaffolds, queries, checks, marks stale, and validates module documentation using the core library, with no model calls.
- `scripts/node-lane-worker.sh` -- Starts a named escalation lane's worker on a node, loading that lane's environment from the registry and launching its local worker, exiting if the lane is not enabled.
- `scripts/noop-done-report.js` -- Lists silent-noop adhoc drafts in a pipeline's done/ queue and the open tasks that depend on them, so their unbuilt work can be re-queued.
- `scripts/ollama-proxy.sh` -- Starts the Ollama proxy (src/ollama-proxy.js, observe mode) in the background with a pid file and log, skipping if already running.
- `scripts/p40-vm-memory.test.js` -- Node test file that checks the P40 VM memory tools (virtio-mem policy, controller, precheck, XML conversion, measurement, and offline disk script) using fake binaries and no real virsh, ssh, or disk access.
- `scripts/pass-delivery-report.js` -- Reports pipeline sources whose recent pass runs produced no output, read-only, by scanning pass-runs.jsonl.
- `scripts/plugin-import-boundary.json` -- It defines an import-boundary policy for the plugin, listing the modules that are publicly importable and the allowlisted cross-package imports permitted between hub, hygiene, and task repositories.
- `scripts/policy-change-report.js` -- Summarizes a pipeline's queue of reviewed drafts to report how many would escalate under the policy-change routing, to decide whether to enable it.
- `scripts/register-project.sh` -- It is a bash script that registers a repo in projects.json and a Second Brain link index, then writes a codebase map, with a comment that describes its shared use by two other scripts.
- `scripts/repair-infra-sort-attempts.test.js` -- Runs the infra sort-attempts repair sweep's tests, checking that only infra-burned brain-dump entries get their sort attempts restored and that the repair is idempotent.
- `scripts/scheduler-ensure.sh` -- Starts the scheduler and schedule-watch workers under a singleton lock, but only when a pipeline is running and the watchdog is alive.
- `scripts/shell-syntax.test.js` -- Checks that every shell script in scripts/ parses with 'bash -n', so a syntax error can't silently stop the lane launcher from starting.
- `scripts/shm-scratch-sweep.js` -- A CLI script that runs one sweep of /dev/shm and scratch roots, removing stale entries not in use by git worktrees, and logs the results to a ledger.
- `scripts/start-singleton-bg.test.js` -- Tests that a bash helper, start_singleton_bg, runs a background command only once per lockfile, releases the lock after it exits, and appends output to a log.
- `scripts/stop.sh` -- Stops every process launched by scripts/launch.sh by pidfile, using a graceful SIGTERM-then-grace-then-SIGKILL sequence, and sweeps orphaned children.
- `scripts/stranded-sources.js` -- Prints the stranded task sources from src/stranded-sources.js as a JSON array for the /api/lanes/stranded-sources endpoint.
- `scripts/transcript-session-end.js` -- A Node.js Claude Code SessionEnd/Stop hook that reads session JSON from stdin and writes a marker file into a transcript-index inbox, then triggers a sweep, failing open on errors.
- `scripts/wake-common.sh` -- Shared idle-wait helper that lets agent daemons wake early on queue changes, with a timeout fallback, instead of sleeping a fixed tick.
- `scripts/worker-switch.test.js` -- This Node.js test file sandboxes and checks the operator on/off switch for a local worker script, verifying that switched-off workers heartbeat as disabled, claim no tasks, and resume when switched back on.
<!-- wiki-index:end -->
