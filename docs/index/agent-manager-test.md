# agent-manager: test/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## abandoned

- `test/abandoned-recheck-scan.test.js` -- Tests that the abandoned-recheck scanner handles a missing or unreadable done directory by returning ok:false, and correctly reads a populated one.
- `test/abandoned-recheck.readjson.test.js` -- Tests for the 'readJson' and 'loadState' helpers in 'src/abandoned-recheck.js', checking that missing, truncated, unreadable, and valid JSON state files are handled and warned about correctly.

## apply

- `test/apply-adhoc-diff.infer-after.test.js` -- Tests that prose mentions of a created file don't create links, while require() or path assignments of it do link to its creator sub-task.
- `test/apply-checkpoint.test.js` -- Tests for the checkpoint module that records a pending file write before it happens, so an interrupted write can be detected and the target file is never left partially written.
- `test/apply-commit.test.js` -- Tests for the candidate-document writer and dirty-state recovery in the apply pipeline, verifying atomic writes, git commits, and cleanup of temporary and staged files.
- `test/apply-core.write-artifact.test.js` -- Tests for the writeArtifact dispatch in apply-core.js, checking that task sources, candidate-split routing, hub filer injection, and group-B fallback each reach the correct handler.
- `test/apply-generated-commit.test.js` -- Tests that the git runner auto-commits generated candidate-doc dirt under a fixed label while refusing to proceed when unknown files are dirty.
- `test/apply-group-a-brain-dump.postcondition.test.js` -- Regression test confirming that applyBrainDumpSort reports 'postcondition-failed' when a stubbed no-op atomic write leaves the brain-dump status unpersisted.
- `test/apply-main-batch-network.test.js` -- Tests that verify batch-apply treats DNS or connect failures during the git fetch as retryable deferrals rather than blocks, using only stubbed remotes.
- `test/apply-task-brain-dump-disposition.test.js` -- Unit tests verifying the brain-dump disposition dispatch, which matches disposition titles by entry ID and resolves the matching entry in brain-dump.json via applyTask.
- `test/apply-task-brain-dump-resolution.test.js` -- Tests that verify how applyTask records a brain-dump resolution verdict (flag-only) against a temporary brain-dump.json file.

## atomic

- `test/atomic-apply-commit.preflight.test.js` -- Preflight tests confirm that writing and committing a candidate document fails cleanly, with no files left behind, when git is missing or user.email is unset.
- `test/atomic-write.test.js` -- Tests that verify writeJsonAtomicSync creates missing parent directories and throws when a parent path is a regular file, cleaning up temp folders afterward.

## blocked

- `test/blocked-draft-check.test.js` -- This Node.js test file contains tests for a checkBlockedDraft function, using temporary git repositories with fixture files and asserting on newFailures, alsoFailOnBase, applies, ran, and unfinished results.
- `test/blocked-drain.zero-hit.test.js` -- This test file checks that the blocked-task drain requeues non-zero-hit tasks while suppressing only one of the zero-hit tasks, and that arch_import zero-hit tasks are marked no-op.

## brain

- `test/brain-dump-chips.test.js` -- Unit tests for the Brain Dump card chip HTML builder and the Process now refusal handler, which are shared between the dashboard script and this CommonJS module.
- `test/brain-dump-existing-work-resolve.test.js` -- Tests for the resolveTaskId fallback in brain-dump-existing-work.js, covering exact matches, unique and ambiguous prefix or title matches, and the findExistingWorkForEntry fallback.
- `test/brain-dump-premise-regrounding.test.js`
- `test/brain-dump-prioritize-entry.test.js` -- Tests the browser-side prioritizeEntry() function in brain-dump-and-second-brain.js by extracting it into a sandboxed VM with stubbed fetch and confirm, covering the 200, 409 re-POST, decline, and error paths.
- `test/brain-dump-prioritize-handlers.test.js` -- This test file checks that both "Process now" button handlers on the Brain Dump and Filed Findings cards route through the shared prioritizeEntry() helper and correctly handle queued, declined (409), and thrown-error outcomes.
- `test/brain-dump-reconcile-sweep.serial-match.test.js` -- Tests that verify the serial-number matching rule for brain-dump entries against tasks in the reconcile sweep, using temporary pipeline folders.
- `test/brain-dump-relevance-precheck.test.js` -- Tests for a brain-dump relevance precheck that decides whether a note's terms match the codebase, covering bypasses, hit and zero-hit outcomes, a 12-term cap, and fail-open on search errors.
- `test/brain-dump-resolution-check.test.js` -- Tests for the brain-dump resolution checker, covering evidence-pack building, verdict validation, and selecting which entry to re-check next.

## chat

- `test/chat-bash-shape.test.js` -- This test file checks that a Bash command classifier labels each entry in a corpus of shell commands correctly, and that the corpus is well-formed and free of secrets.
- `test/chat-tool-gate-corpus.test.js` -- It's a Node.js test file that validates the structure, tool-name validity, and secret-freeness of a chat-tool-gate corpus JSON, and checks its class and entry-count statistics.

## critical

- `test/critical-cross-project.test.js` -- It's a Node test file checking that critical pending tasks from a non-active registered project are ordered ahead of home-project premium tasks, and that non-critical tasks come back oldest-first, using temp fixtures.
- `test/critical-state-project.test.js` -- Tests that the critical-state module records and resolves the registered project holding a critical task, including legacy slots and null answers.

## decompose

- `test/decompose-draft-gate.test.js` -- Tests that the decompose-draft gate accepts or rejects model drafts correctly: prose-only and wrong-shape drafts are rejected, while JSON arrays are accepted and extracted.
- `test/decompose-premise-relocate.test.js`

## deep

- `test/deep-dive-cited-fetch.test.js` -- Node test cases for resolveCitedPaths covering reads, cached paths, missing files, directory and permission errors, and unsafe paths.
- `test/deep-dive-grounding-check.casing.test.js` -- This Node.js test file checks that the grounding checker flags fabricated code symbols while accepting cited identifiers that appear in fetched file content, such as 'unittest.skipUnless'.
- `test/deep-dive-grounding-check.test.js` -- Tests that verify the deep-dive grounding check accepts real Python '__init__.py' paths and rejects fabricated ones when citing files.

## developer

- `test/developer-case-queue.test.js` -- This test file checks that a developer case queue deduplicates shared faults, keeps feature cases separate, claims cases in order, rejects malformed cases, and ignores repeated releases.
- `test/developer-case-route.test.js` -- This file is a Node.js test suite that checks how failures are routed to actions like developer, mechanical-retry, dedup-link, archive, send-back, and pass-up, and verifies that routed cases are logged through a stubbed logger.

## dirty

- `test/dirty-clone-release.test.js` -- Tests that dirty-clone blocks on clean repos get released by the sweep, while other blocks, held repos, and retry counts are left unchanged.
- `test/dirty-files.test.js` -- Tests for the dirty-episode notification feature (FF-6), checking that notifications are deduplicated per episode and sent once when a repo is cleared.

## draft

- `test/draft-429-retry.test.js`
- `test/draft-attempt-record-scrub.test.js` -- Tests that the scrubPreview function redacts API keys, GitHub tokens, and JWTs while leaving ordinary prose unchanged.
- `test/draft-base-health.test.js` -- This test file contains four node:test cases for a draftBaseBehind function, checking how many commits a local repo is behind origin/master using a sync-state file, a threshold, and a no-sync-state fallback.
- `test/draft-base.test.js` -- Tests for resolveDraftBase, checking whether it returns local master when ahead of origin, origin/master when not ahead, and origin/master when no local master exists.
- `test/draft-grounding-plausible-path.test.js` -- Tests that the grounding check accepts plausible project paths and rejects fabricated paths and class symbols in drafted text.
- `test/draft-grounding.test.js` -- Tests for the grounding check's handling of plausible project file paths, verifying that real-directory citations pass while fabricated or deeply nested unsupported paths are flagged.
- `test/draft-quota-defer-format.test.js` -- Unit tests for the draft-quota module's deferral logic, checking that deferUntil values in millisecond-epoch, ISO string, and malformed formats are parsed correctly.

## git

- `test/git-error-classifier.test.js` -- Tests that verify the git error classifier maps common git failure messages (DNS, network, auth, missing repo, success exit) to the correct error kinds.
- `test/git-runner-diverged-main.test.js` -- Tests that the git runner recovers a diverged local main by rescuing the old commit to a branch, and throws a DivergedMainError when the rescue fails.
- `test/git-runner-fetch-branches.test.js` -- This file is a Node.js test suite that checks the 'fetchBranches' method of a real git runner against a local bare origin, covering branch existence, missing refs, empty lists, timing, root mismatch, and 'timeoutMs' validation.

## grounding

- `test/grounding-match.test.js` -- This Node.js test file checks a 'matchCitedValue' function, covering window and full-source matching, exact-token boundaries, case-insensitivity, not-found reasons, and error propagation.
- `test/grounding-policy.test.js` -- This test file checks a grounding policy module's strategy ordering, zero-hit fallback, empty-implement classification, requeue advancement, and removal of citations to paths absent from search results.
- `test/grounding-recovery.test.js` -- This test file checks that the 'decideGrounding' function in 'src/grounding-recovery.js' returns the expected action and scope for each case in a JSON fixture, never repeats a tried scope, and returns a URL-free reason when the search closes empty.
- `test/grounding-resolver.test.js`

## hub

- `test/hub-priority-sibling-deps.test.js` -- Unit tests for the hub-priority sibling-dependency gating, checking that hubHasUnmergedEarlierSibling blocks or allows hub children based on stacked branches, dependsOn, and sibling status.
- `test/hub-retire-gate.test.js` -- Tests for the evaluateRetire function in src/hub-retire-gate.js, checking that it returns the correct retire, ask-owner, or wait outcome for various sets of pieces.

## implement

- `test/implement-checkpoint.test.js` -- The file is a Node.js test suite with assertions covering checkpoint write, read, archive, and draft-diff checking functions from a source module.
- `test/implement-critique-budget.test.js` -- It tests that the implementation critique budget computation gives larger token limits for forensics and debrief pipelines with large evidence, but keeps the 2800 floor for other sources.
- `test/implement-requeue.test.js` -- A test file containing Node.js tests for a 'nextRequeueRecord' function, covering requeue counts, labels, escalation, worktree retention, continuation handling, input immutability, and TypeError validation.
- `test/implement-stop-class.test.js` -- This test file checks that a classifyImplementStop function returns context-exhaustion, turn-budget-exhaustion, design-question, or complete based on endClass, turnsUsed, maxTurns, and designQuestion values.
- `test/implement-stop-reason.test.js` -- A Node.js test file that checks an implement-pass stop classifier and agentic draft resolver, isolating HOME and state paths in temp directories and stubbing the local model client.

## lane

- `test/lane-health-eviction.test.js` -- Tests that verify the lane health probe logic, including how it handles model loads during probes and records valid samples for resident models.
- `test/lane-scope-filter.skip-reason.test.js`

## llama

- `test/llama-spec.test.js` -- The file is a Node.js test suite containing three tests that check the argv, environment variables, and ready-message pattern produced by a 'llamaSpec' builder, and that confirm the measurement script re-exports that builder.
- `test/llama-supervisor.test.js` -- This file contains tests for a llama-server supervisor, covering argument construction, state transitions (idle, loading, loaded, failed), conflict handling, and unload behavior, using a fake spawn and local fake servers.

## local

- `test/local-client-record.test.js` -- Tests that verify the local client records model call statistics only for calls its callers don't record themselves, exactly once and best-effort.
- `test/local-tool-task-similar-gate.test.js` -- Tests for the local task-queue gate that decides whether a newly queued task is dismissed as a duplicate of a similar pending task or still queued, plus the search tool's output shape.
- `test/local-tool-task-tools.similar.test.js` -- This test file checks that the task search tool's "similar" mode can return an archived body-text match beyond the 15-result cap, and that default searches omit the similarity-only fields.
- `test/local-worker-critical-borrow.test.sh`

## model

- `test/model-provider-registry.test.js` -- This test file checks that the model-provider registry routes the 'local', 'ornith', and 'claude' sources to the correct client modules, labels, and Ollama endpoints, and that registering and looking up backends works.
- `test/model-search.test.js` -- Unit tests for the model-search helper functions, checking that normalized, compacted, and Unicode model-name queries match tags like qwen2.5-coder:7b-instruct.

## needs

- `test/needs-clarification-triage.test.js` -- Tests that verify the claim gate in needs-clarification-triage: unverifiable completion claims keep a task out of archiving and flag it for a human, while verified claims let archiving proceed.
- `test/needs-clarification-triage.writeInPlace.test.js` -- Tests that verify the writeInPlace function overwrites existing task files and does not re-create files deleted by a concurrent process.

## next

- `test/next-claimable-task-hold.test.js` -- A Node.js test file with five tests checking that pickClaimableTasks skips tasks whose own hold is active, and still returns tasks with inactive, null, or mismatched-id holds.
- `test/next-claimable-task.node-id.test.js` -- Tests that pickClaimableTasks honors an explicit nodeId over the AGENT_MANAGER_NODE_ID environment variable, falling back to env or the wok owner when omitted.
- `test/next-staleness-audit-task.test.js` -- Tests that verify the staleness-audit task picker handles file:line title references and abstract titles correctly, using temporary pipeline directories.

## node

- `test/node-claim-block-count.test.js`
- `test/node-claim.test.js` -- This test file checks that claimNext() enforces a per-node cap on outstanding lent leases, using node:test with temporary directories and injected now, env, and readRemote values.
- `test/node-config.test.js`
- `test/node-heartbeat-exit.test.js` -- This file is a Node.js test suite containing two tests that run a heartbeat script with an unreachable port and check its exit status and stderr output.
- `test/node-heartbeat-require-reply.test.js`
- `test/node-registry-all-projects.test.js` -- Tests that the node registry hands out claimed tasks from all registered project pipelines by default and excludes denied projects.
- `test/node-registry-merge.test.js`
- `test/node-registry-register.test.js` -- Tests that verify re-registering a node in the node registry keeps previously stored fields like address, cores, RAM, GPU, providers, and concurrency cap unless explicitly overwritten.
- `test/node-review-shadow.test.js`
- `test/node-status-client-per-node.test.js` -- Two Node.js tests check that makeAskNode sends a node's own tokenFile token as a Bearer header when the node is configured, and the shared token otherwise, against a loopback fake registry.

## pinned

- `test/pinned-lane-adhoc.test.js` -- Tests that an adhoc task moves to the pending queue once its dependencies are merged, and stays in adhoc and is refused when a dependency is unmerged, for 'pinTaskToLane' in 'src/pinned-lane.js'.
- `test/pinned-lane-settle.test.js` -- Tests that verify pinned-lane settle logic turns the lane off, stops its gateway, and deletes the pin record when a pinned task leaves drafting.

## pipeline

- `test/pipeline-debrief-so-what-citation.test.js` -- Tests that verify a helper attaches valid "COMPLETED" evidence citations to pipeline debrief "SO WHAT" text, leaving it unchanged when already cited or when no evidence exists.
- `test/pipeline-errors.test.js` -- Unit tests for the pipeline error classification module, checking that error kinds map to retry decisions (only service outages requeue) and that local model failures are sorted into transient or permanent errors.
- `test/pipeline-executor-network.test.js` -- This test file checks that the pipeline executor retries network-failed git steps with bounded backoff, fails auth and not-found errors immediately, and resumes network-failed tasks once the host is reachable again.

## plan

- `test/plan-citation-guard.test.js` -- Unit tests for the planTargetGuard citation classifier, checking that missing, existing, and declared create-target file paths are sorted correctly.
- `test/plan-grounding-map.test.js` -- It's a Node.js test file that checks how plan grounding merges codebase-map matches with anchor files, honoring the on/off kill switch, dedupe, error handling, and output size limits.
- `test/plan-limit-quota.test.js` -- Tests that verify plan-limit (429) quota handling in the draft queue worker, covering deferral to waiting-quota, failure counting, and retry timing after reset.
- `test/plan-path-resolver.test.js` -- This test file checks that resolvePlanPaths classifies cited paths as create-marked, existing, corrected, corrected-typo, created-by-default, or ambiguous, and that formatPlanPathLines outputs only path and action.
- `test/plan-path-stage.test.js` -- This Node.js test file checks a plan-path stage's handling of file paths, including new, existing, corrected, and ambiguous paths, using a fake transport that blocks connections to port 11434.
- `test/plan-target-guard.create-targets.test.js` -- Tests that planTargetGuard routes missing create targets and near-match paths correctly, with revise-then-block feedback and no model calls.
- `test/plan-target-resolve.test.js`
- `test/plan-validation.test.js` -- Tests for the create-field-aware missing-file check in validateTargets and createTestPlan, verifying that targets marked create are skipped rather than flagged as missing.

## prompt

- `test/prompt-context.test.js` -- Tests that check whether a directory is a Rust repo (via Cargo.toml) and that the Rust guide at docs/guides/rust.md exists with its expected heading.
- `test/prompt-resolution-check.test.js` -- Node.js test file checking that the resolution-check prompt builders produce correct plan and implement prompts and are registered under the brain_dump_resolution_check source.
- `test/prompt-tuning-audit.test.js` -- Tests for the prompt-tuning audit module, checking outcome gathering with the minimum-outcome threshold, the 20-tuple cap, and extraction of a prompt template function from source.

## queue

- `test/queue-owner-cli.test.js` -- Tests the 'queue-owner-cli' move command, covering its JSON output, exit codes, clash quarantine, and a spawned real-CLI run.
- `test/queue-reconcile-retire.test.js`
- `test/queue-watcher-equivalence.test.js` -- Test file that checks the queue snapshot mechanism leaves the repo's watchdog scripts producing identical output with and without a snapshot file.
- `test/queue-watcher-mutation.test.sh` -- Bash test script that runs mutation tests on the queue watcher's pool sweep guards, using temporary fixture pipelines and checking stdout, stderr, and file state.
- `test/queue-watcher-pool.test.sh` -- Fixture tests verifying that queue-watcher.sh's pool sweep pass runs the branch and unmerged sweeps against pool projects while leaving active projects untouched.

## rebuildstalestackedbranch

- `test/rebuildStaleStackedBranch.cause.test.js` -- Unit tests verifying that rebuildStaleStackedBranch throws errors naming the failing cherry-pick step and its conflicting paths, or noting when none were reported.
- `test/rebuildStaleStackedBranch.reconcile.test.js` -- It's a Node.js test file that checks whether prepareStackedBranch reconciles a behind-master feature branch by merging or rebasing in current main.

## response

- `test/response-queue-cli.test.js` -- This file is a Node.js test suite with two tests that run the response-queue CLI via spawnSync: one checks an empty question store prints an empty list and exits 0, and another checks an unreadable store exits non-zero with a "response queue:" error on stderr.
- `test/response-queue.test.js` -- This test file checks that a response-queue ordering function ranks person messages first, then bot work oldest first, unstamped items last, and includes mutant checks.

## review

- `test/review-advisory-policy-change.test.js` -- Regression tests verifying the shadow and escalated flags on task.policyChange set by policyChangeCheck in the review advisory checks.
- `test/review-auto-resume.test.js`
- `test/review-backoff.test.js` -- This test file checks review backoff delays, which double from a 30-second default base (overridable by REVIEW_BACKOFF_BASE_MS), health probes before retries, and error handling for throwing or unhealthy probes.
- `test/review-built-status-ff18.test.js` -- A Node.js test that replays the FF-18 fixture and checks that reviewBuiltStatus blocks the review with points 2–6 reported missing and point 1 not flagged.
- `test/review-built-status.test.js` -- Tests that check whether a code review tool correctly flags unbuilt task requirements (WANTED points) against a git diff and worktree, and cleans up its temp folders.
- `test/review-endpoint-error.test.js` -- A Node.js test file that checks endpoint and review-failure classification, asserting that HTML response bodies are flagged as endpoint errors without leaking their contents, and that JSON 200 responses return a verdict.
- `test/review-executed-verification-differential.test.js` -- Fixture tests for the differential gate that check covering-test failures are classified as blocking (new on the branch) or advisory (pre-existing on the base).
- `test/review-grounding-domain-self-heal.test.js` -- Tests that verify the domain self-heal behavior in getDomainConfig, covering unknown, standard, deprecated, near-miss, and read-only registry cases.
- `test/review-picker-critical.test.js`
- `test/review-runner-needs-work-reason.test.js` -- This test file checks that the needs-work branch of review-runner.sh records the review's own reason, and falls back to a no-reason note rather than claiming the draft is empty, using five test cases run under bash.
- `test/review-runner.test.js`
- `test/review-symbol-claim.test.js`
- `test/review-task-premium.test.js` -- Tests that verify the review-task writer preserves premium priority flags on disk and handles corrupt or missing files correctly.

## shm

- `test/shm-sweep-health.test.js` -- Tests that the health handler's shmSweep response reports the correct lastRun, removed, and inode fields for a missing ledger, a single ledger line, and multiple ledger lines.
- `test/shm-sweep-status.test.js` -- Tests for the helper functions that read the shared-memory sweep ledger and report /dev/shm inode statistics, and that clean up their own temp folders.

## side

- `test/side-finding-atomic-write.test.js` -- Tests that writing side-finding inbox entries creates one intact sf-*.json file per finding, leaves no temp leftovers, fails silently, and skips writing when no pipelineDir is given.
- `test/side-finding-atomic.test.js` -- Tests that a side-finding inbox write is atomic, covering successful writes, non-fatal failures on a bad inbox path, and no partial files after an injected ENOSPC error.

## stale

- `test/stale-code.test.js` -- Unit tests for the staleCodeState function in src/stale-code.js, verifying that its 24-hour threshold returns current, stale, or unknown correctly.
- `test/stale-premise.test.js` -- This test file checks that buildStalePremiseReport reports cited paths that are missing, lists their grounded locations or marks them not found, and skips grounding when no paths are missing.

## staleness

- `test/staleness-audit-archive-verdict.test.js` -- Tests that verify how the staleness audit's archive and investigate verdicts update blocked original tasks, using temporary pipeline directories.
- `test/staleness-audit-dedup-blocking.test.js` -- Tests that verify the duplicate-task detector's prefix-filter blocking matches brute-force Jaccard results and that its hub/child and disjoint-file guards work.
- `test/staleness-duplicate-of-files.test.js` -- Tests that verify duplicate-task retirement in the staleness classifier only retires a task when both records share a file target, with confidence set by task state.

## stalled

- `test/stalled-task-worker-retry.test.js` -- A JavaScript test file with four tests for a stalled-task worker's plan processing, retry, and dismissal-history behavior, using temporary fixture repos.
- `test/stalled-task-worker.test.js` -- It's a Node.js test suite for the StalledTaskWorker, checking how it resolves bare filenames, detects truncated plans, generates retry prompts, and records dismissal history.

## sweep

- `test/sweep-silent-done.test.js`
- `test/sweep-zero-hit-arch-import.test.js` -- Its test suite checks that the sweep function closes zero-hit arch_import tasks in the blocked and parked queues as no-ops, and leaves other tasks alone.

## task

- `test/task-anywhere-scan.test.js`
- `test/task-completion-gate.test.js`
- `test/task-compute.test.js` -- Test file for src/task-compute.js, checking that per-task model call stats (token counts, latency, cost, GPUs) are summed correctly, including reading from temp model-stats.db files.
- `test/task-live-record.test.js`
- `test/task-log-compute.test.js` -- Tests that verify the task log file includes a 'compute' rollup (per-task model call stats) only when one is provided, and that the rollup is read correctly from the stats database.
- `test/task-order.test.js` -- Tests for the tiered stable ordering function orderTasks in src/task-order.js, checking pinned, default, catalog, and unknown item placement.
- `test/task-reference-check.test.js` -- This test file checks the task reference checker's rules for repo roots, file paths, branches, and git errors using temporary git repositories and a temporary HOME directory.
- `test/task-source-registry-core-claim.test.js` -- Tests that verify a task queue skips pending "core"-scope tasks when their source is ineligible in the current repo, including when the task references the source through an alias.
- `test/task-source-registry-owner-mismatch.test.js` -- Tests that the task source registry logs owner-mismatch events to the pipeline history and warns on stderr when no pipeline directory is found or it is unwritable.
- `test/task-source-registry.owner-guard.test.js` -- Tests that verify the task-source registry suppresses candidates and logs an event when a source's declared owners don't match the running repository root.
- `test/task-source-registry.scope.test.js` -- Tests that verify a core-scoped task source's next() returns null when the project is not eligible, across every registry retrieval path.

## workflow

- `test/workflow-loop-types-manifest.test.js` -- This test file checks that the ordered pipeline manifest in src/workflow-loop-types.js derives its order and membership correctly, validates manifests, and builds the pipeline loop.
- `test/workflow-loop-types-stage-discovery.test.js` -- Unit tests for the 'buildLoops' and 'unknownStageIds' functions in workflow-loop-types.js, checking how they handle known, unknown, missing, and malformed pipeline stage nodes.

## other

- `test/__init__.py` -- Marks the 'test' directory as a Python package and holds its package-level documentation.
- `test/adhoc-staleness-budget.test.js`
- `test/agent-slug.test.js` -- Tests that the agentSlug function extracts the last path segment from POSIX and Windows-style paths, handling trailing separators and bare or separator-only inputs.
- `test/agentic-draft-common.test.js` -- Tests that verify 'detectPrerequisiteStop' in the agentic-draft-common module correctly flags real prerequisite stops (STOP lines and "must go to needs-clarification") while ignoring descriptive mentions and BLOCKER-TYPE lines.
- `test/atomizer-attempts.test.js` -- Tests for the atomizer-attempts module, checking how it folds ledger rows into attempts and loads failing cases, skipped records, and CLI output.
- `test/attempt-stop-reason.test.js` -- This file contains Node.js tests asserting that 'mapAttemptStopReason' maps 'doneReason' and content values to stop-reason labels such as done-reason-stop, length, tool-loop-exhausted, and unmapped-<value>.
- `test/batch-write-bypass-audit.test.js` -- Test file that pins the current behavior where sweep() files one adhoc child per filled spec section without calling generationThrottled, so any future pacing change must update it.
- `test/branch-retention-gate.test.js` -- Tests that verify the retentionVerdict function in the branch-retention gate returns 'merged', 'unmerged', or 'unknown' correctly based on whether a branch is on master.
- `test/breaker-fake-time.test.js` -- A test file for a circuit-breaker model that trips after consecutive 404s, using stepped fake timers so promise rejections settle between interval ticks.
- `test/browser-service.test.js` -- It's a Node.js test file that checks the browser service's job ordering, allowed-URL enforcement, waiting-for-browser alerts, and command logging using a stubbed browser socket.
- `test/budget-monitor-eacces.test.js` -- Regression tests confirming that listing JSONL files and checking budget health do not crash when a projects subdirectory is unreadable (chmod 000), skipping when running as root.
- `test/candidate-docs-retraction-gate.test.js` -- Tests that verify the retraction-note gate in candidate-docs skips withdrawn architecture-review candidates while keeping valid ones.
- `test/change-draft.test.js` -- Tests that verify the change-draft module's update, remove, history, and list behavior, including input isolation and error handling.
- `test/check-brain-dump-targets.test.js` -- This test file checks that the brain-dump target checker script flags entries citing only missing file paths as suspect, and fails open in all other cases, including the kill switch and CLI behavior.
- `test/claim-repeat-guard.test.js`
- `test/claude-client-failure-kind.test.js` -- Tests that verify the claude-client.js classifies spawn failures and envelope responses into failure kinds (max_tokens, timeout, credentials, turn_limit, or undefined), as a focused regression suite separate from the broader coverage in src/claude-client.test.js.
- `test/codebase-map-grounding-threshold.test.js`
- `test/concepts-concurrency.test.js` -- Concurrency tests that check whether parallel child processes writing to the concepts.json store (incrementing counters and creating concepts) keep the data correct and leave no lock file behind.
- `test/config-enum-env.test.js` -- Tests that the parseEnumEnv helper reads an environment variable, matches it case-insensitively against allowed values, and falls back with a warning when invalid.
- `test/context-log-sweep-keep-failed.test.js`
- `test/continuation-isolation.unit.test.js` -- A Node.js test file that uses node:test and assert to check validateReject, readHandoff, writeHandoff, and buildWorktreeContext from a continuation-isolation module, with temp directories for HOME and state.
- `test/deterministic-id.test.js` -- Tests that the 'deterministicId' function in 'src/deterministic-id.js' yields stable, path-normalized IDs and rejects invalid relative paths and ordinals.
- `test/diff-extractor.test.js` -- Tests that verify the diff extractor module returns the correct unified diff and touched files across input formats, including null results for no-change or docs-only tasks.
- `test/dispatch-queue-store.test.js` -- Tests for the dispatch queue store, checking queue path resolution, reading and writing entries, and entry validation.
- `test/distinctive-phrases.test.js` -- Tests that the distinctive-phrases module returns the expected phrases, respects the multiLine option, and is re-exported unchanged by text-similarity.
- `test/domain-apply-route.unregister.test.js` -- Tests that the domain-apply route's unregisterDomainApply function removes registered domains, returns correct booleans, and rejects invalid input.
- `test/done-compact.test.js` -- Tests for the done-compact module, checking that worklog compaction works on research and retry fixtures, leaves dry runs untouched, and logs every skipped task.
- `test/ensure-pipelines.test.js` -- Test file for ensureProjectPipelines, covering cases that add a missing 'adhoc' key to task-domains.json, skip missing folders, and handle invalid JSON, failing scripts, and throwing friction callbacks.
- `test/escalation-check.test.js` -- This test file checks that validateEscalation and buildDecisionFirst from src/escalation-check.js correctly accept two-option escalations and reject single-option or decision-less ones.
- `test/evidence-pack.test.js` -- Test suite for src/evidence-pack.js, checking that cited file paths and identifiers are looked up safely in temporary git repos.
- `test/executed-verification-rendering.test.js` -- Tests that verify the failure-message rendering helpers (renderFailureText, failedEntries, summarizeRunnerFailures) in src/lib/verification-failure-text.js.
- `test/expiry-sweep-premium.test.js` -- Tests that verify sweepExpiry keeps the premium priority fields intact when moving expired pipeline tasks to archive or approved folders.
- `test/extract-task-points.test.js` -- Tests for the 'extractTaskPoints' parser, which pulls WANTED and ACCEPTANCE bullet or numbered items from task text.
- `test/failure-signature.test.js` -- This test file checks that a 'bucketKey' function and a 'blockerMessage' function, imported from '../src/failure-signature.js', produce distinct, consistent outputs for different blocker categories and states.
- `test/fake-clock.test.js`
- `test/fetched-content-set.test.js` -- Test file that checks citation grounding in a fetched content set, isolating HOME and XDG directories and blocking connections to local port 11434.
- `test/file-resolver.test.js` -- Tests that the FileResolver module finds files by name under a repo root, covering exact matches, multiple candidates, case-insensitivity, invalid inputs, and skipping hidden or node_modules directories.
- `test/filename-sanitizer.test.js` -- Tests that verify the filename sanitizer for the apply module, covering cleanup of decorated paths, basename fallback, and rejection of ambiguous, out-of-scope, unsafe, or overlong names.
- `test/forge-mode-marker.test.js` -- Tests for the forge-mode 'on()' command, checking that failed or interrupted activations roll back their marker and that stale or live markers are handled correctly.
- `test/gate-override.test.js` -- Tests for the gate override helpers, checking the six stable gate codes, exact-match override lookup, and the override event builder.
- `test/get-grounding-source-recorded-output.test.js` -- Tests that the grounding source CLI shows the recorded tool/command output section only when a task's toolCallLog contains output.
- `test/health-ledger-collector.test.js` -- Tests that verify the health-ledger collector's date guards (the date must be a YYYY-MM-DD string) and that collect() writes each day's row to the correct UTC-dated file.
- `test/heartbeat-thresholds.test.js` -- Test file checking that the uptime-log module re-exports the same heartbeat and worker-zombie threshold values as the shared heartbeat-thresholds module.
- `test/hygiene-inventory-cache.test.js` -- It's a regression test confirming that a task moved from queue/pending to queue/done is counted under its done disposition, not a stale pending entry, after the hygiene inventory is rebuilt.
- `test/implementation-response-classifier.test.js` -- Unit tests for the implementation response classifier, checking that it sorts responses into tool-call requests, meta-commentary, concrete changes, or non-implementation.
- `test/journalforge-handoff.test.js` -- Tests that verify the JournalForge keep-and-resurface handoff sends journal entries to a fake HTTP receiver in a separate process, checking that non-actionable journal entries are sent once and marked kept, and that other cases are not.
- `test/lease-settle-timer.test.js` -- Tests for the lease settle timer, checking that armSettle and disarmSettle fire, replace, cancel, and clamp their callbacks correctly using mocked timers.
- `test/live-checkout-sync.publish-retry.test.js`
- `test/log-tail.test.js` -- Tests for the log-tail module, checking that events apply in order, gaps trigger a single refetch, concurrent triggers coalesce into one follow-up pass, and late fetches are ignored after disposal.
- `test/loop-detector-claim-wiring.test.js` -- This test file checks the exit-code contract of the loop-detector CLI and confirms that local-worker.sh calls it and tests for exit code 3 as the skip signal.
- `test/main-push-policy-sha-coupling.test.js` -- This test file checks that the main-branch push policy only allows a push when a human-recorded "merge" verdict exists for the exact commit SHA, and that refusals are logged.
- `test/majority-vote-capability.test.js` -- This test file checks that the majorityVote function in the local Ollama client excludes votes whose determinism or contextIsolation capability flags are not explicitly true, using a stub HTTP server.
- `test/manager-action.test.js` -- This test file checks that a manager action function refuses owner-only questions, refuses named actions, enforces a closed list of five actions, and records refusals, route errors, and successes in history.
- `test/marker-extraction.test.js` -- This test file checks that the concept-build and incident-amplification marker helpers inject, parse, strip, and cap their output correctly.
- `test/misdirected-reclassify.test.js` -- This Node.js test file checks that a function reclassifies misdirected parked task records, leaves timeout records unchanged, and makes no further changes on a second run.
- `test/missing-premise-resolver.test.js` -- A JavaScript test file that uses node:test and assert to check resolveMissingPremise, covering basename matching, zero and multiple matches, skipping .git, invalid inputs, and non-mutation of the task object.
- `test/mutation-test.js` -- Mutation-tests the grounding-check and Ollama 429-retry changes by breaking each rule and confirming the relevant tests fail.
- `test/name-sanitizer.test.js` -- Tests that verify the name sanitizer strips listed surnames from text and nested data, and that task log records contain no leaked surnames.
- `test/new-test-gate.test.js` -- A Node.js test file that checks a gate function, 'checkNewTestGate', which rejects code changes lacking a new test and allows docs-only changes or changes with new test names.
- `test/no-split-directive.test.js`
- `test/onboard-node.test.js` -- This JavaScript test file runs tests for an onboard-node module, checking token file creation, ssh command handling, registry address preservation, and failure cases for unknown or unreachable nodes.
- `test/one-shot-lane-entries.test.js` -- Tests that the one-shot lane entry reader maps JSON files in a directory to worker entries, skipping malformed or invalid ones and defaulting to a standard path.
- `test/orient-pass-record.test.js` -- Tests that verify runOrientPass records one model_calls row per orient-pass model call, and that skipped, failing, or id-less runs record nothing.
- `test/owner-gates.test.js` -- Tests that verify a blocked task escalated from needs-clarification is protected from owner-gate dismissal, even without recent history.
- `test/package-test-script.test.js`
- `test/partial-check-status.test.js` -- This file contains Node.js tests for a 'partialCheckStatus' function, checking that it returns pass, not-checked, fail, and never needs-work based on which required steps ran and failed.
- `test/pin-off-lane.test.js` -- Tests that a pinned task on an off cloud lane either switches the lane on or fails early with a clear reason, and that the lane-off error matches the worker script's regex.
- `test/planner-section-check.test.js` -- This file is a Node.js test suite with nine test cases that check whether a plan text contains a "## Principles" heading, covering case, whitespace, CRLF, and invalid input handling.
- `test/pool-claim-index.test.js` -- Node.js test suite verifying the pool claim index module's scan-tracking behavior: dirty flags, recorded signatures, and corrupt-state recovery.
- `test/prefilter-audit.test.js` -- Tests that a prefilter audit module records dismissed sync-IO findings to a JSONL sink and tracks per-rule counts, including error cases.
- `test/premise-cross-repo.test.js` -- This test file contains Node.js tests for a function called findInNamedProject, covering project-name matching, directory handling, and error cases using temporary directories.
- `test/prepareStackedBranch.notBlocked.test.js` -- Regression tests confirming a behind-master stacked branch isn't left blocked with the "stale point of master" error during 'prepareStackedBranch' (HUB1154).
- `test/price-refresh-agent.test.js` -- Tests the price-refresh agent's fake bridge for pacing, the 60-visit cap, challenge and not_connected handling, and result shape.
- `test/principles.test.js` -- Unit tests for the 'extractField' and 'loadPrinciples' functions in src/principles.js, checking that they correctly parse labeled fields from principle text blocks.
- `test/prompts-consumer-label.test.js` -- Tests that verify the prompt generators name the consumer project "questforge" rather than "agent-manager" and that consumerLabel trims its input.
- `test/provision-node.test.js`
- `test/question-fault.test.js` -- This test file contains Node.js tests for a 'holdOnFault' function, covering recording and appending question IDs by cause, handling a missing or throwing writer, and checking that the source module never calls 'questions.decide', requires 'fs', or uses 'writeFile' or 'process.env'.
- `test/quota-429-handling.test.js` -- Tests that verify quota and HTTP 429 responses from Ollama are classified as deferrals rather than failures, and that task failure counters and resume times are handled correctly.
- `test/reclaim-orphaned-drafts-borrowed.test.js` -- Tests for reclaiming orphaned draft tasks left in a worker's drafting folder, covering borrowed-tick and retired-lane cases and the CLI.
- `test/record-claim.test.js` -- This file is a Node.js test suite that checks a record-claim module's behavior for parsing owners, claiming records, handling live and dead owners, and takeover race conditions.
- `test/repo-apply-hold.test.js`
- `test/request-object-tokens.test.js` -- This test file checks that extractRequestObjectTokens pulls quoted phrases and camelCase identifiers out of request text, and that adhocNoChangesClaimProblem flags a named function missing from the repo as ungrounded-named-object.
- `test/requeue-attribution-cli.test.js` -- This test file checks that the requeue-attribution CLI prints a JSON result on valid input, fails with a clear error on a missing task file or invalid JSON, and cleans up its temp folders.
- `test/resolve-primary-dirs.test.js` -- Tests that verify 'resolvePrimaryDirs' in the grep-codebase tool rejects escaping, absolute, and dotdot paths while accepting valid subpaths of allowed directories.
- `test/retry-resolution.test.js`
- `test/run-cmd.test.js` -- This test file checks that the 'runCmd' helper in 'src/run-cmd.js' runs shell commands and reports their output, exit codes, working-directory failures, and timeouts (including killing the spawned process).
- `test/rx580-automation.test.js`
- `test/sdk-candidate-fulfillment-exports.test.js`
- `test/size-check-policy.test.js` -- Tests that decideSizeCheck returns run/skip decisions based on the AGENT_MANAGER_PRELIMINARY_DECOMPOSE flag, the model name's prefix (default claude-haiku, overridable by env), and empty or undefined models.
- `test/stub-host.test.js`
- `test/test-pinned-lane-off.js` -- Tests that verify the pinned-lane feature's behavior when turned off, covering task-state logging, meter handling, and gateway settling.
- `test/transcript-index-facts.test.js` -- This test file checks the helper functions in 'src/transcript-index-facts.js', which extract Feature Forge calls, queued tasks, repo file edits, design docs, and validated decisions from transcripts.
- `test/usage-headers.test.js` -- This test file checks that a usage-headers helper produces valid X-AM-Consumer, Task-Class, and Task-Id headers and that gateway-calling modules in src reference that helper, except for an explicit allowlist.
- `test/validate-resolution.test.js` -- Tests that verify a resolution verdict's 'yes' answers are grounded in literal quotes, hashes, and file:line references from the evidence pack.
- `test/verdict.test.js`
- `test/verification-gate-route.test.js` -- Tests for the verification gate route helpers, checking that gate summaries render failures correctly and that failure types are classified properly.
- `test/web-research.test.js` -- This acceptance test checks that the web-research lane answers a Node.js version question by logging real SearXNG search and web_fetch tool calls, skipping if Ollama or SearXNG isn't running.
- `test/wire-decomposed-blueprints.guard.test.js` -- Tests that verify the blueprint-wiring code correctly detects whether the Flask app is bound above the '__main__' guard and fails safely when it is not.
- `test/worker-child-cleanup.test.js` -- Tests that the killSurvivingDraftChild function terminates leftover local-draft.js child processes (including grandchildren) of a dead worker, and spares workers with fresh heartbeats.
<!-- wiki-index:end -->
