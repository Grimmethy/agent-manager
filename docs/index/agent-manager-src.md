# agent-manager: src/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## ab

- `src/ab-model-select.js` -- Picks one candidate model per task by hashing the taskId with MD5, so the same task always gets the same model.
- `src/ab-model-select.test.js` -- Unit tests for 'ab-model-select.js' checking that it returns null for fewer than two candidates and that it deterministically picks the same candidate for a given taskId.

## abandoned

- `src/abandoned-recheck.js` -- Code that rechecks abandoned done records, correcting or restoring them in a bounded, throttled pass after each reconcile sweep.
- `src/abandoned-recheck.test.js` -- This JavaScript test file checks a function that rechecks abandoned tasks, covering cases for superseded, discarded, and restored branch states, dry runs, and kill switches.

## acceptance

- `src/acceptance-command-gate.js` -- Runs a task-authored acceptance shell command, boxed and opt-in, after an adhoc patch is applied and before commit, blocking the apply if it fails.
- `src/acceptance-criteria-prompts.test.js` -- Node test file checking that plan prompts include behavioural-criteria rules and that the verdict prompt includes a naming-mismatch clause only when verification passed.
- `src/acceptance-criteria.guard.test.js` -- A Node.js test file that checks acceptance-criteria resolution, tagging of invented identifiers, and git-based name lookup, and it ends mid-test at a truncated line.
- `src/acceptance-criteria.js` -- The file is a JavaScript module that tags plan acceptance criteria containing backticked identifiers not found in the request, plan steps, or repo.
- `src/acceptance-criteria.test.js` -- This file is a Node.js test suite that checks acceptance-criteria resolution, whole-suite filtering, and scope-dropping rules for task plans and prompts.
- `src/acceptance-form-rules.json` -- A JSON object with two settings: maxLineChars set to 240 and maxLines set to 8.
- `src/acceptance-override.test.js` -- A Node.js test file that checks acceptance-criteria override behavior, verifying that a replaced criteria list is read from promptContext and appears in the task, reviewer prompt, plan prompt, and grounding text while the old criteria do not.

## accessible

- `src/accessible-roots.js` -- Resolves the accessible repository roots (agent-manager plus its enabled plugin repos) so the pipeline's code grounding searches the right files.
- `src/accessible-roots.test.js` -- Tests that verify how the accessible-roots module resolves which repository directories (the primary repo plus enabled plugin repos) an agent may read, using temporary fixtures.

## adhoc

- `src/adhoc-anchor-worktree.test.js` -- This Node.js test file checks that prepareAdhocWorktree succeeds when an anchor file exists and fails with a nonRetryable reason naming the path when it is missing.
- `src/adhoc-diff-sanity-defined-later.test.js` -- Tests that the ungrounded-named-object check skips names a task declares as defined by a later subtask, and still flags undeclared names.
- `src/adhoc-diff-sanity.declared-targets.test.js` -- Tests that check whether extractDeclaredTargets picks up real edit targets from task text (such as an "In '<path>', change..." clause) and ignores paths cited only as references.
- `src/adhoc-diff-sanity.js` -- This file is a JavaScript module that checks whether an adhoc task's produced diff is substantive, using five deterministic checks, and is used by three drafting tiers.
- `src/adhoc-diff-sanity.test.js` -- This is a Node.js test file that uses node:test and assert to check the behavior of functions in ./adhoc-diff-sanity.js, covering docs-only diff detection, changed-file parsing, and stubbing of ./arch-import-fetch.js.
- `src/adhoc-mechanical-prechecks.js` -- This file is a pure, model-free gate that runs deterministic adhoc review pre-checks on a task's implement response, using fact-checker flags and forbidden-path classifiers to decide whether the draft passes.
- `src/adhoc-mechanical-prechecks.test.js` -- Unit tests for computeMechanicalPreChecks, checking that its file, ID, and cost-claim validations produce the expected pass or fail flags.
- `src/adhoc-root-check.js` -- Checks that a worktree contains each relative anchor path via synchronous existence tests, returning a non-retryable failure listing any missing anchors.
- `src/adhoc-root-check.test.js` -- This file contains three Node.js tests for an 'assertOwnsPlan' function, covering missing anchor paths, all anchors present, and empty or absent anchor lists.
- `src/adhoc-staleness-flag.js` -- A JavaScript module that stamps a stalenessFlag on stale blocked, needs-clarification, and coordinating tasks, never moving or deleting them.
- `src/adhoc-staleness-flag.test.js` -- Tests for the adhoc staleness-flag module, covering how stale tasks are classified and how the sweep stamps flags on pipeline task files.

## advisory

- `src/advisory-null-outcome.js` -- Deterministically recognises well-formed "nothing found" outcomes from the advisory report sources (debrief, forensics, health audit, capability debrief), so honest nulls are approved instead of rejected or fabricated into findings.
- `src/advisory-null-outcome.test.js` -- Unit tests for a classifier that detects "null outcome" verdicts (such as NO CLEAR ROOT CAUSE, FALSE POSITIVE, and NO CONFIDENT INEFFICIENCY) in pipeline forensics, health-audit, and debrief reports, and rejects look-alike text.

## agentic

- `src/agentic-draft-common.js` -- The file is a JavaScript module of provider-agnostic helpers for an agentic implement pass, covering RESOLUTION sentinel parsing, decompose and needs-human-decision handling, and diff capture, run in an isolated git worktree.
- `src/agentic-draft-common.test.js` -- A Node.js test file that checks the agentic-draft helper functions, including groundedOnlyBlock, parseSubTaskProposals, askBackAllowed, and buildChoiceNote, using node:test and assert.
- `src/agentic-draft-validate.js` -- Validates agentic sub-task drafts (JSON arrays with title and rawText) and checks that the drafts cover required deliverables, with no I/O or model calls.
- `src/agentic-draft-validate.test.js` -- Unit tests for a validator that checks sub-task drafts are well-formed JSON arrays with title and rawText fields, and that they cover the browser and probe deliverables.

## already

- `src/already-exists-check.js` -- JavaScript check that closes tasks whose create-target files already exist on the base branch, in off, dry-run or on mode.
- `src/already-exists-check.mode.test.js` -- Unit tests for the 'mode()' function in 'already-exists-check.js', checking that the AGENT_MANAGER_CLOSE_EXISTING environment variable defaults to dry-run, accepts trimmed and lowercased on/off/dry-run values, and throws on unrecognised input.
- `src/already-exists-check.test.js` -- This test file checks whether a task's create-target files already exist on the origin/main or origin/master base branch, covering mode settings, target parsing, git error handling, and related behaviors.

## anthropic

- `src/anthropic-pricing.js` -- This JavaScript module estimates what Anthropic API per-token pricing would have cost for local Ollama calls, using per-model rate tables, cache multipliers, and token counts.
- `src/anthropic-pricing.test.js` -- This file is a Node.js test suite that checks estimated API cost calculations in anthropic-pricing.js across several Claude models, cache types, and token counts.

## apply

- `src/apply-adhoc-diff-anchor.test.js` -- A JavaScript test file that checks queueSubTasks writes a string anchor for pieces with a code span and no anchor or line for pieces without one.
- `src/apply-adhoc-diff.folds.test.js` -- This file is a Node.js test script containing regression tests that check how queueSubTasks folds a tests-only piece into a kept code piece and how the history logs the dropped proposal.
- `src/apply-adhoc-diff.js` -- JavaScript code defining a custom apply function that lands a precomputed unified diff, skipping it when the diff is empty.
- `src/apply-adhoc-diff.overlap.test.js` -- This file contains two Node.js tests for 'queueSubTasks': one checking that queuing a task with the same file and route as an open hub piece produces an overlap warning naming that hub, and one checking that queuing with no 'queue/coordinating' directory succeeds with no warnings.
- `src/apply-adhoc-diff.restore.test.js` -- Tests for the restoreFilesAfterFailedApply helper, checking that failed patch applies remove stray created files and restore modified tracked files to HEAD in temp git repos.
- `src/apply-adhoc-diff.test.js` -- Unit tests for applyAdhocDiff in apply-adhoc-diff.js, run against throwaway git repos, covering applying real diffs, skipped and emptyDiff cases, and decompose parents.
- `src/apply-branch-prep-route.js` -- Chooses and prepares the git branch for each task apply, with the default stacked-or-normal branch logic overridable through a single swap point.
- `src/apply-branch-prep-route.test.js` -- Unit tests for the apply-branch-prep route, checking how branches are prepared (reset to main, stacked branches, targetVersion SHA handling) before applying a task.
- `src/apply-checkpoint.js` -- Provides checkpoint helpers that record pending file writes atomically before a dirty-apply, so an interrupted write can be detected and recovered.
- `src/apply-commit-guard.test.js` -- Test file that checks the apply step commits only the files in the reviewed diff, guarding against stray staged or untracked files leaking into pushed branches.
- `src/apply-default-mode.test.js` -- This Node.js test file checks that the apply step defaults to 'dedicated' mode, uses 'in-place' only when AGENT_MANAGER_APPLY_MODE is set to it, and verifies the live clone's state in each case.
- `src/apply-empty-diff.test.js` -- Tests that verify empty-diff handling for adhoc drafts in apply-task.js, ensuring implemented drafts return needs-clarification without abandoning the branch or closing the brain dump entry.
- `src/apply-group-a-brain-dump-registry.test.js` -- This file contains Node.js tests that check the strict and lenient readers of a project registry JSON file for valid, missing, malformed, non-array, and directory-path cases.
- `src/apply-group-a-brain-dump-stages.test.js` -- This file contains golden tests that pin the outcomes of the 'applyBrainDumpSort' function (split into stages under HUB0085) by exercising its public entry point, so the behavior stays the same before and after the refactor.
- `src/apply-group-a-brain-dump.js` -- This JavaScript module imports helpers and provides functions that read a project registry, validate classifier-reported duplicate matches against a candidate title list, and process brain-dump entries.
- `src/apply-group-a-brain-dump.test.js` -- Regression tests pinning the non-success "stale" return shape and no-side-effect behavior of applyBrainDumpSort when a brain-dump entry changed after its sort task was drafted.
- `src/apply-group-a-report-appenders.js` -- Helper module that holds the formatting and parsing logic for writing project-search and deep-dive findings into index and coverage files, split out of src/apply-group-a.js.
- `src/apply-group-a.js` -- Deterministic writers that save already-reviewed Group A task outputs (vault notes, index entries, report appends) to disk without an LLM in the apply step.
- `src/apply-group-a.test.js` -- Unit tests for the arch_discovery candidate appender in apply-group-a.js, including round-trip checks against the real task-sources.js consumer.
- `src/apply-group-b.js` -- Applies grammar-constrained JSON code changes (create, edit, delete) to repo files deterministically, with exact-match safety checks and automatic rollback on failure.
- `src/apply-group-b.test.js` -- Unit tests for 'applyGroupB', checking that file creates, edits, and deletes are applied correctly and rolled back in full when a later item in a batch fails.
- `src/apply-main-remote-unreachable.test.js` -- Tests that verify the apply-to-main step handles "Could not resolve host" remote-unreachable failures as retryable transient errors, without touching the network.
- `src/apply-manual-judgments.js` -- Backfills manual judge grades onto saved benchmark responses and recomputes their run summaries when the automated judge could not run.
- `src/apply-order.js` -- The file is a JavaScript module that orders file paths so critical files come first, keeping the input order otherwise, with a CLI and a checker built on src/critical-state.js.
- `src/apply-outcome-classifiers.js` -- Classifies apply outcomes that the normal disposition branches leave uncategorised, starting with an ordered rule array that files advisory reports and defaults others to a 'noop' stage.
- `src/apply-outcome-classifiers.test.js` -- A test file that checks classifyApplyOutcome's rule routing, the noop fallback, and advisory reports being classified as filed.
- `src/apply-push-rejected.js` -- Classifies a rejected non-fast-forward push so it asks for human confirmation instead of retrying indefinitely, while keeping network failures as retryable pending pushes.
- `src/apply-push-rejected.test.js` -- Tests that a rejected non-fast-forward push is flagged for a person rather than retried, while network or server failures still retry.
- `src/apply-recovery-temp-glob.test.js` -- Test that checks checkDirtyState removes leftover '.candidate-<id>-temp' files while keeping final candidate files and unrelated temp files.
- `src/apply-recovery.js` -- Recovers interrupted apply operations by deleting leftover temp files and committing or quarantining staged candidate JSON files in an output directory.
- `src/apply-retry-check-infra-regex.test.js` -- Tests that the isInfraApplyFailure function correctly separates git pathspec infrastructure errors from ordinary draft-failure messages in apply-retry checks.
- `src/apply-retry-check-network.test.js` -- Tests that git network failures during the apply stage release the approved task to re-apply without redrafting or burning a retry, while other apply failures are unchanged.
- `src/apply-retry-check.js` -- Retries a task that failed to apply its diff (a git-apply failure, not a review rejection) by requeuing it for a fresh redraft, capped at two attempts, while skipping retries for failures a redraft cannot fix.
- `src/apply-retry-check.test.js` -- Unit tests for applyRetryCheck(), which requeues apply-failed blocked tasks under a retry cap and checks its error handling.
- `src/apply-retry-lock.test.js` -- Regression tests confirming that git ref-lock and network apply failures on approved records re-apply the approved draft without consuming its retry budget, capped by APPLY_NETWORK_MAX_RELEASES, while non-infrastructure failures still trigger a redraft.
- `src/apply-stderr-filter.js` -- Filters git housekeeping notices such as auto-gc messages out of apply stderr, so the real error is stored as blockedReason.
- `src/apply-stderr-filter.test.js` -- Tests that verify the apply-stderr filter drops git auto-pack notices and keeps real error lines or exit-code messages.
- `src/apply-target-hint.js` -- Adds a clear "HINT" error message to failed adhoc diff applies, naming the other registered project whose repo holds the diff's files and pointing to that project's approved queue.
- `src/apply-target-hint.test.js` -- Tests that verify a failed adhoc diff apply names the other registered project the diff belongs to, using real git repos and a fixture registry.
- `src/apply-task-empty-diff.test.js` -- Unit tests verifying that applyTask holds stacked hub child tasks with empty diffs for human clarification, while non-stacked empty-diff tasks still succeed.
- `src/apply-task.js` -- Deterministically applies approved task changes to files, then handles the git branch, commit, and push sequence without involving an LLM.
- `src/apply-task.test.js` -- This file is a Node.js unit test suite for apply-task.js git sequencing, using a fake git runner, stubbed task-source registrations, and environment setup that forces AGENT_MANAGER_REPO_ROOT to a temp directory.
- `src/apply-workdir.js` -- The file defines helpers that choose and prepare a separate git working copy for apply operations, defaulting to a dedicated clone unless the in-place mode or an explicit repo-root override is set.
- `src/apply-workdir.test.js` -- A Node.js test file that uses node:test and git fixtures to check how resolveApplyWorkdir and prepareApplyWorkdir choose and prepare an apply directory in in-place, dedicated, and explicit-override modes.
- `src/apply-worker.js` -- Entry point that runs a candidate-based apply task by first recovering any dirty state, then atomically writing and committing the candidate document.

## arch

- `src/arch-discovery-structcheck.js` -- Checks the structure of an arch_discovery implement response, rejecting meta-commentary or refusals, and tracks repeated structural failures per community so they stop being re-selected.
- `src/arch-discovery-structcheck.test.js` -- Unit tests for the arch-discovery-structcheck module, covering checkStructure's handling of empty, malformed, and fluent-refusal responses that slipped past review.
- `src/arch-import-fetch.js` -- Harness-side search executor for the arch_import task source that runs local grep queries across the agent-manager repo and any extra plugin repos, returning capped hits and file contents to the implement pass.
- `src/arch-import-fetch.test.js` -- A Node.js test file that checks the arch-import-fetch script handles single-string and array query inputs correctly, including multi-repo 'fetchForQueries' behavior.

## atomic

- `src/atomic-apply-commit.js` -- A JavaScript module that atomically writes a candidate JSON file via temp-file rename, stages it with git, commits it, and cleans up on failure.
- `src/atomic-apply-commit.test.js` -- A Node test file checking that writeCandidateDoc leaves no candidate or temp files after git add or commit failures.
- `src/atomic-write.js` -- Writes a file atomically via a temp file, fsync, and rename, so a crash mid-write can't leave a truncated file.

## attempt

- `src/attempt-blocker.js` -- JavaScript module exporting 'classifyBlocker' (categorizes stop text as layout-mismatch, missing-data-source, unresolved-design, or other, and finds a conflicting criterion) and 'attemptFingerprint' (computes a sha256 hex hash of spec text and repo head, or random bytes when head is null).
- `src/attempt-stop-reason.js` -- Exports 'mapAttemptStopReason', which maps a model attempt's done reason and content to a specific stop-reason string, returning 'unmapped-<value>' for unrecognised reasons.

## auto

- `src/auto-confirm-review.js` -- Auto-confirm review sweep that uses small LLM majority votes to decide whether held tasks in queue/awaiting-confirm/ get confirmed, denied, or left for a human.
- `src/auto-confirm-review.test.js` -- Tests for the auto-confirm review gate, checking that pipeline forensics and debrief reports are confirmed, denied, or escalated correctly based on majority votes.

## base

- `src/base-ref-sha.js` -- Reads the origin/<mainBranch> commit SHA directly from a repo's .git directory (loose ref or packed-refs), returning null on failure.
- `src/base-ref-sha.test.js` -- Tests that verify the 'readBaseSha' function reads a git base branch's commit SHA from loose refs or packed-refs, handling malformed, missing, and unreadable cases.

## batch

- `src/batch-write-bypass-audit.js` -- Audits JavaScript source files for per-item database or storage writes inside loops that should use a batch API, dismissing only sites with positive proof of no enclosing loop.
- `src/batch-write-bypass-audit.test.js` -- Tests that verify a batch-write audit tool correctly flags database inserts inside loops and dismisses single writes outside loops.

## blocked

- `src/blocked-cluster-sweep.js` -- A Node.js script that scans blocked pipeline tasks, groups them by normalized blockedReason text to find large clusters, and files side-findings for new or growing ones.
- `src/blocked-cluster-sweep.test.js` -- Tests for the blocked-cluster sweep, which groups near-identical blocked-task reasons, decides when to report them, and files side-findings.
- `src/blocked-draft-check.js` -- The file defines a read-only checker that re-runs the test files covering a blocked draft diff, inside a bwrap sandbox, against both the draft and the clean base, and reports which failures the draft caused.
- `src/blocked-drain.js` -- Auto-requeues currently stuck blocked or needs-clarification tasks sharing a fix's failure signature once that fix is confirmed and applied, capping zero-hit requeues.
- `src/blocked-drain.test.js` -- Tests that verify the blocked-task drain function requeues only matching blocked tasks to pending, skipping reviewInconclusive tasks, existing pending entries, and malformed files.
- `src/blocked-retry-trigger.js` -- A Node.js module whose comments describe a per-project drain for blocked-task retries, with fs.watch events and a CLI.
- `src/blocked-retry-trigger.test.js` -- This is a Node.js test file, using node:test and assert, that checks a drain function and an fsWatchWaiter function for retrying tasks in each project's queue/blocked directory.
- `src/blocked-task-classifiers-signature.test.js` -- Tests that verify blocked-task classifiers produce source::category signatures for recognized tasks and return null for unrecognized or uncategorized ones.
- `src/blocked-task-classifiers.js` -- The file is a registry of ordered, first-match fault-side classifiers that label whether a blocked task's failure came from the model, harness, or environment, and so whether retrying could help.
- `src/blocked-task-classifiers.test.js` -- Unit tests for the blocked-task classifiers, checking how blocked agent tasks are categorized, their fault side and retryability, and the ungrounded-path message wording.

## brain

- `src/brain-dump-existing-work.js` -- Checks whether a brain-dump entry's work already exists as a task in the queue, across live and archived folders, so brain_dump_sort won't queue duplicates.
- `src/brain-dump-existing-work.test.js` -- Tests that the brain-dump pipeline's "is this entry's work already a task?" check correctly finds, links, and ignores existing tasks, to prevent duplicate queuing.
- `src/brain-dump-premise-resolver.js` -- The file is a Node.js module that maps a brain-dump entry's intent to existing repo paths and checks drafted targets against the filesystem.
- `src/brain-dump-reconcile-open-fallback.test.js` -- This test file checks that the brain-dump reconcile sweep reads the done folders directly when openFinishedRecords throws FINISHED_RECORDS_OPEN, logs the run id, and rethrows any other open error unchanged.
- `src/brain-dump-reconcile-sweep.js` -- The file is a Node.js sweep script that runs a brain-dump reconcile from a watchdog tick, builds an O(n+m) index of queue task files via finished-records.js, and is controlled by an AGENT_MANAGER_BRAIN_DUMP_RECONCILE environment variable.
- `src/brain-dump-reconcile-sweep.test.js` -- Node test file checking a brain-dump reconcile sweep's modes, state saving, rerun triggers, and error retries with injected fakes.
- `src/brain-dump-reconcile.js` -- Reconciles brain-dump entries against existing tasks and the target repo, marking them actioned or possibly-resolved.
- `src/brain-dump-reconcile.test.js` -- Unit tests for the brain-dump reconciliation module, covering five scenarios where queued tasks close or update captured entries, run against isolated temp directories.
- `src/brain-dump-relevance-precheck.js` -- Pure relevance pre-check that decides whether a brain-dump entry merits a model pass, using identifier bypass, term tokenizing, and an injected search function that fails open.
- `src/brain-dump-resolution-check.js` -- This JavaScript module selects brain-dump entries for resolution checks against the master branch, using git commit history and a task-queue presence check, and then returns the next task to run.
- `src/brain-dump-resolution-check.test.js` -- This file contains Node.js tests for a parseVerdictResponse function, checking that it accepts yes, no, and unclear verdict tokens, rejects other values as unclear, and falls back to unclear for non-JSON output.
- `src/brain-dump-sort-classify.js` -- Classifies and validates brain-dump notes for the brain_dump_sort source, parsing the model's JSON output into filing paths, tags, and flags.
- `src/brain-dump-sort-classify.test.js` -- Unit tests for the brain-dump sorting classifier, checking how it parses results, validates second-brain folder paths, and assigns project labels.
- `src/brain-dump-target-check.js` -- A JavaScript module that runs a deterministic pre-queue check on brain-dump entries, flagging them as suspect when cited repo paths are all missing, cite archive/ code, or use hub-sequencing phrasings.
- `src/brain-dump-target-check.test.js` -- Unit tests for the deterministic brain-dump target check, which flags entries whose cited file paths are missing or under archive/ and checks the kill switch.

## branch

- `src/branch-check-harness.js` -- Shared test harnesses that detect a project's marker files, pick which existing tests cover a branch's changed code, and build the commands that run them.
- `src/branch-check-harness.test.js` -- Tests for branch-check-harness.js, checking which tests cover a branch change and the commands that run them, using real temp directories and git repos.
- `src/branch-check-runner.js` -- Runs an unmerged git branch in a temporary scratch worktree, applies static scans and the first matching test harness, and returns a plain evidence object of what was and wasn't run.
- `src/branch-check-runner.test.js` -- Tests for branch-check-runner.js, which checks branches in real temporary git repositories for docs-only changes, worktree cleanup, and related static scans.
- `src/branch-check-store.js` -- Stores branch-check results in a temporary, expiring JSON file per repository and commit so they persist across chat turns.
- `src/branch-check-store.test.js` -- Tests for a RAM-first, six-hour-expiring store of branch-check results, covering round-trips, invalid or stale files, unwritable directories, and tmpfs fallback.
- `src/branch-conflict-readmit-memory.test.js` -- A JavaScript test file that uses Node's test runner to check a branch-conflict sweep's requeue behaviour, including cases where task records are removed, changed, or marked humanQueued during the run.
- `src/branch-conflict-readmit-open-fallback.test.js` -- This test file checks that when the finished-records index fails to open with a FINISHED_RECORDS_OPEN error, the sweep reads the done folder directly and logs the run id, and that any other read error propagates unchanged.
- `src/branch-conflict-readmit-sweep.js` -- A Node.js watchdog script that re-admits a single-task agent/* branch for redraft when main has moved and the branch no longer merges, governed by a dry-run/on/off mode setting.
- `src/branch-conflict-readmit-sweep.test.js` -- This test file checks that a branch-conflict sweep leaves non-conflicting branches alone and, for conflicting ones, records state, waits a settling period, then requeues the task with a main-moved priority verdict.
- `src/branch-defect-readmit-sweep.js` -- This Node.js script is a watchdog sweep that requeues an agent/* branch for one redraft when a current chat, manual, or worker verdict of needs-work names defects in it, with a dry-run default and a queue-events journal.
- `src/branch-defect-readmit-sweep.test.js` -- A Node.js test file that sets up temporary git repositories and tests a branch-defect readmit sweep that requeues tasks with needs-work verdicts after a settling period.
- `src/branch-liveness-check.js` -- A Node.js CLI guard that checks whether a git branch still exists locally, on origin, or as merged work, so queued work isn't lost.
- `src/branch-liveness-check.test.js` -- Tests the branch-liveness-check.js CLI end to end by running it against throwaway git repos and checking its exit codes and JSON output.
- `src/branch-relay-cli.js` -- CLI that relays a package's branch from the node intake to a repo, validating the package first and printing a JSON result with exit codes.
- `src/branch-relay-cli.test.js` -- This test file checks that the branch-relay CLI correctly relays stored review packages to a node URL, handles failures and usage errors with the right exit codes, and performs an end-to-end git push to a bare origin.
- `src/branch-relay.js` -- Relays a branch built on a LAN node into origin by fetching it, checking its sha, pushing it to GitHub, and verifying the push.
- `src/branch-relay.test.js` -- Tests that verify a helper which relays a git branch from a node repo to an origin remote, covering refusals for bad branch names, URLs, and SHAs, fetch and push failures, and the cleanup of temporary refs.
- `src/branch-removal-ledger.js` -- Appends a JSON record to a per-pipeline ledger each time an agent branch is deleted, so the reason is kept for later reconciliation.
- `src/branch-removal-ledger.test.js` -- Tests that verify a branch-removal ledger records, reads back, and skips bad input or corrupt lines without throwing.
- `src/branch-retention-gate.js` -- Classifies a task's git branch as merged, unmerged, or unknown via a read-only master-ancestor check, to decide whether its work can be safely discarded at the done stage.

## candidate

- `src/candidate-docs-snippet-fence.test.js` -- Tests that verify renderCandidateSection widens the markdown code fence around snippets containing backtick runs, and that snippetMismatch reads the widened fence.
- `src/candidate-docs.js` -- Shared AC-NNN candidate-doc primitives that parse implement-pass output into candidate objects, derive the next AC id, and append to Docs candidate files.
- `src/candidate-docs.test.js` -- Unit tests for the candidate-docs.js parse, next-id, and append primitives, checking the apply-group-a.js re-exports and the Split-Depth and Depends-On handling.
- `src/candidate-path-grounding.js` -- Shared helper that turns a candidate's 'Files:' line into a deterministic check, flagging only paths that resolve nowhere in the repo as fabricated so they skip blind retries.
- `src/candidate-path-grounding.preflight.test.js` -- Tests that verify a path-grounding helper, checkCitedPaths, correctly detects cited file paths that don't exist, including absolute paths.
- `src/candidate-path-grounding.test.js` -- This test file checks that the candidate-path grounding module correctly flags only fabricated file paths and symbols cited in work-unit "Files:" lines, including regression cases for parenthetical function-list annotations.
- `src/candidate-premise-check.js` -- This file is a generic premise-verification module that deterministically checks whether a candidate-fulfillment draft's claims about the codebase are true, falling back to a cheap model, before an implementation pass runs.
- `src/candidate-premise-check.test.js` -- This test file checks that the candidate-premise checker flags proposals that claim an existing symbol or gate which doesn't appear in the fetched source, while not flagging newly introduced symbols.
- `src/candidate-size-gate.js` -- Blocks triage candidate drafts that exceed the fulfillment size limit (minus margin) before they're appended, so oversize candidates can be redrafted shorter.
- `src/candidate-size-gate.test.js` -- Node.js unit tests for the candidate size gate (ADR-0023 slice S1), checking that oversized candidate write-ups are rejected at the 3900-character limit.
- `src/candidate-split-hub-route.js` -- Provides a swap point where a plugin registers the function that turns a hub-routed candidate split into a coordinator hub, with a getter and a setter that can be reset to unregistered.

## candidates

- `src/candidates-doc-merge.js` -- Merges the pipeline's auto-generated "AC-N" candidate docs structurally in 3-way merges, resolving same-slot ID collisions and propagating deletions that git's line-based merge would mishandle.
- `src/candidates-doc-merge.test.js` -- This file contains unit tests for 'mergeCandidatesDoc()', a structural three-way merge for 'Docs/*_CANDIDATES.md' files that keeps independently added candidates from colliding and propagates deletions.

## capability

- `src/capability-debrief-bundle.js` -- This file builds deterministic evidence bundles for a debrief: it clusters repeated small-lane failures in the capability ledger and assembles the supporting evidence for one cluster, without making model calls or filing reports.
- `src/capability-debrief-bundle.test.js` -- This test file checks that the capability debrief bundle clusters repeated small-model failures by source, model, and signature, builds the evidence text, and tracks which clusters are already debriefed.
- `src/capability-ledger.js` -- Logs each draft attempt's source, model, outcome, and timing, then builds per-source, per-model success scorecards to guide routing decisions.
- `src/capability-ledger.test.js` -- Unit tests for the capability ledger, checking model-size parsing, outcome classification, scorecard statistics, and recording and reading attempt records.
- `src/capability-routing.js` -- This JavaScript module implements capability routing decisions for lanes, including a reservation grace period, scorecard-based qualification, and probing of unproven lanes, with shadow mode as the default.
- `src/capability-routing.test.js` -- It is a Node.js test suite that checks the capability-routing module's gating, reservation, escalation, and probe-selection logic.

## chain

- `src/chain-custody-legacy-sweep.js` -- A JavaScript module that sweeps a pipeline's queue directory, groups stranded records into cases, passes each to an injected handoff function, and watches a rules file for changes.
- `src/chain-custody-legacy-sweep.test.js` -- This Node.js test file checks runLegacySweep for hand-off failures, invalid JSON, level classification, skipped folders, and result keys.
- `src/chain-cut-at-queue.js` -- Plans an ordered list of steps for a newly queued task using a local model, falling back to a failure flag and log entry if planning fails.
- `src/chain-cut-at-queue.test.js` -- Tests that verify planChainAtQueue splits a queued task into a chain of steps and handles planner failures, invalid output, and busy-model cases.
- `src/chain.js` -- This JavaScript module reads a chain-of-command table from src/chain.json and provides functions to find the next holder, route questions, check owner-only kinds, and verify manager lines.
- `src/chain.json` -- A JSON file mapping managers and reporting chains (such as developer to dev-manager, and ceo to owner), plus a noManager value, a top value of "owner", and a list of ownerOnlyKinds.
- `src/chain.test.js` -- A Node.js test file that checks a role-based escalation chain (cletus, developer, dev-manager, ceo, owner) and owner-only decision kinds, loading its data from chain.js.

## chat

- `src/chat-bash-shape.js` -- Classifies run_bash command strings into advisory shapes (read, write-attempt, network, background) for chat_status and audit reporting, without blocking anything.
- `src/chat-branch-check.js` -- A Node.js module exposing the chat's 'check_branch' tool, which runs an unmerged branch's covering tests in a scratch copy and stores the result.
- `src/chat-branch-check.test.js` -- Tests for the check_branch chat tool, verifying that a listed branch is checked at its reported head, the base ref and project selection are correct, and errors and store failures are handled.
- `src/chat-branch-verdict.js` -- Two chat tools that let the assistant list unmerged branches and record merge, needs-work, or discard verdicts by relaying requests to the dashboard's HTTP routes, which enforce the rules.
- `src/chat-branch-verdict.test.js` -- This Node.js test file checks that the branch-verdict tools list unverified branches and record merge verdicts correctly against a fake dashboard.
- `src/chat-card.js` -- Picks which GPU card a chat turn runs on, moving to a free lane if the Forge has the default card leased.
- `src/chat-card.test.js` -- Unit tests for the chat-card lane selection logic, covering GPU card choice, held-card fallback, and the GPU broker URL resolution.
- `src/chat-command-allowlist.js` -- Defines the chat's owner-approved command allowlist and the proposal logic that checks exact commands against it before recording a proposal for the owner to confirm.
- `src/chat-command-allowlist.test.js` -- Tests for the chat command proposal feature, checking that allowlist loading, command matching, and proposal handling refuse unapproved repos and commands and never run anything.
- `src/chat-github-tools.test.js` -- Tests that verify the six read-only GitHub tools are exposed only to chat (not pipeline workers), wired to correct handlers, and correctly disabled by the AGENT_MANAGER_CHAT_GITHUB=off setting.
- `src/chat-projects.js` -- This JavaScript module reads a projects.json registry to list projects, resolve a project by label or root path, and match text to a single project.
- `src/chat-projects.test.js` -- A Node.js test file that uses node:test and assert to check the chat-projects module's listProjects, resolveProject, projectForText, and baseBranchFor functions against temporary registry fixtures.
- `src/chat-queue-project.test.js` -- Tests that check the queue_reviewed_task tool routes tasks to the correct project's queue and refuses tasks aimed at the wrong project.
- `src/chat-task-project.test.js` -- Tests that the chat task tools route read, search, and unstick operations to the correct project's pipeline queue, including the "all" search and unknown-project errors.
- `src/chat-task-requeue.js` -- Node.js helper module with four task-unstick primitives that port Flask requeue routes, each returning ok/error results instead of throwing.
- `src/chat-task-requeue.test.js` -- This file is a Node.js test suite containing tests for requeuing blocked tasks, sibling-branch checks, and answering clarification requests in a task queue, with the text cut off partway through the answerNeedsClarification tests.

## cited

- `src/cited-file-on-hub.js` -- Reports whether a file cited by a stacked decompose sub-task exists on its hub branch, falling back to false on any error.
- `src/cited-path-verifier.js` -- A JavaScript module that classifies cited file paths into found, create, onDisk, and unverified buckets, and builds a blocked message listing unverified paths.

## claim

- `src/claim-repeat-guard.js` -- The file is a Node.js module that counts repeated task claims within a time window and moves a looping task to queue/blocked once a configurable limit is reached.
- `src/claim-repeat-guard.test.js` -- A JavaScript test file that sets up temp pipeline directories and checks a claim-repeat guard's trip threshold, window, env-based limits, blocked-task records, notices, and CLI exit codes.

## claude

- `src/claude-client.js` -- This Node.js module wraps the 'claude' CLI's non-interactive mode, enforcing subscription OAuth billing by requiring CLAUDE_CODE_OAUTH_TOKEN and stripping API key variables from the child process environment.
- `src/claude-client.shapes.confirmation.json` -- Records a confirmation that src/claude-client.js was reviewed, documenting its 'call' retry wrapper and a 'majorityVote' function mirrored from local-client.js.
- `src/claude-client.test.js` -- This file is a Node.js unit test suite for claude-client.js that mocks child_process.execFileSync and checks its subprocess invocation, auth guard, JSON parsing, and environment handling.

## client

- `src/client-silence.js` -- Defines the silence timeout, a per-client setting that cuts off a model endpoint only after it stops sending bytes, with env overrides and a 240-second default.
- `src/client-silence.test.js` -- Tests that the client silence timeout setting, its 240-second default, and its override environment variables work correctly against a local stub HTTP server.

## cloud

- `src/cloud-dial.js` -- Defines the cloud-agent dial, a global state file and CLI that caps how many cloud lanes may run, with no upper bound.
- `src/cloud-dial.test.js` -- This test file checks that the cloud-dial feature orders cloud worker lanes naturally, turns lanes off by rank against a count, and fails open on bad state.
- `src/cloud-pass-cap.amended.test.js` -- This file contains three node:test cases, using fixed timestamps, that check how amended history entries reset the cloud pass count for overCap and latestFreshStart in cloud-pass-cap.js.
- `src/cloud-pass-cap.js` -- This JavaScript module computes a cloud lane's implement-pass cap for tasks, using an environment variable setting, the latest fresh-start reset, and a count of implement passes.
- `src/cloud-pass-cap.latest-fresh-start.test.js` -- This file is a Node.js test suite that checks the exports and behavior of 'latestFreshStart' in 'cloud-pass-cap.js', including ignoring bulk cause-fixed notes and returning the newer fresh-stage timestamp.
- `src/cloud-pass-cap.test.js` -- This file is a Node.js test suite that checks a pass-cap setting, counting implement passes, and fresh-start resets for cloud and local lanes.
- `src/cloud-plan-limit.js` -- Probes a cloud-providers gateway's /health endpoint to decide whether its plan limit is reached, so cloud lanes can skip claiming tasks and release leases.
- `src/cloud-plan-limit.test.js` -- Unit tests for the cloud plan-limit probe, checking that it reports a limit only on an HTTP 200 response with a valid future planLimit and fails open otherwise.

## codebase

- `src/codebase-map-check.js` -- Node.js script that checks a repo's codebase map for missing cited files, bad line ranges, undefined symbol anchors, and unresolved links.
- `src/codebase-map-check.test.js` -- This file is a Node.js test suite for a codebase-map checker, covering map freshness, missing files, drifted symbols, overruns, wikilink checks, and shorthand rules.
- `src/codebase-map-freshness.test.js` -- Checks that the codebase map doc's cited files, symbol anchors, and line ranges still exist and stay within a ratcheted overrun ceiling.
- `src/codebase-map-grounding.js` -- Matches a task's text against the file paths cited in a codebase map document and returns the most relevant ones.

## command

- `src/command-supervise.js` -- A Node.js script that runs one command, kills it with SIGKILL and exits 124 if it produces no output and no I/O across one time window, otherwise passing through its status and output.
- `src/command-supervise.test.js` -- The file is a Node.js test suite that checks a stuck-only supervisor for drafting run_bash commands, verifying which process activity keeps a command running and which ends it as stuck.

## concept

- `src/concept-build-marker.js` -- Defines the CONCEPT-BUILD marker: the prompt instruction asking a model to self-report whether a concept-tied task was built from scratch or adapted, plus the parser that reads that report.
- `src/concept-state.js` -- Defines the stable concept status set and pure functions that determine concept status transitions for research and build-tally events.
- `src/concept-tally-backfill.js` -- Deterministically backfills build-tally links by scanning shipped tasks for exact, case-insensitive mentions of tracked concept names, bounded per call and remembering checked task IDs.
- `src/concept-tally-backfill.test.js` -- Tests for the concept-tally backfill, checking that it links matching completed tasks exactly once, skips already-seen tasks, scans archive folders, and respects its time budget.

## concepts

- `src/concepts-store.js` -- Provides a JSON-file-backed load/save store for the concept registry (concepts.json), separate from the concept logic in concepts.js.
- `src/concepts.js` -- Defines a concept registry module that tracks named research topics, their status, and built-from-scratch versus adapted-resource tallies.
- `src/concepts.test.js` -- Tests for the concepts module, covering loading, creating, and updating concept records, including edge cases like corrupt files and idempotent creation.

## concern

- `src/concern-handler.js` -- The file is a Node.js module that runs a CEO worker to decide the fate of a concern by making one model call, parsing its JSON decision, and applying it, with a helper for handing concerns to role workers.
- `src/concern-handler.test.js` -- A Node.js test file that checks a concern handler, where a CEO model call decides a concern's action (hand, note, refile, or drop), hands work to a role worker, and records waiting or failed states.
- `src/concern-roles.json` -- A JSON array of 16 concern-role objects, each with an id, a label, and most with a hex colour, where "conversational" is marked chatsOnly.
- `src/concern.js` -- Defines CEO concern records, queue items to split or hand to a role; this file alone writes their state.
- `src/concern.test.js` -- This file is a Node.js test suite that checks a concern-filing module's behavior, including filing, handing off, refiling, noting, asking, and breaking concerns into pieces, but the text is cut off mid-test.

## config

- `src/config.js` -- The file is a JavaScript config module that resolves env-var-driven settings, such as REPO_ROOT and graph and coverage file paths, for a pipeline package.
- `src/config.test.js` -- Unit tests for config.js's graph and community-coverage path resolution, verifying that resolveGraphPath and resolveCommunityCoveragePath prefer the dashboard's cache locations and fall back correctly.

## configuration

- `src/configuration-failure.js` -- The file defines an 'isConfigurationFailure' function that returns true when the combined input text contains any of the listed configuration error messages, currently "writeHeartbeatFile: unapproved currentPass".
- `src/configuration-failure.test.js` -- This test file checks that 'isConfigurationFailure' recognizes unapproved-pass heartbeat errors while ignoring timeouts and connection refusals, and verifies the inline decision logic in scripts/local-worker.sh.

## conflict

- `src/conflict-check.js` -- Pre-draft conflict check that compares a task's proposed files against files touched by other open branches, so overlapping work is caught before branch creation.
- `src/conflict-check.test.js` -- Unit tests for the checkConflict function, verifying it detects overlapping files between proposed changes and open git branches.

## connectivity

- `src/connectivity-check.js` -- Synchronously checks internet connectivity via a cached curl probe to GitHub, so task-generation code can skip work while offline.
- `src/connectivity-check.test.js` -- Unit tests for the offline-detection check (isOnline and probeOnce via curl) that gates network-dependent task generation in task-sources.js.

## content

- `src/content-policy.js` -- Detects model content-safety policy rejections by message text so the draft-failure classifier gives up on them instead of retrying.
- `src/content-policy.test.js` -- Tests that verify the 'isContentPolicyFailure' function correctly distinguishes safeguards-flagged content-policy errors from other HTTP and connection failures.

## context

- `src/context-current.js` -- This module checks whether a code diff keeps the codebase map's citations in sync, reporting the map rows that need adding or updating.
- `src/context-current.test.js` -- This is a Node.js test suite that checks a codebase-map document stays in sync with source changes, covering how it detects source files, parses map citations, and flags new, removed, or moved files that the map doesn't reflect.
- `src/context-log-marker.js` -- Captures and extracts a per-chat-session "context log" distillation and optional task reference from each response, stripping it before the rest of the response is parsed.
- `src/context-log-marker.test.js` -- Unit tests for the context-log marker module, checking that CONTEXT-LOG and TASK-REF blocks are injected, extracted, stripped from replies, and written as separate inbox files.
- `src/context-log-sweep-append-failure.test.js` -- The file is a Node.js test that simulates a failed append to one inbox record and checks that the sweep keeps that record while consuming the successful one.
- `src/context-log-sweep.js` -- JavaScript file whose header says it drains a context-log inbox into one Second Brain note per chat session.
- `src/context-log-sweep.test.js` -- A Node.js test file that checks a context-log sweep, covering note creation and appending, wikilink and task-id handling, dry-run and cleanup behavior, and an environment kill switch, but it ends mid-sentence in a test titled "FF-3".
- `src/context-outcomes.js` -- Descriptive, read-only script that joins context-provenance stamps with shipped versus stuck task outcomes into per-source counts and rates, with caveats and small-cell suppression.
- `src/context-outcomes.test.js` -- Tests for the context-outcomes module, checking how task context stamps relate to first-pass approval and blocked outcomes across sources, with small cells suppressed.
- `src/context-trim-sweep.js` -- It's a watchdog sweep that re-anchors stalled or blocked candidate-fulfillment tasks against current file content and requeues them only when that measurably helps.
- `src/context-trim-sweep.test.js` -- A test file that verifies the context-trim sweep requeues, flags, or skips blocked pipeline tasks based on whether re-anchoring their fetched file content improves grounding.

## contract

- `src/contract-defined-names.js` -- Defines a helper that finds identifiers a multi-subtask task text says another subtask will create, so they aren't flagged as missing from the repo.
- `src/contract-defined-names.test.js` -- Unit tests for the contract-defined names extractor, checking that it recognizes the various phrasings used to declare a function or module in a subtask.

## crash

- `src/crash-recovery-plan.js` -- Pure, I/O-free planner that decides which crash-recovery actions to take for the wok pipeline, skipping anything unsafe such as resuming a deliberately stopped or paused pipeline.
- `src/crash-recovery-plan.test.js` -- Unit tests for the crash-recovery planner, checking which services (dashboard, pipeline, registry, tailscaled, gpu-broker) get restarted or deferred after a crash.

## critical

- `src/critical-borrow-eligibility.js` -- This file exports a pure function, canLaneTakeCritical, that returns whether a lane's task-class allowlist accepts a critical slot.
- `src/critical-borrow-eligibility.test.js` -- A Node.js test file with four tests checking whether a lane's allowlist permits a slot's taskClass to be taken as critical, covering matching, non-matching, missing, and non-array cases.
- `src/critical-borrow-history.test.js` -- This file is a Node.js test suite that checks borrowFromProject's task selection, including onlyCritical filtering, critical-list ordering, and criticalTaskId handling, and its last test is cut off mid-assertion.
- `src/critical-chain.js` -- Helpers that find the replaced-by link target of a task record and follow replaced-by chains to a finished, open, looping, or missing end.
- `src/critical-chain.test.js` -- This JavaScript test file checks the 'replacedById' and 'resolveChainEnd' functions from 'critical-chain.js' and tests clearing critical tasks, using temporary directories and mocked records.
- `src/critical-load-spike.test.js` -- Tests that verify the load-spike trigger can mark tasks critical (capped at five, features only suggested) and that other sessions can only suggest.
- `src/critical-position.test.js` -- This file contains four Node.js tests for a 'positionCriticalList' function, checking that items get positions 1..N ordered by oldest 'setAt', renumber after a clear, place missing or invalid dates last, and leave inputs unchanged.
- `src/critical-review-pick.js` -- A Node.js module that picks the oldest unclaimed review of a critical item across registered projects, falling back to blocking-repair reviews and then, with the premium option, to premiumPriority reviews, and prints the chosen pipeline directory and file name via its CLI.
- `src/critical-review-pick.test.js` -- A Node.js test file that checks the 'pickCriticalReview' function, covering how it selects critical, repair, and claimed review items across projects, and the file ends mid-test with an unfinished "premium option" test.
- `src/critical-slot-guard.js` -- This Node.js module exports 'assertExplicitSlotDir' and 'logSlotChange', which append JSON log lines to 'critical-slot-changes.log' under a given directory's 'instances' subfolder, and throw when no slot dir is given under 'node --test'.
- `src/critical-slot-guard.test.js` -- This file contains Node.js tests, run with node --test, for a critical-slot guard that checks explicit slot directories and logs slot changes as JSON lines.
- `src/critical-state-replacement-rank.test.js` -- Test file asserting critical-rank results for replaced tasks along replaced-by chains, including loops, missing targets, and rank comparison ordering.
- `src/critical-state.js` -- This JavaScript file defines a critical-state module that stores up to five owner-approved tasks or features in a shared JSON list, sets claim priority, and provides a command-line interface.
- `src/critical-state.test.js` -- This test file loads a critical-state module and checks, under temporary instance directories, how the critical slot and its five-item list are set, read, cleared, locked, and refused.

## critique

- `src/critique-skip-brain-dump-sort.test.js` -- Test file checking that brain_dump_sort tasks skip the critique model call while code_review tasks still get exactly one.
- `src/critique-skip.js` -- Returns true only when a local agentic write task passes every check, letting the critique step be skipped.
- `src/critique-skip.test.js` -- Unit tests for the shouldSkipCritique function, checking when a critique can be skipped based on tier, implement outcome, and whether every written file passed a node --check.

## current

- `src/current-date-line.js` -- Injects the real current date into every model prompt across the pipeline so prompts stop assuming a stale "now.
- `src/current-date-line.test.js` -- Tests that verify the 'currentDateLine' helper states today's real date and tells the model not to assume an earlier date is "now".

## dashboard

- `src/dashboard-plugin-start.test.js` -- A Node.js test file that checks the feature-forge ensure-started POST responds within 15000 ms while six streaming connections hold a pool of six sockets, plus two tests of formatStartFailure's output and input validation.
- `src/dashboard-start-failure.js` -- A JavaScript module exporting a pure formatter that validates its inputs and returns a message reporting no response after elapsedMs milliseconds with a given status.
- `src/dashboard-stream-holder.js` -- Elects one stream holder per origin using navigator.locks; the holder opens an EventSource and forwards messages via BroadcastChannel.
- `src/dashboard-stream-holder.test.js` -- Tests, using injected fakes for navigator.locks, BroadcastChannel, and EventSource, check that electStreamHolder elects one holder per origin, opens a single stream, and forwards events only from the holder.

## dead

- `src/dead-process-check-ollama-proxy.test.js` -- A Node.js test file that checks the ollama-proxy restart rule, its pid file name, and that a dead ollama-proxy heartbeat produces a restart action with a "down" alert reason.
- `src/dead-process-check-one-shot.test.js` -- A test file that checks the watchdog never starts or restarts a one-shot worker lane, preventing a repeat of the December 2026 incident where an extra worker claimed an unrelated task.
- `src/dead-process-check.js` -- This Node.js module decides which pipeline daemon instances look dead from their heartbeat files and emits restart, start-missing, or flag actions as newline-delimited JSON.
- `src/dead-process-check.test.js` -- A Node.js test file that checks detection and termination of orphaned local-draft.js processes, including tests that ignore commands merely mentioning that script and tests that protect processes with live worker heartbeats or dry-run settings.
- `src/dead-process-loop-actions.test.js` -- This JavaScript test file runs bash-based action tests for a dead-process loop script, using stub node, kill, and worker binaries, and asserts on start counts, argument fidelity, and pid handling.
- `src/dead-process-loop.test.js` -- This file is a Node.js test suite that checks dead-process detection loop behavior, including tick timing, loop shutdown, queue-watcher startup order, and per-pass flag logging with stand-in checkers.

## debrief

- `src/debrief-bundle.js` -- The file is a deterministic evidence-bundle assembler for the pipeline_debrief feature, gathering completed-task and stuck-task contrast data for pattern analysis.
- `src/debrief-bundle.test.js` -- This test file checks that the debrief bundle builder correctly collects done and stuck tasks, applies the minimum window and cap rules, and produces the determinism-audit evidence text.

## decision

- `src/decision-ledger.js` -- Formats and validates "Ruling" entries, a record of a decision an implementer made instead of stopping to ask, as a single line of "what - why - cost if wrong".
- `src/decision-ledger.test.js` -- Tests for the 'formatRuling' function in decision-ledger.js, checking the exact output format, trimming and newline handling, and rejection of empty or missing fields.

## decompose

- `src/decompose-anchor.js` -- The file defines two pure JavaScript helpers, extractAnchors and relocateTarget, that pull quoted or backticked strings from text and find the first line of a file containing one of them.
- `src/decompose-anchor.test.js` -- The file contains Node.js test cases, using the built-in node:test runner, for the extractAnchors and relocateTarget functions in ./decompose-anchor.js, including a check that the module avoids certain I/O and timer requires.
- `src/decompose-coverage-check.js` -- A JavaScript module that exports two pure functions, requiredNames and coverageGaps, which extract required names from request text and report missing or duplicated names across pieces.
- `src/decompose-coverage-check.test.js` -- This file is a Node.js test suite with cases for requiredNames and coverageGaps, checking failure states, live-check lines, duplicates, and missing names.
- `src/decompose-pass-route.js` -- Swap-point module that lets an adhoc task's decomposition check call a plugin-provided runner, returning null instead of throwing when none is registered.
- `src/decompose-pass.test.js` -- Unit tests checking that the decompose step skips creating a coordinating hub when it yields exactly one sub-task, and handles two or zero sub-tasks correctly.
- `src/decompose-premise-check-cross-repo.test.js` -- JavaScript test file with six cases checking how detectStaleDecomposePremise handles file paths cited across temporary test repositories.
- `src/decompose-premise-check-ip-port.test.js` -- Tests that confirm IP:port pairs like 127.0.0.1:11434 are not treated as line citations, while file paths with line numbers still are.
- `src/decompose-premise-check-path-re.test.js` -- This file contains Node.js tests, using the node:test runner and strict assertions, for the PATH_RE regex, feedbackFilePaths, and resolveCitedFile functions from decompose-premise-check.js.
- `src/decompose-premise-check-regex.test.js` -- Node.js test file checking that the LINE_REF_RE regex ignores IP addresses with ports and still matches file-extension line citations like "src/deps.js:11".
- `src/decompose-premise-check.js` -- This file is a JavaScript module that checks whether a sub-task's cited file line numbers have become impossible given the file's current length, and it is gated by an environment variable.
- `src/decompose-premise-check.test.js` -- This test file checks the detectStaleDecomposePremise and resolveCitedFile functions by asserting that stale line citations and missing cited files are flagged or suppressed correctly.
- `src/decompose-question-surface.contract.js` -- Provides a machine-readable contract spec for the decompose-question surfacing path, documenting its gate condition, input fields, output path, idempotency key, and return shape.
- `src/decompose-question-surface.js` -- Surfaces a decompose design question to a human by writing an idempotent queue/awaiting-confirm entry, skipping duplicates already queued or approved.
- `src/decompose-question-surface.test.js` -- Guard test confirming that surfaceDecomposeDesignQuestion refuses to run without an explicit pipelineDir and writes an idempotent queue record when given one.
- `src/decompose-repo-profile.js` -- Builds a pure, I/O-free repo profile from a list of git-tracked paths, computing dominant extensions per folder, language stats, and source folders for unit testing.
- `src/decompose-repo-profile.test.js` -- Unit tests for the buildRepoProfile function, checking that it groups file extensions by folder and builds language profiles from a list of repository paths.
- `src/decompose-resolution.js` -- Parses and validates a "RESOLUTION: decompose" payload, extracting the JSON array of title and rawText sub-tasks or returning null.
- `src/decompose-resolution.test.js` -- Unit tests for the 'parseDecomposeResolution' parser, checking that it extracts valid {title, rawText} arrays from model prose and returns null or drops entries otherwise.
- `src/decompose-review-registry.js` -- Registry module that lets each producer of deterministic decompose drafts register its own re-derivation check, which the review hook then calls to verify drafts byte-match a fresh re-derivation.
- `src/decompose-review-registry.test.js` -- Unit tests for the deterministic-review registry in decompose-review-registry.js, covering registration, verification dispatch, and one-pass re-derivation checks.
- `src/decompose-structure-check.js` -- This file is a JavaScript structure gate that deterministically validates decompose drafts for required sub-task JSON, extracts and checks piece file paths for cross-repo and wrong-language references, and enforces a hub-piece no-split rule.
- `src/decompose-structure-check.test.js` -- This file is a Node.js test suite that checks decompose resolutions, requiring a JSON array of sub-tasks with title and rawText, and covering hub-piece and piece-contract rules.

## deep

- `src/deep-dive-cited-fetch.js` -- Code that resolves cited files not already fetched, reading only via an injected readFile and marking outside-repo paths missing.
- `src/deep-dive-grounding-check.js` -- This file is a JavaScript grounding check that verifies deep-dive write-up claims against fetched external project file contents, using a deterministic symbol match and a cheap-model fallback.
- `src/deep-dive-grounding-check.strength.test.js` -- This file is a Node.js test suite with assertions for a grounding check module, covering its kill switch, file filtering, text clipping at 4000 characters, and PascalCase and missing-path symbol checks.
- `src/deep-dive-grounding-check.test.js` -- This file is a Node.js test suite that checks a deep-dive grounding check module by testing how it flags fabricated class names, dotted module paths, and file paths against the real file content.
- `src/deep-dive-switch.js` -- Turns off the "deep_dive" source by default, generating nothing unless the AGENT_MANAGER_DEEP_DIVE_ENABLED env var is set to true, 1, on, or yes.
- `src/deep-dive-switch.test.js` -- Tests that verify the deep-dive feature flag (AGENT_MANAGER_DEEP_DIVE_ENABLED) parses correctly and gates the deep_dive task source off by default.

## denylist

- `src/denylist.js` -- A Node.js module that loads a denylist file of sensitive terms and scans text for matches, with allowlist exceptions that dismiss matches.
- `src/denylist.test.js` -- A test file for the denylist module that checks how loading and scanning text for flagged terms behaves, including allowlist dismissals, plurals, possessives, initials, escaping, and file parsing edge cases.

## dependency

- `src/dependency-release.js` -- This JavaScript module decides whether a dependency task is finished by checking terminal dispositions, stacked branches, mergedAt stamps, and origin/main commit trailers.
- `src/dependency-release.test.js` -- Node test file that defines dependency-release cases and asserts every caller returns the same released answers without writing files.

## derived

- `src/derived-gate.js` -- Deterministic gating for derived task findings: it holds, retires, or sweeps queued findings whose cited files are gone or whose source task was abandoned.
- `src/derived-gate.test.js` -- This test file checks the deterministic gating logic for 'derived_task' findings, covering cited-file detection, file overlap, and when tasks are held or released.
- `src/derived-premise-open-fallback.test.js` -- A JavaScript test file that checks the sweep reads the finished-records folder directly and logs the run id once when the index fails to open, and rethrows other open errors unchanged.
- `src/derived-premise-sweep.js` -- The file's header comment says it auto-retires dead derived_task findings without any model call, using several deterministic rules.
- `src/derived-premise-sweep.test.js` -- This Node.js test file checks a sweep that retires dead derived_task findings from a queue, covering index behavior and cascading retirement of findings raised by abandoned tasks.

## design

- `src/design-question-file.js` -- The file defines a function that files one waiting design-question record for a stalled task, skipping cases that are not design questions or already filed, and returns success or failure results without throwing.
- `src/design-question-file.test.js` -- This test file checks that fileDesignQuestion files one record per design-question park, skips duplicate or non-design-question blockers, and returns an error when lastHistoryAt is missing.
- `src/design-question-replay.js` -- A Node.js script that replays a design-question triage over parked task files, printing one JSON result per task without changing any task, ledger, or question files.
- `src/design-question-replay.test.js` -- Node.js test file that checks a design-question replay triage: it covers parked records, model-reply handling, file-integrity checks, and the command's usage message.
- `src/design-question-settle.js` -- A Node.js module that triages parked design-question tasks by running a gated triage step, recording or acting on its findings depending on an environment setting, and then closing the question.
- `src/design-question-settle.test.js` -- A Node.js test file that checks how a parked design question is turned into an open question, triaged in "record" or "on" modes, and settled by a question handler, using temporary pipeline directories and fake model and delivery functions.
- `src/design-question-triage.js` -- The file is a JavaScript module that triages design questions through ordered gates, logs each stop as NDJSON rows via an injected ledger, and verifies quoted facts against files in a registered repository.
- `src/design-question-triage.test.js` -- This file is a Node.js test suite with cases for a design-question triage function, covering critical-task skipping, owner-only routing, file and line fact verification, and model error handling.

## deterministic

- `src/deterministic-draft-registry.js` -- Registry module that lets each deterministic-draft kind register its own tryDraft hook, plus a shared one-pass draft-construction helper, so the kernel no longer calls producer build functions directly.
- `src/deterministic-draft-registry.test.js` -- Unit tests for the register, dispatch, and clear behavior of the deterministic draft registry, which runs in-process as a singleton.
- `src/deterministic-id.js` -- Generates a stable, deterministic ID from a project-relative file path and ordinal, validating inputs and hashing them with SHA-256 to produce a prefixed identifier.
- `src/deterministic-recheck-registry.js` -- This file is a JavaScript module that maintains a registry of deterministic staleness-recheck rules and a Map-based registry of pre-dispatch gates, including a sequential-await-in-loop detector.
- `src/deterministic-recheck-registry.silent-catch-gate.test.js` -- This is a Node.js test file that checks a silent-catch-block gate, asserting that 'gateSilentCatchBlock' returns "investigate" or "archive" verdicts for various try/catch snippets and tracks dismissal counts.
- `src/deterministic-recheck-registry.test.js` -- Unit tests for the deterministic recheck registry, covering registration, lookup, duplicate and invalid-name errors, and source listing and clearing.

## developer

- `src/developer-case-apply.js` -- This JavaScript module exports applyHandoff, openDependencies, and HANDOFF_KINDS, which act on developer-case handoffs by requeuing, withdrawing (archiving), or logging tasks, with an archive guard on open dependencies.
- `src/developer-case-apply.test.js` -- A JavaScript test file containing Node.js tests for an applyHandoff function that handles archive requests for queued developer tasks, checking dependsOn handling, reason validation, audit log entries, and file moves.
- `src/developer-case-lane-end.js` -- This JavaScript module defines a developer-case lane end that, based on the AGENT_MANAGER_DEVELOPER_TURNS mode, routes or remembers failed write runs and later runs a developer case for them.
- `src/developer-case-lane-end.test.js` -- The file is a Node.js test suite that checks how developer-case lane-end runs are routed, deferred, and handled in dry-run, on, and off modes.
- `src/developer-case-log.js` -- A JavaScript module that appends developer-case records to an NDJSON log, with an escalation log, read helpers, and a CLI, gated by an environment variable.
- `src/developer-case-log.test.js` -- A Node.js test file that checks a developer case log module, covering the environment switch, NDJSON output, malformed-line handling, and solve-rate formatting.
- `src/developer-case-queue.js` -- The file is an in-memory queue module that enqueues developer cases, claims the next claimable case for a free lane, and releases lanes, with no I/O, model calls, or timers.
- `src/developer-case-route.js` -- A JavaScript module that routes ended developer turns to actions such as developer, mechanical-retry, archive, or send-back, and logs each routed case via logDeveloperCase.
- `src/developer-escalation-logic.js` -- The file contains a pure JavaScript function that decides whether a developer case moves to the next level of DEVELOPER_CHAIN, returning state, next level, and findings.
- `src/developer-escalation-logic.test.js` -- This file contains Node.js tests that check the developer escalation chain order, escalation results for each level, failure cases for the CEO and unknown levels, the cut-smaller case, and that prior findings are returned unchanged.
- `src/developer-escalation.js` -- The file exports a constant array, DEVELOPER_CHAIN, listing four roles in order: sonnet-developer, opus-developer, dev-manager, and ceo.
- `src/developer-escalation.test.js` -- The file is a Node.js test suite that checks the developer escalation chain (sonnet-developer, opus-developer, dev-manager, ceo), its audit log records, and the escalation hook's behavior.
- `src/developer-turn.js` -- JavaScript module that runs a read-only developer turn for a failed pipeline case, returning one validated handoff of a fixed set of kinds or null, and logging every outcome.
- `src/developer-turn.test.js` -- The file is a Node.js test suite that checks 'runDeveloperTurn' returns each handoff kind, logs outcomes, and never allows writes or archives in error and protected cases.

## diff

- `src/diff-extractor.js` -- Extracts the real unified diff for a task from whichever source produced it (worktree capture, implement response, or Group-B edit set), returning null for docs-only or no-change cases.
- `src/diff-extractor.test.js` -- Regression tests confirming that findUnifiedDiff preserves a trailing whitespace-only context line in a unified diff so that git apply --check accepts it.

## dirty

- `src/dirty-clone-release.js` -- Releases tasks blocked by a dirty apply clone back to the approved state, clearing their blocked fields, and optionally sweeps all repos whose apply hold has cleared.
- `src/dirty-episode-notify.js` -- Sends urgent alerts when a repo's apply hold starts (listing dirty files and last writers) and when it clears.

## discussed

- `src/discussed-in-sweep.js` -- A Node.js module that rebuilds a 'Discussed in' section in linked notes from session notes that link to them, gated by an environment variable.
- `src/discussed-in-sweep.test.js` -- This file is a Node.js test suite that checks a 'rebuildDiscussedIn' function, covering linked sessions, idempotent reruns, marker-bounded edits, missing targets, and skipped malformed notes.

## dispatch

- `src/dispatch-claim-lock.test.js` -- This file contains two Node.js tests for an acquireLock/releaseLock lock helper, checking that a fresh held lock throws DISPATCH_LOCK_BUSY and that a lock older than 60 seconds is taken over.
- `src/dispatch-claim.js` -- Node.js module that atomically claims the first eligible dispatch-queue entry for a lane, using a lock file and stale-heartbeat and orphan-claim checks.
- `src/dispatch-claim.test.js` -- This file is a Node.js test suite that checks dispatch queue claiming behavior, including lane filtering, heartbeat-based reclaiming, and concurrent claims from separate processes.
- `src/dispatch-enqueue.js` -- The file is a JavaScript module comment-and-code header that defines a dispatch-queue enqueue function, describing when tasks get queued, the registered-project and lock rules, and an environment switch that turns it off.
- `src/dispatch-enqueue.test.js` -- This file is a Node.js test suite that checks enqueueing of dispatch tasks across registered projects, using temporary projects.json and queue files.
- `src/dispatch-hold.js` -- Decides whether a task is still held by a live dispatch-queue claim from a node, so stale-lease release and orphan logging leave it alone.
- `src/dispatch-hold.test.js` -- This test file checks that the dispatch-hold module correctly identifies live versus stale task claims in the dispatch queue, using node heartbeats, and that the registry server wires in that filtering.
- `src/dispatch-queue-store.js` -- Validated data store for a dispatch queue, with a closed entry schema and atomic, corruption-aware reads and writes to a JSON file.
- `src/dispatch-queue-store.test.js` -- Unit tests for the dispatch-queue store, checking that reading, writing, and schema validation of queue entries behave correctly.
- `src/dispatch-tick.js` -- Helpers and a CLI that route each dispatch-queue entry to its own project's pipeline and release unclaimed tasks.
- `src/dispatch-tick.test.js` -- Tests for the dispatch-tick module (FF-12), covering pipeline lookup, waiting-stage detection, and the --pipeline-for, --waiting, and --release CLI commands, all run against temp files.
- `src/dispatch-two-repos.test.js` -- Tests that a dispatch queue hands out work fairly across repos, so the top-ranked books entry is claimed first and agent-manager work follows in queue order.

## domain

- `src/domain-apply-route.js` -- Provides a generic registry, so plugins can register a write handler for their own non-git domains that apply-task.js dispatches to before the git-branch flow.
- `src/domain-apply-route.test.js` -- Tests that the apply-task router dispatches registered plugin domains to their own apply functions, bypassing the git-branch-diff flow.

## done

- `src/done-archive-dest.test.js` -- Tests that verify the done-task archiving logic moves completed tasks into monthly archive folders, using explicit IDs or age-based selection.
- `src/done-archive.js` -- Daily housekeeping module that moves finished tasks older than a retention window (default 30 days) from queue/done/ into monthly _archived folders, never deleting them.
- `src/done-archive.test.js` -- Unit tests for done-archive.js that check moving done tasks older than the retention window into monthly archive folders, without deleting anything.
- `src/done-compact.js` -- Compacts done-task worklog JSON files by snapshotting originals and replacing them with model-summarized, size-reduced versions (dry-run by default).
- `src/done-index-wiring.test.js` -- This file is a Node.js test suite with four tests checking that the fix-signature and redo-supersede sweeps and the done-record index read done-folder records only when needed and produce the same results with or without the index.
- `src/done-record-index.js` -- A Node.js module that caches a projected set of short fact fields from task records in a rebuildable tmpfs index file, so watchdog sweeps avoid re-parsing every record.
- `src/done-record-index.test.js` -- I wrote a Node.js test file with six tests for a module that caches facts about done-record JSON files in a per-folder index, checking reads, corruption handling, pruning, size limits, and version rebuilds.
- `src/done-unmerged-requeue.js` -- Periodically requeues needs-work done/ tasks whose branches were superseded by merged shipped entries, discarding those whose siblings all merged.
- `src/done-unmerged-requeue.test.js` -- Test file that checks the done-unmerged-branch requeue sweep, covering six HUB0191 scenarios in isolated sandbox pipeline directories.

## draft

- `src/draft-attempt-record.js` -- This JavaScript module defines an append-only per-draft-attempt record that captures each draft run's plan, implement tier outcomes, and terminal verdict, without writing to disk itself.
- `src/draft-attempt-record.test.js` -- This Node.js test file checks draft-attempt recording functions, including attempt numbering, plan, implement, critique, and tier records, text truncation caps, and tool-call summaries, and it is cut off partway through a summariseToolCalls test.
- `src/draft-base-check.js` -- A JavaScript health check that reports whether a node's draft base is behind the primary's master branch, returning a status object with behind count, ok flag, and reason, using a configurable threshold.
- `src/draft-file-guard.js` -- Blocks drafts that claim nonexistent, non-create-target files by checking edit lists after stripping the code they write.
- `src/draft-file-guard.test.js` -- Test suite for draft-file-guard.js, checking that missingFileCheck flags nonexistent file paths in drafts while exempting create targets, Group-B fixture bodies, and code snippets like r.json() calls.
- `src/draft-preflight.js` -- Checks that a draft's target path is usable before implementation, accepting an existing writable regular file or a new file inside a writable directory.
- `src/draft-preflight.test.js` -- Unit tests for 'preflightTarget', checking that it correctly accepts or rejects a write target based on whether it exists, its type, and whether it or its parent directory is writable.
- `src/draft-quota.js` -- Defines quota and rate-limit handling for the draft step: deferring HTTP 429-blocked tasks until their reset time without counting them as failures.
- `src/draft-quota.test.js` -- Unit tests for src/draft-quota.js, checking that Ollama 429 quota responses defer retries without counting as draft failures.
- `src/draft-rate-limit.js` -- Standalone JavaScript module that classifies HTTP 429 plan-limit errors and performs a one-time sweep moving parked needs-clarification tasks into the draft stage.
- `src/draft-rate-limit.test.js` -- The file is a Node.js test suite that checks rate-limit parsing and a sweep function that moves plan-limited tasks from the needs-clarification folder, using temporary directories and no network calls.
- `src/draft-stub-check.js` -- The file is a JavaScript module that exports helpers for detecting stub or placeholder lines and failing acceptance bullets in a draft.
- `src/draft-stub-check.test.js` -- This file is a Node.js test suite that checks draft text for stub markers and unresolved Acceptance-block FAIL or PARTIAL lines, using the node:test runner.
- `src/draft-truncation-guard.js` -- Pure function that flags LLM draft output as truncated by checking for an unclosed table row, a missing IMPLEMENT body, or an unclosed code fence.
- `src/draft-truncation-guard.test.js` -- Unit tests for a JavaScript draft-truncation guard, checking that isDraftTruncated correctly flags incomplete drafts (unclosed tables, empty IMPLEMENT sections, unclosed code fences) and stays silent on complete or empty input.

## drain

- `src/drain-registry.js` -- Watchdog script that, once per tick, SIGTERMs running plugin drains when the pipeline-stopped marker exists, or otherwise clears stale drain pidfiles whose processes are dead.
- `src/drain-registry.test.js` -- Tests for the drain registry's watchdog logic, covering listing drain pidfiles, sweeping stopped or stale drains, and running the CLI against a real child process.

## drift

- `src/drift-fix.js` -- Turns the drift-scan flags into grounded doc-fix material by re-locating exact insertion anchors and stale row text for the doc_drift_fix task.
- `src/drift-fix.test.js` -- Tests for the drift-fix module, checking how it reads flags, filters fixable entries, builds stable signatures, and locates insertion anchors in documentation files.
- `src/drift-scan.js` -- Deterministic cross-file consistency scanner that flags static lists (like README tables or dashboard arrays) that have fallen out of sync with live registries.
- `src/drift-scan.test.js` -- Unit tests for drift-scan.js's set-difference logic, run against temporary fixture files rather than the repo's real files.

## dry

- `src/dry-run.js` -- Runs the real local draft script against a chosen lane's endpoint and model on a scrubbed copy of a recorded task in a scratch directory, so replays stay isolated from the live queue.
- `src/dry-run.test.js` -- Tests the dry-run draft helpers, checking that a draft runs in an isolated scratch environment on a chosen lane without touching real pipeline state.

## empty

- `src/empty-approval-decision.js` -- A JavaScript module that decides whether an empty implement-pass response is approved, blocked, or left to normal review.
- `src/empty-approval-decision.test.js` -- This file is a Node.js test suite that checks how an empty-approval decision function returns 'approve', 'block', or 'none' across task sources, candidate-doc checks, harness hit counts, and CLI output.
- `src/empty-grounding.js` -- The file defines constants for empty-grounding and needs-regrounding states, strategy labels, and two helpers that build a zero-hit record and a blocked-reason string.

## endpoint

- `src/endpoint-lock-holder-wiring.test.js` -- This Node.js test file checks that a refused connection to a holder endpoint marks the stored holder record as stale while keeping the record file present.
- `src/endpoint-lock-holder.js` -- The file is a Node.js module that defines helpers for writing, reading, marking stale, probing, and deciding claims on an Ollama endpoint lock holder record, and for choosing a fail-over lane.
- `src/endpoint-lock-holder.test.js` -- A Node.js test file containing assertions for lock holder read/write, stale marking, claim decisions, and endpoint-based lane moves, using node:test.

## ensure

- `src/ensure-pipelines.js` -- JavaScript module that ensures each project's pipeline task-domains.json lists all standard task domains by running a repair script and recording outcomes in memory.
- `src/ensure-pipelines.test.js` -- The file is a Node.js test suite with five tests that check ensureProjectPipelines adds a missing adhoc key to task-domains.json with one backup, leaves invalid JSON untouched, skips missing folders, and finishes under three seconds.

## escalation

- `src/escalation-check.js` -- JavaScript module containing functions that validate escalation text requires a decision line and at least two options, and build decision-first escalation text.
- `src/escalation-gate.js` -- JavaScript module exporting decideEscalation, which decides escalation tier, signal, and outcome from attempt fingerprints and blocker category.
- `src/escalation-trigger.js` -- A JavaScript module that creates an event-based escalation trigger emitting state-change, retry, and deadline events, with methods for retry requests, deadline scheduling, and disposal.
- `src/escalation-trigger.test.js` -- This file is a Node.js test suite using node:test that checks an escalation trigger module's retries, deadlines, state-change notices, option validation, and disposal behavior with a fake clock.

## exit

- `src/exit-alias.js` -- Defines pure helpers that name per-stage exit-code aliases, build NAME_EXIT=N lines from tool calls, and derive names from commands.
- `src/exit-alias.test.js` -- This file contains Node.js tests for an exitAliasName and exitAliasLines helper module, checking name formatting, null handling, and emitted exit-code lines.
- `src/exit-on-new-code.js` -- A Node.js module exporting 'exitOnNewCode' and 'loadedIn', which watches its source folder and exits the process when a file it has loaded changes.
- `src/exit-on-new-code.test.js` -- This file is a Node.js test suite that checks an 'exitOnNewCode' helper, which makes a process exit when a loaded file changes, using fake watchers and a real spawned child process.

## expiry

- `src/expiry-sweep-enoent.test.js` -- Tests that the expiry sweep dismisses tasks a worker claims mid-sweep (ENOENT race) without archiving or approving them, and that un-raced expired tasks still get archived.
- `src/expiry-sweep.js` -- Throttled, source-agnostic sweep that retires queued tasks in queue/pending/ whose subject has gone stale, via each source's opt-in 'expiry' hook (archive or apply), leaving in-flight work alone.
- `src/expiry-sweep.test.js` -- Tests for the expiry sweep, which retires queued tasks whose subject aged out, moving them to an archive or applying approved results.

## external

- `src/external-state-scope.js` -- Helper module that extracts the requirement sections (ACCEPTANCE/WANTED) of a task and detects imperative git remote actions, so the external-state gate only blocks tasks that actually require a remote operation.
- `src/external-state-scope.test.js` -- This test file checks that 'externalStateScope' keeps only the WANTED and ACCEPTANCE parts of a task, and that 'isGitRemoteAction' correctly flags imperative git remote commands (like push, fetch, or clone) versus mere mentions of remotes.

## fabricated

- `src/fabricated-path-recheck-sweep.js` -- Sweeps blocked or needs-clarification tasks whose "fabricated path" citations all exist on origin/main, requeueing each once as a stale-checkout false alarm.
- `src/fabricated-path-recheck-sweep.test.js` -- Test file that checks whether tasks blocked for "fabricated" file paths get requeued when those paths actually exist on main.

## fact

- `src/fact-check-exemptions.js` -- This file defines narrow exemptions for a grounded-values gate: it lists loopback and template-placeholder URLs, standard-library ALLCAPS constants, and error-code name extraction helpers, all as pure functions without I/O.
- `src/fact-check-exemptions.test.js` -- This file is a Node.js test suite that checks exemptions for URL host, loopback address, standard-library constant, and error-code detection, plus a grounded-values gate.
- `src/fact-check-gate-audit.js` -- The script audits the fact-check hard-block gate by joining each logged block to its task's eventual outcome, bucketing the results to estimate the gate's real precision.
- `src/fact-check-gate-audit.test.js` -- Tests for the fact-check gate audit sweep, checking that it correctly classifies whether fact-check hard-blocks were later proven false positives by their eventual task outcomes.
- `src/fact-checker-citation-gate.test.js` -- Unit tests for the citation gate in fact-checker.js, verifying that cited file paths and line numbers match the harness-search file checklist.
- `src/fact-checker-outside-repo.test.js` -- This file contains three Node.js tests for a fact-checker that check whether draft text flags missing files, covering an existing outside-repo file, a non-existent outside-repo file, and a non-existent repo-relative file.
- `src/fact-checker-split-create.test.js` -- This file contains two Node.js tests for the 'extractSplitCreateTargets' function, checking that a path is treated as a create target when the proposal uses create wording and left out when it uses non-create wording.
- `src/fact-checker.js` -- This file is a JavaScript fact-checker that pre-filters local-model drafts by checking whether cited file paths exist and whether claimed import or call relationships appear in the referenced files' content.
- `src/fact-checker.later-list.test.js` -- Tests for extracting names declared after a top-level comma on const, let, or var lines, including cases that should not count as declarations.
- `src/fact-checker.new-identifier.test.js` -- A JavaScript test file, cut off mid-sentence, that checks a new-identifier exemption in an ungrounded-field gate by asserting which declared and fabricated names are flagged.
- `src/fact-checker.test.js` -- A Node.js test file for fact-checker.js that tests file-path resolution and printed-and-read marker exemptions, and it is cut off before it ends.

## failure

- `src/failure-case.js` -- JavaScript module that records failure cases against a developer, reads them back, and renders them as HTML rows and views.
- `src/failure-case.test.js` -- Tests for the failure-case module, covering opening and listing failure cases with developer fallbacks, relative age formatting, HTML rendering with escaping, and empty-state output.
- `src/failure-render.js` -- Helpers that normalize test failure objects into readable text and extract ResourceWarning lines from stderr, without affecting pass/fail verdicts.
- `src/failure-signature.js` -- Defines a pure JavaScript module that builds a JSON-encoded failure-signature bucket key from state and blocker category, and returns specific blocker messages for known categories, falling back to a generic message for unknown ones.

## farm

- `src/farm-ramp.js` -- Stress-test ramp script that raises a node's worker count step by step, stopping at the first breach of site slowdown, load, free RAM, or rate limits, and prints the decision.
- `src/farm-ramp.test.js` -- Unit tests for farm-ramp.js, checking the site-slowdown, load, free-RAM and rate-limit thresholds and the worker ramp-up and stop logic.
- `src/farm-trial-ledger.js` -- Turns lease-ledger rows for one node into the trial outcomes array that scoreTrial() consumes, plus pending, missing, and delivered lists.
- `src/farm-trial-ledger.test.js` -- Tests for the farm trial ledger's 'outcomesFromLedger' function, checking how lease rows and their last events map to merged, failed, abandoned, pending, missing, and delivered results.
- `src/farm-trial.js` -- Scores a multi-node trial's task outcomes against an 80% clean-merge bar, printing the result and exiting 0 on pass or 3 on fail.
- `src/farm-trial.test.js` -- Tests for the farm-trial scorer, checking that an 80% clean-merge bar, per-node breakdown, error handling, and the CLI exit codes work as specified.

## feature

- `src/feature-rank.js` -- Module that holds the shared slug-to-rank map for the Feature Forge list, written on push and read live by lanes at claim time.
- `src/feature-rank.test.js` -- Unit tests for the feature-rank helper module, covering read/write round-trips, validation, replace semantics, error reasons, caching, and audit logging.
- `src/feature-slug-backfill.js` -- A one-shot, human-run script that dry-runs by default and, with --write, adds a missing featureSlug to open queue task records, taking it from the record's own "of feature '<slug>'" text or its hub parent.
- `src/feature-slug-backfill.test.js` -- Tests that a feature-slug backfill script stamps missing featureSlug values from text or parent hubs, leaving existing or featureless records and dry runs untouched.

## fence

- `src/fence-select.js` -- Picks a Markdown code-fence delimiter pair (triple backticks, tildes, or a longer backtick run) that won't collide with the given content.
- `src/fence-select.test.js` -- Tests that verify a chooseFence helper picks a Markdown code-fence delimiter (backticks or tildes, lengthening the run as needed) that won't clash with the content.

## file

- `src/file-decompose-to-hub.js` -- Coordinator hub module that validates file-decomposition plans and rejects any piece containing only test files.
- `src/file-decompose-to-hub.test.js` -- Unit tests for the validatePlan function in file-decompose-to-hub.js, checking that pieces containing only test files are rejected while mixed or implementation-only pieces are accepted.
- `src/file-length-flags-reader.js` -- Shared helpers that look up which files are flagged as oversized and whether a task's request names one of them, skipping verification-command sentences.
- `src/file-length-flags-reader.test.js` -- Unit tests for the file-length-flags reader, checking that it loads oversized-file flags and correctly matches flagged paths named in task text.
- `src/file-path-grounding.js` -- A JavaScript module that extracts file paths from a draft string, checks them against a list of harness search results, and returns the paths not found.

## files

- `src/files-hint-premise-check.js` -- Deterministically checks brain-dump entries' "Files hint" paths against the files' actual content by keyword, flagging hints unrelated to the entry's description.
- `src/files-hint-premise-check.test.js` -- Tests that verify checkFilesHintPremise returns the correct verdicts (wrong-file, ok, not-found) using real temp directories and checks it never throws on a missing entry.

## finished

- `src/finished-records.js` -- Source code for a SQLite-backed index that stores parsed facts from finished records per project, with cache-key checks, rebuild on damage or version change, and a custom error class.
- `src/finished-records.test.js` -- This test file checks that a finished-records module caches record reads, reopens only changed JSON files, and handles concurrent readers and writers.

## first

- `src/first-build.js` -- JavaScript code that parses diffs and records a task's first built draft, including files, line counts, and hashes.
- `src/first-build.test.js` -- Tests that verify the first successful draft's file list and build facts (task.firstBuild) persist unchanged across later redrafts, using real temporary git repositories.

## fix

- `src/fix-signature-open-fallback.test.js` -- This test file checks that the sweep falls back to reading the done folder directly when the finished-records index fails to open with a FINISHED_RECORDS_OPEN error, and that other open errors are rethrown.
- `src/fix-signature-sweep.js` -- A Node.js script that one-time requeues blocked, needs-clarification, and done-unmerged tasks whose known failure class has been fixed, and handles superseded branch verdicts.
- `src/fix-signature-sweep.test.js` -- This file is a Node.js test suite that checks a sweep function's handling of known-fixed failures, including requeueing tasks from blocked or needs-clarification states to pending and preserving their history.

## forensic

- `src/forensic-bundle.js` -- The file is a JavaScript module that assembles a deterministic forensic evidence bundle for failing pipeline tasks and their successful siblings, embedding traces and model-call data for a reasoning pass.
- `src/forensic-bundle.test.js` -- This file is a Node.js test suite that checks functions for building forensic bundles from task-queue records, SQLite model-call data, and winner selection, and it ends mid-test.

## forge

- `src/forge-drain-wait.js` -- A JavaScript module that waits, using a watched directory and a one-shot timeout, for drain pidfiles' processes to exit, returning done or still-running status without signaling processes or deleting pidfiles.
- `src/forge-mode.js` -- The file is a Node.js script that pauses the agent pipeline, acquires a GPU session, and shuts down a P40 VM for a timed "forge mode" run, with on, off, status, and expire commands.
- `src/forge-mode.test.js` -- Unit and CLI tests for Forge mode, checking preflight memory and I/O gating, the on/off sequencing with the GPU session and VM shutdown, and rollback behavior, all with injected or faked side effects.
- `src/forge-pause-callers.test.js` -- This test file pins the guards that stop a Forge GPU pause (ForgePauseError) from being converted into a degraded result or permanent state in the plan critique, grounding, premise-check, and sweep callers.

## friction

- `src/friction-report.js` -- JavaScript module that files friction reports to a JSON store, routing each to a manager from src/chain.json or to the CEO when a role has no line in the table.
- `src/friction-report.test.js` -- This file is a Node.js test suite that checks how friction reports are filed, routed through a chain of managers, and stored in a JSON file, and it ends mid-test.

## gate

- `src/gate-override.js` -- Defines gate codes and helper functions for finding and recording owner overrides of task gates.
- `src/gate-replay-runner.js` -- Runs user-supplied gate functions from an unreviewed diff inside a sandbox, normalizing each result into flagged or not-flagged, then reports the outcome for the before and after versions.
- `src/gate-replay.js` -- Replays a unified diff's newly added or changed exported gate, guard, or check functions over past task corpora to count how many merged tasks they would wrongly flag.
- `src/gate-replay.test.js` -- Tests for the gate replay feature: they check that candidate gate functions are found in a git diff and that gate results are classified correctly, using temporary repos and a fake pipeline corpus.

## gateway

- `src/gateway-budget.js` -- Node.js module that checks a cloud gateway's /meter endpoint for an exhausted hourly token budget, exits with code 3 when spent, and logs and notifies once per episode.
- `src/gateway-budget.test.js` -- This is a Node.js test file that checks a gateway token-budget module, covering budget parsing, a '/meter' HTTP fetch, and recording of budget-hit episodes to a state log.
- `src/gateway-control.js` -- Starts and stops the cloud-providers gateway systemd user unit that serves a cloud lane, locating it by matching the lane's OLLAMA_URL port.
- `src/gateway-control.test.js` -- This file is a Node.js test suite that checks gateway-control functions (gatewayUnitFor, isGatewayActive, startGateway, stopGateway) using fake systemctl runners, and it also asserts that the worker-cloud lane maps to cloud-providers-gw1.service.

## generation

- `src/generation-priority.test.js` -- Test file for the task generation CLI, checking that higher-priority sources still generate tasks when lower-priority work fills the lane slots, and that hub-tier and title-handling rules hold.
- `src/generation-throttle.js` -- Throttles background task generation so pending tasks never exceed live worker lanes, with priority-aware blocking per source.
- `src/generation-throttle.test.js` -- Tests for the generation throttle logic, checking how live worker lanes and in-flight task priorities decide whether new task generation gets blocked.

## get

- `src/get-grounding-source-integration.test.js` -- It's an integration test that checks get-grounding-source.js includes recorded tool/command output (exit code and stdout) from a task's draftAttempts toolCallLog.
- `src/get-grounding-source-recorded-output.test.js` -- Tests that values from commands run during a task, like exit codes and stdout, are extracted as fact-check grounding.
- `src/get-grounding-source.js` -- The file is a Node.js module that assembles grounding source text for a fact-check pass, registering built-in task sources and extending grounding via 'groundingFields' or 'extractGrounding', and includes a CLI that writes grounding text to stdout.
- `src/get-grounding-source.test.js` -- Node.js test file that checks extractLiveRepoGrounding and refreshFetchedFileContent from get-grounding-source.js, covering file fetching, path-traversal refusal, truncation, and file-count caps.

## ghost

- `src/ghost-debt.js` -- Files a deduplicated "ghost debt" finding, keyed by failure signature, for failure classes the pipeline cannot automatically recover from.
- `src/ghost-debt.test.js` -- Unit tests for ghost-debt.js, checking that unclassifiable failures are filed once as deduped, time-windowed side-findings tagged to the ghost-in-the-machine concept.

## git

- `src/git-env.js` -- Shared helper module that sets non-interactive git environment variables and provides a synchronous 'runGit' wrapper with a configurable timeout.
- `src/git-error-classifier.js` -- Classifies git clone and fetch error output into failure categories such as DNS, network, authentication, or not-found, using pure phrase matching.
- `src/git-runner-diverged-main-error.test.js` -- Tests that the DivergedMainError class in git-runner carries its reason, localOnly, and remoteOnly fields and keeps its diverged-branch error message.
- `src/git-runner-lock.test.js` -- This test file checks that the git fetch runner clears stale ref locks, retries lock errors up to three attempts with backoff, and handles timeouts correctly, using a real throwaway repo with fake exec and sleep.
- `src/git-runner-main-gate.test.js` -- Tests that verify every path by which git-runner.js writes to the remote main branch is gated behind the main-push readiness check.
- `src/git-runner-merge-driver-preflight.test.js` -- Tests that check git-runner.js warns when .gitattributes names a merge driver that is not configured in the clone.
- `src/git-runner-push-timeout.test.js` -- Tests that a timed-out git push counts as successful only when the remote branch tip matches the local tip.
- `src/git-runner-return-branch.test.js` -- This file is a Node.js test suite with four cases that run real git in temporary repositories to check that a wrapper returns the working tree to its starting branch after a push-after-rebase retry, covering conflicts, uncommitted files, a missing start branch, and a failed return.
- `src/git-runner-stale-rebuild.test.js` -- Tests for the rebuild of stale stacked git branches, covering commit filtering, force-with-lease pushes, and rescue-branch and conflict handling.
- `src/git-runner-timeout.test.js` -- Tests that the git runner's configurable timeout (default 60 s, set by an environment variable) is applied correctly, and that only timed-out fetches are retried with a longer limit.
- `src/git-runner.js` -- A JavaScript module that provides injectable git operations for apply-task.js, with real and fake runner adapters, commit and branch-reset helpers, and retry and lock-error handling for git commands.
- `src/git-runner.test.js` -- This test file checks the real git adapter's resetToMain() behavior against temporary git repositories, covering stash, auto-restore, and fallback handling on stash timeout.

## github

- `src/github-readonly.js` -- A plain Node.js CommonJS helper that safely reads GitHub repository data through the GitHub API, with host-pinned redirects, token redaction, input validation, and caching.
- `src/github-readonly.test.js` -- Unit tests for the GitHub read-only client, covering host pinning, redirect safety, token redaction, path validation, rate limits, caching, and tool registration.

## gpu

- `src/gpu-arbiter-critical.test.js` -- This Node.js test file, cut off mid-assertion, contains tests for a GPU arbiter's critical class, using child processes, temp directories, and a queue-ordering check.
- `src/gpu-arbiter.js` -- The file is a JavaScript module that acts as the single arbiter for local GPU model access, using priority classes, cross-process cancellation, and a unified status view built on single-flight-lock.js.
- `src/gpu-arbiter.test.js` -- This file is a Node.js test suite for a GPU arbiter module, covering acquire/release, priority ordering, cancelBelow, and holdPlace behavior using child processes.
- `src/gpu-capacity.js` -- Computes GPU-aware context-window sizes and call-timeout budgets from live measurements, replacing hand-tuned magic numbers.
- `src/gpu-capacity.test.js` -- Unit tests for the GPU capacity helpers that size Ollama's context window (num_ctx) and request timeouts based on available VRAM.
- `src/gpu-guard.js` -- Guard script that checks GPU VRAM headroom before local-model calls and safely frees idle ComfyUI or managed apps, while respecting ComfyUI leases.
- `src/gpu-guard.test.js` -- Unit tests for gpu-guard.js's ensureGpuHeadroom() that use injected fakes to check GPU VRAM headroom handling without needing a real NVIDIA GPU or TheAgent.
- `src/gpu-vram.js` -- Provides a best-effort live GPU VRAM query via nvidia-smi, returning null on failure so callers fall back to fixed defaults.

## grep

- `src/grep-codebase-tool.js` -- Provides a dependency-free, read-only codebase search tool that a planning pass can call, with directory resolution, file-type filtering, and a capped number of matches.
- `src/grep-codebase-tool.test.js` -- Tests for the grepCodebase tool, checking exact and multi-token matching, file-path and extension handling, allowlisted directories, and context lines.

## grounding

- `src/grounding-match.js` -- A JavaScript module exporting matchCitedValue, which checks whether a cited value appears as a whole token in a window of text or, failing that, in a full source read through a callback.
- `src/grounding-policy.js` -- This file is JavaScript code that defines a grounding policy with functions for fallback search strategies, empty-implementation labeling, and removing unsupported file citations from drafts.
- `src/grounding-recheck-sweep.js` -- A JavaScript module that re-runs whichever grounding postImplementCheck is registered for a blocked task against its existing implementResponse, releasing it to approved, granting one redraft, or escalating on a second failure.
- `src/grounding-recheck-sweep.test.js` -- This test file sets up temporary task pipelines and checks that the grounding recheck sweep leaves drafts in blocked/ or moves them to approved/ based on stubbed verification results and a registered test source.
- `src/grounding-recovery.js` -- This file exports a pure 'decideGrounding' function that returns a grounding action for a zero-hit search, choosing between grounded, next-scope, or closed-empty-search based on hits, tried scopes, and a scope ladder.
- `src/grounding-resolver.js` -- JavaScript module that exports resolveGrounding, which returns source and content from an adhoc task's promptContext.rawText and throws named errors for unknown kinds or invalid rawText.
- `src/grounding-rule.js` -- Source code for a function, groundingRule, that builds a plain-text instruction telling a drafter how to handle ALLCAPS_UNDERSCORE values, URLs, placeholders, and compile status.
- `src/grounding-scope.js` -- Lists every file under a repo root as sorted, repo-relative, forward-slash paths, skipping symlinks, with no filters, caps, or content reads.

## group

- `src/group-b-worktree-diff.js` -- Shared helper that applies a Group-B JSON diff to an isolated git worktree and captures the result as a unified diff for landing on the real repo.
- `src/group-b-worktree-diff.test.js` -- Tests that verify a git-worktree diff capture module, including edge cases like whitespace-only context lines and NUL-byte files that git treats as binary, against real throwaway repositories.

## health

- `src/health-ledger-backfill.js` -- A one-shot script that backfills missing daily health-ledger rows from model-stats.db and the pipeline history log, read-only, appending one row per absent day.
- `src/health-ledger-backfill.test.js` -- It's a Node test file that checks the health-ledger backfill script writes one schema-valid row per missing day from a seeded model-stats database and pipeline log.
- `src/health-ledger-collector.js` -- Collects today's UTC-dated health-ledger row by calling the schema's appendRow, with an optional injectable clock for testing.
- `src/health-ledger-schema.js` -- A JavaScript module that defines the schema, validator, and append-only writer for the daily health ledger rows that tuning loops produce.
- `src/health-ledger-schema.test.js` -- Tests pinning the row schema and item, note, and verdict.inputs contents for the health-ledger schema validator, with one mutation-style guard test per validation rule.
- `src/health-metrics.js` -- Health-metrics module computing queue bucket counts, requeue rates by cause, and per-source ship rates with Wilson lower bounds.
- `src/health-metrics.test.js` -- Tests for the health-metrics module, checking its bucket counts, requeue rates, ship rates, and Wilson lower-bound calculations against synthetic data.

## heartbeat

- `src/heartbeat-loop.test.js` -- It's a test file that checks the watchdog heartbeat loop keeps writing beats during slow sweeps, stops when the watchdog exits, and is started before the main loop in queue-watcher.sh.
- `src/heartbeat-pass-contract.test.js` -- This test file checks that every pass label used by maybeLocked and maybeLockedOn call sites is in the approved currentPass allowlist, and it tests writeHeartbeatFile's acceptance and rejection of pass labels.
- `src/heartbeat-thresholds.js` -- Shared module that defines the heartbeat staleness and worker zombie-process timeout thresholds, so other scripts use one source of truth.
- `src/heartbeat.js` -- Node.js module that writes a worker's heartbeat file (instances/<instanceId>.json) with process liveness and queued/working status, preserving stateSince and daemonPid across writes, and validating currentPass against an approved set.
- `src/heartbeat.test.js` -- Unit tests for heartbeat.js verifying that writeHeartbeatFile writes the correct status, pid, and timestamps, and preserves or carries forward fields like stateSince, startedAt, and daemonPid.

## hit

- `src/hit-count-gate.js` -- Checks a draft's "grep returns N hits" acceptance criteria deterministically before model review, blocking mismatched drafts without spending a model call.
- `src/hit-count-gate.test.js` -- A Node test suite that checks the review stage's grep hit-count gate, confirming it blocks mismatched counts before the model reviewer runs and stays a no-op when counts match.

## host

- `src/host-pause.js` -- Provides a lane's model-host pause check, so wok lanes stop model calls while the remote node serving them is paused for site traffic.
- `src/host-pause.test.js` -- A Node.js test file that checks host-pause detection through a node registry, lane-to-node lookup, pause watching, CLI exit codes, and registry pausedSince tracking, and the text is cut off at the end.

## hub

- `src/hub-add-piece.js` -- Adds a follow-up piece to an already-coordinating hub (or attaches an existing child) and records it in the hub's subTasks list so the hub's readiness and checklist stay accurate.
- `src/hub-add-piece.test.js` -- Tests for addPieceToHub, which attaches a follow-up piece to an already-coordinating hub so the hub's checklist and readyToMerge wait for it.
- `src/hub-apply-routing.js` -- Provides the default, swappable hook that applies a coordinating hub's result to a task record, setting its subtasks, progress, hub serial and label, owner gates, and parent hub.
- `src/hub-apply-routing.test.js` -- Unit tests verifying how hub task outcomes are applied to tasks, including sub-tasks, hub labels, parent hubs, owner gates, and swappable routing.
- `src/hub-done-refresh.js` -- Refreshes a hub's subTask status in place when one of its pieces lands in queue/done/, so the next piece can be claimed without waiting for a coordinator sweep.
- `src/hub-done-refresh.test.js` -- Tests that verify a finished pipeline task refreshes its parent hub so the next sibling is unblocked, plus edge cases where no hub exists or the record lacks hub fields.
- `src/hub-label-lookup.js` -- Looks up HUB#### labels by filename only across queue state directories, returning the matching directories without reading file contents or caching anything.
- `src/hub-label-lookup.test.js` -- Tests that verify a hub label lookup finds task files by filename alone, without reading file contents, and handles missing or malformed labels.
- `src/hub-merge-integrity.js` -- Pure helper module that checks whether merged pieces have their commits in the landed set or a live branch, plus one function that reads that set from a JSON file.
- `src/hub-merge-integrity.test.js` -- Tests that verify a hub-merge integrity check only allows a piece to be marked merged when its commit has landed or a live branch exists.
- `src/hub-prerequisites.js` -- Holds a piece until the other hub labels it lists are merged, ignoring stale, unknown, or self-referencing labels.
- `src/hub-prerequisites.test.js` -- Tests that the hub-prerequisites module correctly holds tasks until prerequisite hubs leave the coordinating queue, failing open after seven days or when labels are invalid.
- `src/hub-priority.js` -- Hub-priority ordering logic for coordinating hubs, letting operators set an integer 'hubPriority' so the dashboard and worker claim path agree on which hub to work on next.
- `src/hub-priority.test.js` -- Unit tests for hub-priority.js, covering how hubs are ranked and ordered for the Hub Tasks tab and the worker claim path.
- `src/hub-retire-gate.js` -- Pure decision function that determines whether a coordinating hub can be retired, based on whether its pieces are built, waived, or blocked by clarification questions.
- `src/hub-review-detection.js` -- Provides the default decompose/split-proposal detection predicate for review-task.js, with a swappable hook so future plugins can supply their own proposal-detection logic.
- `src/hub-review-detection.test.js` -- Unit tests verifying the decompose/split proposal detection logic and the swappable default implementation in hub-review-detection.js.
- `src/hub-serial.js` -- Assigns each hub a monotonic serial number and labels its title and member IDs (e.g. HUB0007, HUB0007-02-slug) for recognizability.
- `src/hub-serial.test.js` -- Test file that checks HUB serial numbering, hub and member ID and title formatting, queue sub-task creation, and backfilling serials for older hubs.
- `src/hub-status-grounding.js` -- Builds prompt grounding for decomposed hub tasks, pairing sibling hub statuses with freshly verified on-disk file checks.
- `src/hub-status-grounding.test.js` -- Unit tests for the hub-status-grounding module, checking that it correctly reports whether decomposed sibling files exist on their stacked branch.
- `src/hub-stickiness.js` -- Checks whether a candidate task's hub (its stacked branch) is held by another node through a live lease, without writing any records.
- `src/hub-stickiness.test.js` -- Unit tests for the 'isHubBlocked' function in 'src/hub-stickiness.js', checking that a task is blocked only when another node holds an unexpired lease on a task from the same stacked branch.

## hygiene

- `src/hygiene-inventory.js` -- Joins scanner flags, candidate docs, and task queue states into a read-only, side-effect-free inventory of the hygiene backlog for the dashboard's Hygiene tab.
- `src/hygiene-inventory.test.js` -- Tests for hygiene-inventory.js, checking the read-only backlog view behind the dashboard's Hygiene tab against real files and a bare git repo.

## id

- `src/id-registry.js` -- Defines a factory function, createIdRegistry, that builds a registry storing frozen definitions keyed by a validated id, with register, unregister, get, snapshot, and subscribe methods.
- `src/id-registry.test.js` -- This file contains Node.js tests, using the node:test runner, for a createIdRegistry module that checks id validation, freezing, snapshots, subscriptions, validation hooks, and unregistering.

## implement

- `src/implement-checkpoint.js` -- This JavaScript module classifies implement-pass stops, and reads, writes, and archives JSON checkpoint files and checks draft diffs.
- `src/implement-citation-list.js` -- Builds a closed, sorted list of repo-relative file paths with allowed extensions for citation, and renders it as a prompt block.
- `src/implement-citation-list.test.js` -- Unit tests for the 'buildClosedCitationList' and 'renderAllowedCitationsBlock' helpers in 'implement-citation-list.js', including a check that the allowed extensions match 'PATH_EXT_RE' in 'fact-checker.js'.
- `src/implement-requeue.js` -- The file defines a pure function that returns a requeue record with count, limit 2, label, and escalate fields.
- `src/implement-stop-reason.js` -- A pure JavaScript module that classifies an implement-pass stop reason, returning 'budget-exhausted' when turns are used up or otherwise the validated endClass, or 'unknown' for invalid input.

## incident

- `src/incident-amplification-marker.js` -- Defines the AMPLIFY marker convention, which lets a confirmed root cause trigger a deliberate, capped broad grep sweep for the same missing concept, with parsing delegated to a shared helper.
- `src/incident-amplification-marker.test.js` -- Tests for the incident-amplification marker module, covering injecting the AMPLIFY instruction and parsing AMPLIFY/QUERY/DIR/EXCLUDE request blocks out of model responses.
- `src/incident-amplification.js` -- Runs a broad codebase grep for a confirmed root cause and files each matching call site as its own side-finding, without fixing anything.
- `src/incident-amplification.test.js` -- Tests for the incident amplification sweep, checking that it finds matching code sites, files one side-finding per site, skips excluded files, and handles missing inputs or no matches gracefully.

## infra

- `src/infra-attribution.js` -- Attributes infra-shaped worker-lane failures (timeouts, unreachable hosts, empty output) to the lane rather than the task and records them in the per-lane health store.
- `src/infra-attribution.test.js` -- Tests the infra-attribution module by simulating the worker's requeue gate to verify lane-attributable and task-attributable infra failures are counted and blocked correctly.
- `src/infra-error-requeue.js` -- This JavaScript module exports two functions that parse a comma-separated list of blocker-type strings and check whether a given blocker type matches an accepted type, both normalizing by trimming and lowercasing.
- `src/infra-error-requeue.test.js` -- This test file checks that 'isInfraErrorBlockerType' and 'parseInfraErrorBlockerTypes' handle case, whitespace, empty entries, and non-string or non-array inputs correctly.
- `src/infra-fault-detector.js` -- The file exports a 'classifySession' function that validates worker telemetry and labels a completed record as intentional tools-disabled, worker-infra-fault, or normal.
- `src/infra-fault-detector.test.js` -- A Node.js test file that checks a 'classifySession' function's labels for worker-infra-fault, normal, and tools-disabled-intentional sessions, plus TypeError validation and retry-budget tagging.

## instances

- `src/instances-dir-consistency.js` -- Guards against split instances directories by checking whether GPU-touching processes resolve the same shared instances dir, via pure helper functions.
- `src/instances-dir-consistency.test.js` -- Tests that verify the instances-directory resolution logic and detect mismatches between processes pointing at different agent-manager instance directories.
- `src/instances-dir.js` -- Returns the shared runtime-state directory for a lane (heartbeats, GPU locks, priority markers), pinned to one location via AGENT_MANAGER_INSTANCES_DIR so borrowed projects don't split it.

## io

- `src/io-avoidance-prompts.test.js` -- This test file checks that the shared prompt-instruction lines for the plan, implement, and review steps are correctly wired into their prompts, and that the model-reload and I/O-avoidance annotations are in place.
- `src/io-churn-detector.js` -- CLI entry point that scans a git diff or repository for model-reload (I/O churn) mistakes, reporting new versus annotated findings with optional failure exit codes.
- `src/io-churn-detector.test.js` -- Test file for the I/O churn detector, checking that it flags Ollama num_ctx, keep_alive, unload, and direct model-call patterns in added diff lines while honoring io-ok annotations and skip rules.

## job

- `src/job-type-counters.js` -- Cumulative per-job-type run counters, persisted to a JSON file, incremented on task creation and reset all at once.
- `src/job-type-counters.test.js` -- Tests that verify the job-type counter module's increment, read, and reset behavior using temporary counter files.

## json

- `src/json-fence.js` -- Shared helper module that parses JSON from local-model output, tolerating markdown code fences and surrounding prose, for the group A and B appliers.
- `src/json-fence.test.js` -- Unit tests for json-fence.js, which parses JSON from model output that may be wrapped in code fences or surrounded by prose.

## keep

- `src/keep-alive.js` -- Defines the single source of truth for Ollama's keep_alive value, ensuring the local model never unloads by enforcing a minimum expiry of 8760 hours.
- `src/keep-alive.test.js` -- Tests for keep-alive.js, checking that resolveKeepAlive and parseKeepAliveMs choose or reject duration values correctly, defaulting to never-expire.

## known

- `src/known-fixed-failures-review-404.test.js` -- A Node.js test file that checks a known-fixed-failures entry, 'review-404-from-non-model-url', re-admits parked tasks whose review calls returned "Ollama HTTP 404" from non-model URLs, while 500 errors and model-not-found 404s are not matched.
- `src/known-fixed-failures.js` -- A JavaScript module that defines known-fixed failure entries and helper functions to detect when stuck tasks can be requeued after their underlying fixes land, though the file is truncated mid-comment.
- `src/known-fixed-failures.test.js` -- A JavaScript test file that runs Node tests for known-fixed failure entries, checking that specific failure scenarios match or do not match their entries and cleaning up temporary directories afterward.

## lane

- `src/lane-endpoint-health.js` -- Probes each lane's Ollama server once with a short-timeout, read-only GET to its model-list endpoint to report reachability, without running inference or loading models.
- `src/lane-endpoint-health.test.js` -- Tests that verify the 'checkLaneEndpoints' health checker correctly probes Ollama-style '/api/tags' endpoints and reports each as reachable or unreachable, including timeouts and errors.
- `src/lane-gateway-map.js` -- Maps cloud lane IDs to the systemd user units that serve them, so the gateway-control module can pin lanes to gateways.
- `src/lane-gateway-status.json` -- It maps the "worker-cloud" lane to its gateway service (cloud-providers-gw1.service at http://127.0.0.1:7450) and records that it is available.
- `src/lane-health.js` -- This file is a Node.js lane health probe that periodically sends a fixed generation prompt to each lane's endpoint, records tokens per second, and flags degraded lanes against a baseline.
- `src/lane-health.test.js` -- This is a Node.js test suite for the lane-health module, checking how it assesses, probes, and reports the health and throughput of worker lanes.
- `src/lane-idle-meter.js` -- The file is an idle-time meter that computes busy, on, and idle hours per lane per UTC day, classifying idle reasons from lane state and heartbeat signals.
- `src/lane-idle-meter.test.js` -- Test suite for the lane idle meter, checking that busy and idle hours add up, idle reasons are attributed correctly, unknown statuses stay unknown, and cost per busy hour is computed only for numeric prices.
- `src/lane-reconcile.js` -- Computes which worker lanes to start, stop, or skip by comparing desired lanes (with reviewer daemons) against currently live lanes, honoring a kill switch.
- `src/lane-reconcile.test.js` -- Unit tests for the 'reconcileLanes' function, checking that it correctly decides which worker and reviewer lanes to start, stop, or leave alone based on desired config, live heartbeats, and the hotplug kill switch.
- `src/lane-scope-filter.js` -- Filters tasks by lane scope rules, matching project and raisedFrom prefix allowlists while exempting tasks pinned to the current instance.

## lanes

- `src/lanes-one-shot.test.js` -- Tests that verify how one-shot cloud lanes, loaded from a temporary folder, are added to the lane list and handled by the lock key logic.
- `src/lanes.js` -- A JavaScript module defining the pipeline's worker lanes, one per GPU endpoint, sourced from the host GPU, a legacy P40 config, and a JSON lanes registry.
- `src/lanes.test.js` -- This file is a Node.js test suite that checks the lane registry functions in lanes.js, covering GPU slug parsing, lane creation from environment variables and a lanes.json registry, and task-class allowlists.

## lease

- `src/lease-ledger-events.test.js` -- This file is a Node.js test suite that checks the lease ledger's behavior: default one-hour lease duration, the six allowed task events, merge and release handling, and lease renewal or expiry during settlement.
- `src/lease-ledger-prune.js` -- Selects finished lease rows older than a given number of days for pruning in a read-only dry run, never deleting or modifying anything.
- `src/lease-ledger-prune.test.js` -- Tests for selectPrunable, which decides which finished or expired lease-ledger rows are old enough to prune while keeping lent rows and rows without a parsable finish time.
- `src/lease-ledger-settle.test.js` -- Tests that a lease-ledger settlement routine renews, reclaims, or closes leases on in-progress or merged answers, and detects orphaned leasedTo entries.
- `src/lease-ledger.js` -- Stores and manages lease records in leases.json that lend tasks to nodes, track their state and expiry, and settle expired leases.
- `src/lease-ledger.test.js` -- Tests for the lease ledger module, covering lending, expiry, returning, and CLI behavior for leases stored in leases.json.
- `src/lease-settle-timer.js` -- Manages one-shot per-lease settle timers that arm, re-arm, and disarm callbacks at a lease's expiry time, clamping delays to the setTimeout maximum.

## lend

- `src/lend-task.js` -- This JavaScript file defines a client that lends a wok task to a node by taking a lease and POSTing it to the node's intake, then stamps 'leasedTo' on the record or cancels the lease on failure, and includes a reclaim routine that expires leases and clears 'leasedTo'.
- `src/lend-task.test.js` -- This JavaScript test file checks the lendTask function's behavior for posting tasks and leases to a node with a bearer token, handling failures, refusals, and queue lookups.

## live

- `src/live-checkout-drain.js` -- The file is a Node.js module that drains the live checkout pipeline by restarting it once all worker lanes are idle, using a pause marker and a pending-restart record.
- `src/live-checkout-drain.test.js` -- Its a test file for the live-checkout drain logic, checking that pending pipeline restarts wait for idle lanes, respect foreign pauses, and clean up correctly.
- `src/live-checkout-drift.js` -- Checks whether a local git checkout's HEAD is current, ahead, behind, or diverged from origin/<branch>, using read-only git commands and exiting with a status code.
- `src/live-checkout-drift.test.js` -- Tests for the live-checkout-drift module, checking that 'checkDrift' correctly reports whether a git checkout is current, ahead, behind, diverged, or in error relative to origin.
- `src/live-checkout-publish.test.js` -- A Node.js test file that uses real temporary git repositories to check that moves of origin/master trigger publishing of the node code bundle, with tests covering the publish gap, the HOLD file, and the publish folder settings.
- `src/live-checkout-restart-rule.js` -- Decides which units and pipeline must restart after a fast-forward checkout, based on which repo paths changed (src/, scripts/, python/ trigger restarts; docs and dashboard do not).
- `src/live-checkout-restart-rule.test.js` -- Tests that verify which changed file paths trigger unit and pipeline restarts in the live checkout restart rule.
- `src/live-checkout-sync-pipeline.test.js` -- This Node.js test file checks that the live checkout sync correctly starts and restarts the pipeline drain after a fast-forward, depending on which files changed and the sync mode.
- `src/live-checkout-sync-restart.test.js` -- Tests for the registry and intake systemd unit restarts that run after a live-checkout fast-forward in src/live-checkout-sync.js.
- `src/live-checkout-sync.js` -- The file is a Node.js module whose header comments describe syncing a live git checkout to origin/<branch> via fast-forward merge, restarting units, and publishing code, gated by environment variables.
- `src/live-checkout-sync.test.js` -- This file is a Node.js test suite that checks a live checkout sync function, covering fast-forward, dry-run, and dirty-checkout cases using temporary git repositories.

## llama

- `src/llama-spec.js` -- This file defines a shared 'llamaSpec' function that builds the llama-server command line, arguments, readiness regex, and GPU environment variables for a given model blob.
- `src/llama-supervisor-config.js` -- The file reads and validates a JSON supervisor config for a llama-server, checking required fields such as ports, binary path, and per-model settings, and throws an error naming any missing or invalid field.
- `src/llama-supervisor-server.js` -- This file is an Ollama-shaped HTTP endpoint in front of one supervised llama-server, and loads happen only via /supervisor/load and /supervisor/unload.
- `src/llama-supervisor.js` -- A JavaScript module that starts and stops a llama-server child process for one configured model through load() and unload() calls, tracking states from idle to failed.

## local

- `src/local-agentic-write-draft.js` -- This file is a JavaScript module that defines a local, multi-turn investigate-edit-verify draft tier, running in an isolated git worktree and capturing the resulting git diff.
- `src/local-agentic-write-draft.test.js` -- The file is a Node.js test suite for the adhoc tier-3 local write-agentic draft tier, covering its contract, its disabled kill switches, and stale-premise handling.
- `src/local-client-concept-build.test.js` -- Tests that verify local-client.js injects the CONCEPT-BUILD self-report prompt only when a conceptId is set, then extracts the report and records its tally on concepts.json.
- `src/local-client-forge-pause.test.js` -- This test file checks that local model calls pause and skip the GPU in-flight lock whenever a Forge session holds the ComfyUI lease, with a kill switch and fail-open cases.
- `src/local-client-images.test.js` -- It's a Node.js test file that checks the local Ollama client sends base64 images in the generate request body only when images are provided.
- `src/local-client-numctx.test.js` -- This Node test file checks that the local Ollama client always uses a pinned 'num_ctx' value, ignoring caller-supplied overrides unless an environment variable allows them.
- `src/local-client-prior-failures.test.js` -- Tests that verify the local client's 'call()' function reports earlier hard failures (such as a first-attempt HTTP 500) in 'priorHardFailures' when a retry succeeds, and returns an empty array when nothing failed.
- `src/local-client-resilience.test.js` -- Tests the resilience of local-client.js's call() and majorityVote() to hard call failures, such as network errors, non-200 responses, and timeouts, using a local HTTP stub server.
- `src/local-client-side-finding.test.js` -- Tests that verify local-client.js correctly injects, extracts, and files SIDE-FINDING blocks from Ollama responses, including edge cases around opt-outs and degenerate-response detection.
- `src/local-client-vote-tags.test.js` -- Tests that verify majorityVote in local-client.js tags each review vote with its provider (cloud or ollama) and the model used, and that caller-supplied answer formats are honored.
- `src/local-client.js` -- Node.js module that wraps the local Ollama HTTP API, adding explicit context and prediction limits, degenerate-output detection, retry logic, majority-vote judgment, and logging of degenerate attempts and hard failures.
- `src/local-client.test.js` -- A JavaScript unit test file for the detectDegenerate() function in local-client.js, containing assertions for empty, quirk, truncated-draft, repetition, non-ascii, and done_reason "length" cases, cut off mid-test.
- `src/local-cpu-sampler.js` -- A CPU sampler for the llama-server process that reads /proc and records pid, CPU seconds, threads, and token counts.
- `src/local-cpu-sampler.test.js` -- This file is a Node.js test suite with cases for a CPU sampler's stat-line parsing, pid lookup, and start/end call hooks, which it exercises against a fake procRoot.
- `src/local-draft-context-provenance.test.js` -- Test that checks a throwing context-provenance stamp in runPlanPass leaves the draft unblocked, skips setting contextProvenance, and records a non-fatal advisory history event and warning.
- `src/local-draft-grounding-refresh.test.js` -- Tests for the draft-time grounding-refresh fallback in local-draft.js, checking that it re-grounds stale file references, keeps the retry budget, and escalates when zero or multiple files match.
- `src/local-draft-plan-skip.test.js` -- This file is a Node.js test suite that checks when a deterministic checklist skips the plan pass, when a principles answer is recorded, and how new .sh files are handled.
- `src/local-draft-revise.test.js` -- Tests that verify the plan target guard's revise behavior, confirming it asks for a re-plan on the first missing-file attempt and blocks on repeat attempts.
- `src/local-draft-script-handler.test.js` -- This file is a Node.js test suite with six-ish tests that check how draftTask() handles script-registered handlers, covering recorded results, missing fields, thrown errors, unregistered sources, and stale git branch repairs.
- `src/local-draft-seed-reroll.test.js` -- Test file checking that 'attemptSeedReroll' leaves a non-gated task's initial plan result unchanged, skips re-rolling, and records one plan event and one history event.
- `src/local-draft-serial-intent-gate.test.js` -- This test file checks that the pre-dispatch gate's serial-intent check for the sequential-await-in-loop rule behaves correctly across shadow, on, and off modes and leaves other rules and malformed input unaffected.
- `src/local-draft-skip-named-change.test.js` -- This test file checks that the local draft planner skips the planning model call only when every acceptance criterion names an existing file, and otherwise records the decision in the task history.
- `src/local-draft.diff` -- This diff adds recovery logic that salvages complete sub-candidates from truncated split-mode JSON responses from the implement model and retries with smaller output when recovery fails.
- `src/local-draft.js` -- This file is a JavaScript draft-step script that runs claimed tasks through plan, implement, critique, and revision passes against a local model, then reports whether each result succeeded or was blocked.
- `src/local-draft.test.diff` -- Adds Jest-style tests for 'parseCandidateSplit' covering truncated split responses, checking recovery of complete sub-candidates versus returning invalid when fewer than two can be recovered.
- `src/local-draft.test.js` -- A JavaScript test file that stubs out stats recording, then runs focused tests of plan-path short-name resolution in a temporary git repository, checking whether a basename resolves to one full path or blocks.
- `src/local-throughput.js` -- It tracks this machine's recent real Ollama generation throughput per endpoint and model, so timeout calibration matches actual hardware speed instead of a stale constant.
- `src/local-throughput.test.js` -- It's a Node test suite that checks how the local-throughput module records and retrieves per-endpoint, per-model tokens-per-second estimates for Ollama timeouts.
- `src/local-tool-client-cloud-lock.test.js` -- The file is a Node.js test suite that checks cloud Claude model turns skip the local Ollama GPU lock while local models still take a draft ticket.
- `src/local-tool-client-cloud-timeout.test.js` -- A test file that checks a local tool client gives Claude models a long 'silence' timeout instead of 240 seconds, and that a local model keeps 240 seconds and an owner setting overrides the limit.
- `src/local-tool-client-depends-on.test.js` -- Tests for the queue_reviewed_task tool's dependsOn support, checking that valid dependencies are recorded and unknown or completed ones are handled correctly.
- `src/local-tool-client-flake-rollback.test.js` -- Regression test confirming that a poisoned prior turn in stored chat history is rolled back and regenerated, rather than retried unchanged, when Ollama returns a "no user query found" error.
- `src/local-tool-client-forge-pause.test.js` -- Tests that verify the tool loop in the local agentic client pauses before every turn when the Forge GPU lease is held, so it does not reload a model Forge has evicted.
- `src/local-tool-client-lock-holder.test.js` -- Contains three Node.js tests checking single-flight lock holder reports on timeout and record cleanup after release.
- `src/local-tool-client-repeat-stop.test.js` -- Test file that checks the local tool client stops a run when the model keeps repeating the same read-only tool call.
- `src/local-tool-client.js` -- This file is a JavaScript module that implements a multi-turn tool-calling loop for a plan pass, using read-only codebase search, file-reading, and directory-listing tools through Ollama's /api/chat endpoint.
- `src/local-tool-client.test.js` -- The file is a Node.js test file containing unit tests for the read_file and list_directory tools in local-tool-client.js, using temporary fixture directories.
- `src/local-tool-client.timings.test.js` -- Node test suite checking that per-turn timing data is reported correctly by runPlanWithTools, using a fake model seam instead of a real model.
- `src/local-tool-covering-tests.test.js` -- This file is a Node.js test suite of covering-test checks for the write_file and edit_file handlers, using temporary fixture repositories and verifying that coveringTests names match selectCoveringTests output.
- `src/local-tool-fs-tools.js` -- This JavaScript module defines filesystem tool helpers that resolve paths inside allowed repo roots, read files with line and character limits, and list directories with entry caps.
- `src/local-tool-fs-tools.test.js` -- This test file checks that a shell command in a linked git worktree skips the apply lock while commands in main checkouts, unclear roots, registered roots, and unreadable registries wait for it.
- `src/local-tool-task-tools-dismissal.test.js` -- Tests that verify when a reviewed task tool should dismiss a new task as a duplicate of an existing queued candidate and when it should queue the task instead.
- `src/local-tool-task-tools.js` -- This JavaScript module defines helper functions for reading, searching, and summarizing pipeline task files from a queue directory structure.
- `src/local-tool-task-tools.test.js` -- Tests for the searchTasksTool function, covering the similar option's ranking, body matching, and no-close-match notes for a fixture task queue.

## loop

- `src/loop-detector.js` -- Guards against reprocessing unchanged queue items by checking their fingerprint and last outcome, logging a notice once per unchanged sequence.
- `src/loop-detector.test.js` -- Tests that verify the loop detector skips unchanged queue items with the same outcome, re-arms them on requeue, edits, or merge-fixes, and logs one notice per unchanged sequence.
- `src/loop-watch.js` -- This JavaScript module reports, for each pipeline loop, its last result time, waiting work, and whether it has stopped.
- `src/loop-watch.test.js` -- The file is a Node.js test suite that checks a 'readLoops' function's handling of ledger files and pipeline queue directories, including staleness, unknown states, a 256 KB read cap, and error rethrowing.

## manager

- `src/manager-action-file-fix-home.test.js` -- This test file checks that a fix for the home project is filed in the home project's queue when a stalled task belongs to another project, and that an unregistered repo files nothing.
- `src/manager-action-file-fix.test.js` -- This file is a Node.js test suite that checks the 'file-fix' action route, covering filing a new fault, handling known faults, search failures, refused incomplete drafts, and routing to other registered repos.
- `src/manager-action-routes.js` -- This JavaScript file defines the dev manager's five actions as dashboard-route wrappers, including a dedupe-gate check, fix-draft validation, queue ownership lookup, and HTTP request helpers, and it states that it never calls the assign-task endpoint because that stops the lane.
- `src/manager-action-routes.test.js` -- A Node.js test file containing tests for action routes that answer, correct, pin, and move tasks, checking the HTTP methods, paths, and bodies each action sends, with the file truncated mid-test.
- `src/manager-action.js` -- The file is a JavaScript module that defines a closed list of dev-manager actions, refuses others by name, and records each action's outcome to task history through injected routes.
- `src/manager-action.test.js` -- This file is a Node.js test suite with many tests for a takeAction function, covering route results, HTTP 409 refusals, leave and premium actions, and rewrite behavior.
- `src/manager-assign.js` -- This file defines a 'pickAssignment' function that returns the first pending task whose dependencies are all merged, given one free lane, or null if none qualifies.
- `src/manager-assign.test.js` -- It is a Node.js test file that uses node:test and assert to check pickAssignment and pickNextPendingTask, covering dependency handling, lane assignment, and no-op cases on a temporary pipeline directory.
- `src/manager-check.js` -- The file is a JavaScript module whose onPieceFinished function reads a task's done record, checks its acceptance criteria against passed test files, and writes a managerCheck result back onto the record.
- `src/manager-check.test.js` -- This file is a Node.js test suite that checks 'onPieceFinished' and 'pass()' from 'manager-check.js' and 'stalled-task-question.js', covering criteria coverage, record handling, and event-driven behavior.
- `src/manager-report.js` -- Builds a three-part manager report of finished, stalled, and waiting question records and writes it as a text file to a given directory.
- `src/manager-stalls.js` -- It's a JavaScript module that exports a function, stalledWork, which lists entries whose state is in a given set of stopped states, with the id and the time each entered that state.
- `src/manager-stalls.test.js` -- This file is a Node.js test suite that checks the stalledWork function from ./manager-stalls, covering blocked and needs-clarification records, their since timestamps, and a check that manager-stalls.js contains no timer functions.

## manual

- `src/manual-close.js` -- A Node.js CLI that closes tasks or candidates whose work a human implemented outside the pipeline, by stamping them as superseded after verifying the commit has landed on the default branch.
- `src/manual-close.test.js` -- Tests that verify the manual-close script stamps archived pipeline task records as superseded by a commit on origin/main, and refuses invalid or local-only commits.

## mechanical

- `src/mechanical-move-registry.js` -- Registry module that lets each file-decompose producer register its own 'verifyMove' check, so the kernel can detect mechanical moves without hardcoding those kind names.
- `src/mechanical-move-registry.test.js` -- Unit tests for the mechanical-move-registry module, checking that registered move kinds and their verifyMove hooks decide whether a task is a verified mechanical move.

## mem

- `src/mem-guard.js` -- Host-RAM headroom guard that asks ComfyUI to unload models when memory is low, and tells local-model lanes to yield the tick if pressure persists.
- `src/mem-guard.test.js` -- Unit tests for mem-guard.js, using injected fake memory readings and ComfyUI calls to check RAM and swap pressure detection, including the 2026 incidents, without depending on the machine's real memory.

## merged

- `src/merged-work-open-fallback.test.js` -- This file is a Node.js test suite that checks two behaviors of a sweep function: reading the done folder directly when the finished-records index fails to open with a FINISHED_RECORDS_OPEN error, and rethrowing other open errors unchanged.
- `src/merged-work-sweep.js` -- A Node.js watchdog script that periodically checks completed tasks marked as merged, verifies via git ancestry and content checks whether their landing commits are present in main or master, and files findings through a side-finding inbox.
- `src/merged-work-sweep.test.js` -- This file is a Node.js test suite with cases for a merged-work sweep, covering SHA extraction, ancestry checks, and inbox findings for lost work.

## migrate

- `src/migrate-history-status-note.js` -- One-off script that rewrites legacy '{status, at, note}' task history entries to the canonical '{stage, at, detail}' shape, dry-run by default.
- `src/migrate-history-status-note.test.js` -- Unit tests for a one-off migration script that converts task history entries from the old { status, at, note } shape to the canonical { stage, at, detail } shape and checks the migration's behavior.

## model

- `src/model-capabilities.js` -- Defines a pure function that resolves a model's context length, reasoning, and input modalities from a metadata record, preferring the capabilities shape and falling back to the legacy modalities shape.
- `src/model-check.js` -- Checks local Ollama model files for GGUF malware, such as appended programs or download-and-run chat templates, before any call to the model.
- `src/model-check.test.js` -- Tests that a model-check module flags suspect Ollama model files (stray bytes, download commands in templates) and verifies clean models pass through to the HTTP calls.
- `src/model-inflight-lock.js` -- Creates per-call file locks that mark local-model Ollama calls as in flight, so a model swap cannot start while another model's call is still running.
- `src/model-inflight-lock.test.js` -- Tests for the model inflight lock module, checking that locks are acquired, released, listed, and expired as stale correctly.
- `src/model-load-timing.js` -- Helper module that pure-functionally converts Ollama model load durations into seconds and MB/s rates to measure model-swap read cost.
- `src/model-load-timing.test.js` -- Tests for a model-load timing module, checking that load throughput in MB/s is computed correctly and that missing or zero durations produce null values.
- `src/model-profile-registry.js` -- Registry module that stores named model profiles (bundles of backend and parameter overrides) for local and Claude clients, without itself changing any behavior until a task source opts in.
- `src/model-profile-registry.test.js` -- Tests for the model profile registry module, checking that profiles can be registered, retrieved, duplicate-rejected, cleared, and that override fields are preserved.
- `src/model-provider.js` -- Selects whether task drafting and voting run on the local Ollama model or Claude, based on per-source settings and model profiles.
- `src/model-provider.test.js` -- Unit tests verifying how 'model-provider.js' selects between the local and Claude backends per task source, plus reasoning-tier and model-profile precedence.
- `src/model-resident-cloud.test.js` -- Tests that a residency check skips cloud models entirely, sending no question, lock, or warm-up, while still warming up local models.
- `src/model-resident.js` -- This module ensures a model is loaded through a locked one-token warm-up, throwing ModelUnavailableError for refused or killed loads.
- `src/model-resident.test.js` -- This is a Node.js test file that checks a model-residency helper, covering warm-up locking, context-length matching, caching, and an OOM-kill load guard against a mocked Ollama API.
- `src/model-size.js` -- Computes a size tier and node scale for each workflow step's model, from the model's name or a cloud-model assumption, for the Workers graph.
- `src/model-size.test.js` -- Tests that check how model-size.js parses parameter counts from model tags, applies tier and scale rules for local, cloud, and script models, and picks the smallest model.
- `src/model-stats-client.js` -- Thin async wrapper that lets pipeline scripts record model call and outcome stats by running the model-stats-db.js CLI as a subprocess, failing silently so stats never break real work.
- `src/model-stats-client.test.js` -- Unit tests for the model-stats-client wrapper, verifying that per-call Anthropic API costs and instance IDs are recorded to and aggregated from a temporary SQLite database.
- `src/model-stats-db.js` -- Records each AI model call's timing, cost, outcome, and hardware details in a SQLite stats database, migrating its schema via node:sqlite.
- `src/model-strategies.js` -- Maps short model-tag names, such as qwen3-27b-q4 and qwen3-27b-q8, to real Ollama models for the LOCAL_AB_MODELS A/B comparison, with a pass-through for bare tags.
- `src/model-strategies.test.js` -- Unit tests verifying that the model-strategies registry resolves registered strategy names to their entries and treats unregistered model tags as bare names with no overrides.

## module

- `src/module-knowledge-coverage.test.js` -- Unit tests checking module-to-file coverage discovery, the 90% coverage threshold, and smallDiff mutation thresholds for module-knowledge.js.
- `src/module-knowledge.js` -- Core Node.js library providing front-matter parsing and writing, git-diff analysis, coverage discovery, and anti-hallucination validation for module documentation.
- `src/module-knowledge.test.js` -- Unit tests for the module-knowledge.js functions (validateDoc, diffToModules, queryByFiles, discoverCoverage, markStale), using a temporary git repo fixture with sample module docs.

## named

- `src/named-file-sizes.js` -- Finds the files a task names, reports their line counts and long functions against the project's size limits, and supplies the stacked-branch reader for hub tasks.
- `src/named-file-sizes.test.js` -- Its test file checks that named files in task text are sized (line counts, long-function detection, "not found" reporting) through the stacked-branch file reader.

## nc

- `src/nc-reasons.js` -- Defines the needs-clarification reason labels that signal a person may need to decide, plus helpers and a JSON export bridge for the Python dashboard.
- `src/nc-reasons.json` -- A JSON array of four reason codes, such as "design-decision" and "apply-failed," that label why a process stopped or was rejected.
- `src/nc-reasons.test.js` -- Test file checking that the design-decision and exhaustion reason labels are handled consistently across the shared list, dashboard copies, and the pipeline readers (blocked-drain, forensics, and others).
- `src/nc-relabel-catchup.js` -- A one-time CLI that relabels parked needs-clarification records still carrying the legacy 'design-decision' reason with their correct exhaustion label.
- `src/nc-relabel-catchup.test.js` -- Tests for the nc-relabel-catchup script, checking that legacy "design-decision" needs-clarification records are correctly reclassified into specific reason categories and left alone otherwise.

## needs

- `src/needs-clarification-escalation.js` -- The file defines a JavaScript function, escalateParkedPremium, that flags eligible parked premium records for owner clarification by pushing an advisory text into their history, with retry handling capped at three attempts.
- `src/needs-clarification-escalation.test.js` -- This file is a Node.js test suite with five tests for an escalateParkedPremium function, checking that premium parked records get one owner question, while non-premium, already-stamped, or flag-off records get none, and failed asks retry up to three times.
- `src/needs-clarification-triage.js` -- This file is a JavaScript triage sweep that sorts stuck needs-clarification tasks into requeue, archive, stamp-for-human, or leave-in-place buckets, and its header comment is cut off mid-sentence at bucket H.
- `src/needs-clarification-triage.test.js` -- Tests the needs-clarification triage logic, covering how held tasks are sorted into requeue or human-review buckets and how their regex matches are checked.

## next

- `src/next-claimable-task-script-lane.test.js` -- A Node.js test file that checks a script-provider lane is never offered review items by pickClaimableTasks, compares against a non-script control lane, and verifies lanes.js sets AGENT_MANAGER_LANE_PROVIDER=script in the script lane's env.
- `src/next-claimable-task.js` -- This file is a Node.js module that ranks and selects pending tasks for worker lanes to claim, including operator pinning and priority rules.
- `src/next-claimable-task.lane-scope.test.js` -- Unit tests for the lane scope filter, checking that tasks are matched or rejected by pinned-worker exemption, project allowlists, and raisedFrom prefixes.
- `src/next-claimable-task.superseded.test.js` -- Tests that verify superseded records with a "superseded by" replaced-by link are skipped by the task picker, while other records, including operator-pinned ones, remain claimable.
- `src/next-claimable-task.test.js` -- This Node.js test file checks the claim-ranking behavior of next-claimable-task.js, covering self-review allowance, lane counts, and pinned-worker overrides across pending and review task queues.
- `src/next-step-check.js` -- Checks open tasks that depend on a merged task, reporting Files paths absent from the base branch, unmerged earlier chain steps, and base test files calling exported functions not listed on the Files line.
- `src/next-step-check.test.js` -- This file is a Node.js test suite with cases for checkNextSteps and pass(), covering missing files, unmerged chain steps, and unnamed test files, but it is cut off partway through a test.

## node

- `src/node-address.js` -- Picks the LAN address first and falls back to the tailnet address by TCP-probing a service port, reporting which one answered.
- `src/node-address.test.js` -- Tests for node-address.js, checking that chooseAddress, tcpProbe, and main pick the LAN address first, fall back to the tailnet address, and validate arguments.
- `src/node-affinity.js` -- Decides whether a task leased to a specific node can be claimed by a worker on a given node, with the ledger owner ("wok") handling unleased tasks.
- `src/node-affinity.test.js` -- Tests that verify which worker node may claim a pending task, based on the task's lease and the AGENT_MANAGER_NODE_ID setting.
- `src/node-breaker.js` -- A self-contained circuit-breaker module that pauses a node after consecutive HTTP 429 provider errors and reports when to probe again.
- `src/node-breaker.test.js` -- Tests for the node-breaker module, checking provider-error detection, env-variable parsing, and the circuit breaker's open/close state and pause handling.
- `src/node-cap.js` -- It resolves a node's concurrency cap, falling back to an environment default, and counts its unexpired lent leases.
- `src/node-cap.test.js` -- This file is a Node.js test suite with six tests that check a 'resolveNodeCap' and 'countOutstandingLent' module, using stubbed registry and lease-ledger reads.
- `src/node-capabilities.js` -- Defines pure functions that read a node registry and report whether a node is review-capable or merge-capable.
- `src/node-capabilities.test.js` -- This file contains Node.js tests that check the 'nodeReviewMode' and 'isReviewCapable' functions against registry entries where 'reviewCapable' is absent, "false", or "true".
- `src/node-claim-concern.test.js` -- A Node.js test file that uses node:test to check that the node claim logic never offers a ceo_concern task, through both the lease scan and the dispatch-queue scan, and records it as skipped.
- `src/node-claim-dependson.test.js` -- Tests that verify claimNext() strips dependsOn from the lent task copy, adds verified dependsOnResolved ids and checkedAt, keeps dependsOn on the wok record, and withholds tasks with unfinished dependencies.
- `src/node-claim-named.test.js` -- Node-claim tests for claimNamed covering free-task claims and refusal cases such as questions, premium tasks, pinned tasks, blocked nodes, unmerged dependencies, and already-leased tasks, each using temporary directories.
- `src/node-claim-skip-premium.test.js` -- Unit tests for the AGENT_MANAGER_NODE_SKIP_PREMIUM setting, checking that premium tasks are refused or lent to a node depending on the flag.
- `src/node-claim-stamped-only.test.js` -- Tests verifying that the node-claim logic offers tasks only to nodes listed in the AGENT_MANAGER_NODE_STAMPED_ONLY variable, and only tasks stamped for them.
- `src/node-claim-widen.test.js` -- This is a Node test file that checks how the node-claim module's filter-source and allow-stacked settings widen which tasks a node may claim from a filtered pipeline directory, while confirming defaults stay unchanged.
- `src/node-claim.dispatch.test.js` -- This file contains Node.js tests for the dispatch-queue mode of 'claimNext' in 'node-claim.js', checking claimed records, leases, skipped entries, and the per-call retry limit.
- `src/node-claim.js` -- The file is a JavaScript module that lets a node claim the next eligible task from given pipelines, lease it, and enforce filtering, premium, and hold rules.
- `src/node-claim.test.js` -- A JavaScript test file using node:test and node:assert that checks the claimNext() function in src/node-claim.js across ranking, double-claim, filtering, dependency, and lease-ledger behaviour.
- `src/node-code-apply.js` -- Applies the bundle that wok published in latest.json to a node's git checkout, refusing non-git or dirty trees.
- `src/node-code-apply.test.js` -- Unit tests for 'src/node-code-apply.js', covering each branch with fake dependencies plus one end-to-end run against real temp repositories.
- `src/node-code-drain-no-pipeline.js` -- Returns true only when the machine has a real node ID and AGENT_MANAGER_CODE_RESTART_PIPELINE is exactly 'off', so the drain skips only the launch.sh step.
- `src/node-code-drain-restart-units.test.js` -- This file contains three Node.js tests for a 'restartUnits' function, checking that it returns both configured units in order, defaults to 'am-node-pull.service' when unset, and returns none when empty.
- `src/node-code-drain.js` -- The file is a Node.js module that gates code restarts by holding a node's pause marker, checking whether every lane heartbeat is idle or disabled and no drafting folder holds a task, and reporting ready, blocked, stuck, or waiting.
- `src/node-code-drain.lanes.test.js` -- This file is a Node.js test suite that checks drain-step and finish-drain behavior for restarting worker lanes, using temporary directories and injected stubs for systemctl and notifications.
- `src/node-code-drain.test.js` -- This is a Node.js test file that uses the built-in test runner to check the behavior of a code-drain step, covering pause handling, lane status, drafts, restarts, and stuck-state alerts.
- `src/node-code-drift.js` -- Compares each node's code version against wok's master sha to report whether it is current, behind, or unknown, and gates nodes that lag too far.
- `src/node-code-drift.test.js` -- Its unit tests for 'codeDrift', which reports how far each node's code SHA trails the master SHA, covering the current, behind, and unknown states and input validation.
- `src/node-code-gate.js` -- Before a node applies a bundle, this module clones it into a scratch directory, verifies the published sha, and runs 'node --check' on the update-loop files.
- `src/node-code-gate.test.js` -- This is a Node.js test file for the node-code-gate module, checking that a git bundle's JavaScript files pass syntax checks in a temporary clone and cleaning up scratch directories afterward.
- `src/node-code-publish.js` -- Builds the code bundle that nodes pull from refs/remotes/origin/<branch> via a scratch bare repo, and keeps the newest bundles per repo.
- `src/node-code-publish.test.js` -- This Node.js test file checks a 'buildBundle' and 'publishCode' module by stubbing git commands and asserting bundle creation, SHA verification, and temp-folder cleanup behavior.
- `src/node-code-pull.js` -- Gated entry point that pulls a published code bundle into a node's git checkout and plans a restart, doing nothing unless AGENT_MANAGER_CODE_PULL is set to dry-run or on.
- `src/node-code-pull.test.js` -- Tests that the pullCode function triggers a restart plan only when code is applied in "on" mode, using stubbed dependencies and fake filesystem, time, and command runners.
- `src/node-code-refresh.js` -- It's a pure decision function that decides whether to refresh a node's code by making at most one call to the import-repo-bundle.sh runner, returning 'noop', 'refused', 'refreshed', or 'failed'.
- `src/node-code-refresh.test.js` -- Unit tests for node-code-refresh.js, checking that the refresh logic skips no-op cases, refuses dirty or off-master trees, runs the import script once when needed, and reports failures without retrying.
- `src/node-code-restart-step.js` -- This file is a JavaScript module that runs one heartbeat step for a node code sync, draining, restarting, and judging or rolling back an update.
- `src/node-code-restart-step.test.js` -- This JavaScript test file, which the text shows is truncated mid-assertion, checks a code restart step's drain handling, rollback decisions, and a rollback that resets to a previous sha.
- `src/node-code-restart.js` -- Plans the restart of Node code after an applied update by reading the git diff, then writes a pending-restart record or audit line.
- `src/node-code-restart.test.js` -- Tests for planRestart in src/node-code-restart.js, covering restart decisions from changed files, dry-run and off modes, git and sha errors, and record handling.
- `src/node-code-rollback.js` -- JavaScript module that records code update markers, judges keep-or-rollback decisions, and resets git to a previous sha.
- `src/node-code-rollback.test.js` -- This file is a Node.js test suite that checks a code rollback mechanism, covering recording applies, restart confirmation, heartbeat judgment, and rollback decisions based on a deadline.
- `src/node-code-staleness.js` -- Pure, I/O-free module that decides whether a node worker's checked-out code is stale compared with the primary's checkout, based on commit dates and a configurable lag window.
- `src/node-code-staleness.test.js` -- Tests for compareCodeFreshness, checking how it classifies node and primary git commits as same-sha, behind, within-window, or unknown.
- `src/node-code-sync-run.js` -- Downloads a newer code bundle published by wok, gates and applies it to the node checkout, and records a rollback marker, all without restarting units or forcing git operations.
- `src/node-code-sync-run.test.js` -- Test file that checks the node code-sync runner's behavior: downloading, gating, applying, and refusing code bundles across its modes and failure cases.
- `src/node-code-sync.js` -- Decides whether wok has published newer code than the node's checkout and reports the sync decision, without downloading or applying anything.
- `src/node-code-sync.test.js` -- It's a Node test file that checks the node-code-sync module's logic for deciding whether to pull a new code bundle, including off/unconfigured modes, dry-run, version comparison, and skipping refused SHAs.
- `src/node-config.js` -- Reads a JSON nodes config file named by NODES_CONFIG_FILE and returns per-node settings for a given node id.
- `src/node-draft-pressure.js` -- Under swap-only critical memory pressure, this Node.js module decides whether small reviews of drafts built on another machine may run, and provides helpers to detect those drafts.
- `src/node-draft-pressure.test.js` -- This test file checks that a node draft waiting for review may run under critical memory pressure when only the swap backstop is exhausted, covering the decision logic, its CLI, and the review-runner.sh wiring.
- `src/node-generated-lease.js` -- Generates a lease for node-generated core-scope tasks so the generating node can claim them, and blocks candidate-fulfillment generation on non-ledger-owner nodes.
- `src/node-generated-lease.test.js` -- Tests that verify when a node may claim, lease, or generate task files, based on its AGENT_MANAGER_NODE_ID and the task source's scope.
- `src/node-heartbeat-sync.test.js` -- Unit tests for node-heartbeat.js, checking that the optional code sync, restart step, and lane feed run only when their environment flags are set and handle failures correctly.
- `src/node-heartbeat.js` -- The file is a Node heartbeat client that reports a machine's liveness and load to a registry intake, applies a global pause reply from wok, and prints one JSON line.
- `src/node-heartbeat.test.js` -- This test file checks that the node heartbeat script builds its payload correctly, including config parsing, free RAM calculation, pause state, and the loaded code SHA.
- `src/node-intake-server.js` -- A small HTTP intake server that lets a node's wok lend it tasks by writing authenticated task records into the local queue/adhoc directory, with a /status endpoint reporting pipeline state.
- `src/node-intake-server.test.js` -- Test suite for the node intake HTTP server, checking authentication, lease validation, address restrictions, and body-size limits when writing queued task records.
- `src/node-intake-status-repo-base.test.js` -- Unit tests for the node intake server's detectTaskState and resolveBase functions, checking how a task's merged status is determined from its recorded repo root, the base branch, and git results.
- `src/node-intake-status.test.js` -- This test file checks that the node intake status server reports each pipeline task's state correctly, including merged, blocked, and unknown cases, with its temp folders cleaned up afterward.
- `src/node-lane-feed.js` -- Feeds each task that wok stamped for this node onto a free cloud lane, pinning one task per lane from the heartbeat.
- `src/node-lane-feed.test.js` -- Node test suite for the node-lane-feed module, checking that free cloud lanes are fed the oldest stamped tasks, with pinning, skip, and error cases covered.
- `src/node-lease-age.js` -- Returns the oldest live lease for a given node from the lease ledger, reporting its task, age, and minutes remaining, or null if none.
- `src/node-lease-age.test.js` -- Unit tests for 'oldestLiveLease', which picks a node's oldest still-live lent lease and checks its age, time left, and input validation.
- `src/node-lease-handback.js` -- Hands back task leases held by this node for switched-off, idle lanes: it releases them with the registry and moves the local drafts aside.
- `src/node-lease-handback.test.js` -- Its test suite checks that a node-lease hand-back releases records stranded in off or idle worker lanes, moves them aside, and audits each outcome.
- `src/node-loaded-sha.js` -- Writes the current checkout's git HEAD sha to a per-unit JSON file at unit start and reads back the agreed sha across units.
- `src/node-loaded-sha.test.js` -- Unit tests for the node-loaded-sha module, checking that writing and reading the loaded git commit SHA behaves correctly across normal and edge cases.
- `src/node-outbox.js` -- Ships the node outbox logic that tells a worker whether it runs on a node, and picks the draft destination (node-review or node-outbox) via the command-line entry point.
- `src/node-outbox.test.js` -- It is a Node.js test file that checks the behavior of the node-outbox.js module's isNodeWorker, draftDestination, and main functions, plus its command-line exit codes.
- `src/node-package-send.js` -- A Node.js script that sends drafted records from a node's outbox to wok's package intake as version 2 record packages, moving sent, refused, and undeliverable records and writing backoff and history state.
- `src/node-package-send.test.js` -- A Node.js test file, cut off mid-sentence, that tests a script which sends queued JSON records from an outbox directory to a URL with a bearer token, moving sent records to a sent folder and checking usage, token, outbox and send-failure behaviour.
- `src/node-pipeline-dirs-sweep.test.js` -- This file contains two Node.js tests that scan the non-test JavaScript files under src/ to confirm that only src/node-pipeline-dirs.js reads AGENT_MANAGER_NODE_PIPELINE_DIRS directly.
- `src/node-pipeline-dirs.js` -- Decides which project pipeline directories the node registry serves to nodes, using an allow list (default all registered projects) minus a deny list, and reports whether each project is cloneable.
- `src/node-pipeline-dirs.test.js` -- Tests for resolving which node pipeline directories are served from a project registry, covering defaults, explicit lists, 'all', deny lists, and clone-ability reporting.
- `src/node-pull-entry.duplicates.test.js` -- A Node.js test file that uses temp directories to check duplicate-aware held-task counting and a pull-once claim flow, with several tests marked todo.
- `src/node-pull-entry.js` -- Node.js daemon dependency wiring for node-pull, providing ensureRepo, worker-free, pause-marker, and class-filter functions that count leased tasks and run repo setup in a child process.
- `src/node-pull-entry.test.js` -- A Node.js test file that uses node:test and assert to check held-task lists, blocked-task details, and blocked-detail planning for src/node-pull-entry.js, with temp directories and no network.
- `src/node-pull-stale.test.js` -- Tests that verify the node-code drift check blocks pulls when the node is more than 20 commits behind master and allows them otherwise.
- `src/node-pull-watchers.test.js` -- It's a test file that pins the drafting-folder watchers, per-worker watchers, watcher error logging, and safety timer of 'startDaemon' in 'src/node-pull.js', using injected fakes instead of real timers, filesystem watches, or network calls.
- `src/node-pull.arrive.test.js` -- This test file checks that pullOnce archives a task's old copies before writing the new copy, reports a refused write as "already queued," and logs a failed archive while still writing the record.
- `src/node-pull.background.test.js` -- Contains tests for pullOnce's background arrival path: immediate return, serialized arrivals per repo URL, and rejected-arrival failure handling.
- `src/node-pull.js` -- Node-pull module that requests work from a claim endpoint, writes returned tasks into a local adhoc queue, and handles retries, backoff, and give-up limits.
- `src/node-pull.recover.test.js` -- The file is a Node.js test suite that checks when a thrown claim fetch failure triggers the wok recovery step, using injected fetch and recovery fakes.
- `src/node-pull.shutdown.test.js` -- This test file checks that a 'shutting-down' registry event suppresses node recovery, a crash without that event does not, and the flag clears after a successful registry reply.
- `src/node-pull.test.js` -- A Node.js test file that tests a pull-and-claim module, covering the claim server request format, queued-task handling, and error backoff timing.
- `src/node-registry-behind.test.js` -- Test file verifying that the node registry sends one summary notice when a node falls behind for too long, one on recovery, and none for short or matching-heartbeat cases.
- `src/node-registry-claim-named-task.test.js` -- A Node.js test file with four tests that check how a POST /claim request with a named task behaves against injected fake claim functions, covering a matching claim, an unlendable task, a malformed task value, and an unnamed claim.
- `src/node-registry-intake-status.test.js` -- A JavaScript test file with seven tests checking that a node registry's heartbeat stores the intake.status value on the node record, keeping only the status and ignoring unknown values, using a temporary directory as a fake store.
- `src/node-registry-server-entry.test.js` -- Integration tests for the standalone node registry server, checking its listen-retry logic, pipeline-dir parsing, and recording of node events on the lease ledger.
- `src/node-registry-server-node-routes.test.js` -- Contains tests for the /claim, /event and /release node routes, with injected dependencies and temporary registry directories.
- `src/node-registry-server-release.test.js` -- It's a Node.js test file that checks the release endpoint of the node registry server, verifying that POST /release clears the task's leasedTo field, leaves other records untouched, and lets the task be claimed again.
- `src/node-registry-server-settle.test.js` -- This Node test file checks how the node registry server settles overdue lent task leases during '/claim' requests, covering merged, in-progress, unknown, and throwing-askNode outcomes.
- `src/node-registry-server.claim-lock.test.js` -- Tests that POST /claim retries a busy queue lock, then returns an idle answer or a 500 for other errors.
- `src/node-registry-server.claim-task.test.js` -- A JavaScript test file that checks the POST /claim endpoint routes named task requests only to claimNamed, rejects invalid task values with 400, and covers several reply cases.
- `src/node-registry-server.js` -- Node-registry HTTP server file defining endpoints for node heartbeat, skills-sha, claim, event, and release routes, with token auth, body limits, and notice handling.
- `src/node-registry-server.node-event.test.js` -- This test file checks how the node registry server's POST /event route handles node events, confirming that 'shutting-down' needs no taskId, task events still require one, unknown events and bad tokens are refused, and shutdown announcements appear in claim replies until the announcing node reports in again.
- `src/node-registry-server.test.js` -- A Node.js test file that starts a registry server on a temporary directory and checks heartbeat requests for valid and invalid tokens, addresses, bodies, paths, and global pause states.
- `src/node-registry-skills.test.js` -- Tests that verify how the node registry records pushed skills SHAs, detects nodes running behind on skills, and sends a single notice per episode when a node stays behind too long.
- `src/node-registry.js` -- This file is a node registry module for the Agent Manager that records machines and their heartbeats, computes node status, raises stale-node notifications, and stores node tokens and skills sha.
- `src/node-registry.readNodeRecord.test.js` -- A JavaScript test file for the readNodeRecord function, containing tests that check it returns a stored node record by id, returns null for unknown ids, missing files, and non-object data, and propagates filesystem and JSON parse errors.
- `src/node-registry.reviewCapableMode.test.js` -- A JavaScript test file that checks the 'reviewCapableMode' function from 'node-registry.js', covering values like 'off', 'shadow', 'true', 'false', unknown values with a console warning, and checks that calling the function leaves the registry unchanged.
- `src/node-registry.test.js` -- A JavaScript test file for a node registry that checks node probing, registration, token handling, node id validation, stale-time settings, and heartbeat-related behavior, and it ends mid-test.
- `src/node-reoffer.js` -- JavaScript module exporting a decideHeldOffer function that decides whether to re-offer a held task id based on busy status, block count, and requeue and return timestamps.
- `src/node-reoffer.test.js` -- This file contains Node.js tests, written with the built-in test runner, that check the decideHeldOffer function's offer decisions across cases such as newer requeues, busy nodes, block limits, and unreadable timestamps.
- `src/node-repo-ensure-child.js` -- The file is a Node.js module that runs a repository-ensuring function in a child process, returning its JSON result without a timeout, and can also be run as a script.
- `src/node-repo-ensure-child.test.js` -- This file is a Node.js test suite with five tests for 'runEnsureRepoChild', checking how it handles successful child output, failure JSON, missing JSON, non-zero exits, and a timer firing during a running child.
- `src/node-repo-ensure.js` -- JavaScript module that ensures a task's repository is cloned or fetched on this node, fast-forwarding the base branch only when safe, with lock-folder coordination for concurrent clones.
- `src/node-repo-ensure.test.js` -- This file is a Node.js test suite that checks an 'ensureRepo()' function's cloning, fetching, and fast-forward behavior against temporary git repositories.
- `src/node-request-log.js` -- Formats one node registry request as a single log line showing route, node id, status, and duration, omitting any private fields.
- `src/node-request-log.test.js` -- Unit tests for the 'formatRequestLine' function in node-request-log.js, checking its output format for each route and its validation of inputs.
- `src/node-return-on-pause.js` -- Pauses a node by returning its unfinished leased tasks to the wok pool, premium tasks first, and excluding that node afterward.
- `src/node-return-on-pause.test.js` -- Tests that 'returnHeldOnPause' releases a paused node's lent leases, clears matching 'leasedTo' records, sorts premium tasks first, and requires a nodeId.
- `src/node-review-ledger.js` -- The file is a JavaScript module that records node review verdicts in a JSONL ledger, compares them with primary verdicts, and reports agreement statistics.
- `src/node-review-ledger.test.js` -- JavaScript test file exercising node review storage, primary verdict logging to a JSONL ledger, and agreement reporting.
- `src/node-review-shadow.test.js` -- This test file checks that node review verdicts are compared against primary verdicts for the same diff, recording agreement in a ledger and rejecting reviews with no verdict.
- `src/node-reviewers.js` -- The file defines a nodeReview function that runs three-vote majority voting via majorityVote from claude-client.js, requiring a classify function and requiring agreement from at least two votes.
- `src/node-reviewers.test.js` -- Tests for the nodeReview function, checking that its 2-of-3 majority voting, error handling, and input validation behave correctly.
- `src/node-send-gate.js` -- Before a drafted record goes to the outbox, this script checks it against wok's intake rules (validatePackage) and blocks it on the node if wok would refuse it.
- `src/node-send-gate.test.js` -- Tests that verify the node-send-gate module correctly flags unsendable records, its CLI check and block commands, and that the local-worker script blocks such records before outboxing.
- `src/node-slot-release.js` -- Pure rule that decides which lent-but-unclaimed node task leases should be released after a timeout, with no side effects.
- `src/node-slot-release.test.js` -- Unit tests for 'applySlotReleases', checking which unclaimed, non-drafting, non-heartbeat node leases get released after the age threshold.
- `src/node-stale-copies.js` -- Moves stale duplicate task copies from the adhoc and pending queues into a held folder, logging each move, when a terminal copy exists and nothing is deleted.
- `src/node-stale-copies.test.js` -- This Node.js test file checks that the 'cleanStaleCopies' function moves older duplicate job records for a given ID into 'held/stale-copies/' without deleting them, while leaving terminal and newer or leased copies in place.
- `src/node-stamp-task.js` -- It stamps one chosen queued task with a node id so only that node can claim it, and can remove the stamp.
- `src/node-stamp-task.test.js` -- This file is a Node.js test suite that checks stamping, unstamping, refusal rules, lease handling, and claim ordering for tasks pinned to nodes.
- `src/node-status-cli.js` -- Command-line entry point that prints a node status table (or JSON) from the node registry and lease ledger, returning exit codes without calling process.exit.
- `src/node-status-cli.test.js` -- Tests for the node-status CLI, checking its table and JSON output, usage and error exit codes, and that one 'now' value is shared across calls.
- `src/node-status-client.js` -- The file is a Node.js client that asks a node's intake server for a task's status via POST /status, mapping the result to 'merged', 'in-progress', 'unknown', or a blocked object with a reason.
- `src/node-status-client.test.js` -- A Node.js test file for makeAskNode() that checks the URL, headers, and body it sends, its three answers, and 'unknown' for each failure case, using an injected fake post and a loopback server, and it is cut off partway through a test.
- `src/node-status.js` -- Formats per-node lease counts by state into a one-row-per-node status summary for the dashboard and CLI.
- `src/node-status.test.js` -- Unit tests for the 'summarizeNodes' and 'formatSummary' functions in 'node-status.js', checking how they count lease states, compute next expiry, and handle invalid input.
- `src/node-task-repo.test.js` -- Tests that verify a node drafts tasks in its own repo checkout, by running the local-worker.sh override snippet and checking node-pull's handling of nodeRepoPath.
- `src/node-trust-check.js` -- Checks a node's home folder and environment variables for secrets (tokens, .env files, private keys, wallet folders) that a low-trust node user could read, so provisioning fails before the node runs.
- `src/node-trust-check.test.js` -- This is a Node.js test file that checks, using a temporary home directory and real file permissions, that the trust-check script flags secrets a node user can reach (tokens, .env files, private keys, wallets, and secret environment variables) and ignores the node's own files.
- `src/node-undeliverable-card.js` -- A JavaScript module that reads a node's undeliverable history.jsonl file, counts and lists its records, and renders them as an HTML card, with a command-line entry point and exported helpers.
- `src/node-undeliverable-card.test.js` -- A test file that checks a node undeliverable-card module, covering rendering of seeded records, counting of duplicates and unreadable lines, empty state, HTML escaping, CSS width limits, and log line output.
- `src/node-units.js` -- Helper code that renders systemd unit templates from a manifest and compares the rendered units with installed copies, reporting differences, missing files, and extra files.

## notify

- `src/notify-summary.js` -- Builds and sends a once-a-day summary notification to the owner's phone counting finished tasks and items waiting on people or the pipeline.
- `src/notify-summary.test.js` -- This test file checks that the daily summary notification is built correctly from the pipeline queue, sent once per local day at the configured hour, and retried after failures.
- `src/notify.js` -- Sends urgent and daily-summary phone notifications via an ntfy endpoint, deduplicating, rate-limiting, and logging each call so callers never crash.
- `src/notify.test.js` -- Tests for the notify module, checking how urgent, summary, and routine messages are posted, logged, deduplicated, rate-limited, and retried after failures.

## now

- `src/now-what-route.js` -- Deterministically routes debrief "NOW WHAT" items that are actionable fix candidates into adhoc task JSON files in a pipeline queue, returning the written path or null.
- `src/now-what-route.test.js` -- A Node test that checks a confirmed debrief's NOW WHAT item is filed as an adhoc task under queue/adhoc/ rather than the side-findings inbox.

## ollama

- `src/ollama-health.js` -- Ollama health pre-flight helper that checks whether the local Ollama endpoint answers HTTP 200 to GET / (or the proxy's upstream-health route) within a timeout, rejecting with tagged errors otherwise.
- `src/ollama-health.test.js` -- The file is a Node.js test suite with four tests for checkOllamaReachable and one for isProxyUrl, using mock HTTP servers to check 200, non-200, and proxy-upstream-down responses.
- `src/ollama-http-429.test.js` -- The file is a Node.js test suite that checks HTTP 429 handling in ollama-http.js, covering plan-limit classification, rate-limit retries, and the attempt cap against a local fake server.
- `src/ollama-http-host-pause.test.js` -- Tests that verify a paused model host stops Ollama calls for lane workers, both before a request is sent and while one is in flight.
- `src/ollama-http-lease.test.js` -- It is a Node.js test that verifies no source file outside ollama-http.js makes direct HTTP calls to Ollama's /api/generate or /api/chat endpoints, so all calls go through the GPU arbiter lease.
- `src/ollama-http.cloud-lease.test.js` -- This test file checks that Claude models skip the GPU ticket queue while local models like "ornith:35b" still take one, for both postJson and postJsonStream.
- `src/ollama-http.js` -- Shared HTTP POST helper for Ollama calls, with socket timeout, GPU arbiter leases, and tagged error codes.
- `src/ollama-http.test.js` -- Unit tests for the postJson() HTTP helper, covering 429 retry and plan-limit handling, pipeline logging, custom headers, and fresh connections per call.
- `src/ollama-proxy.js` -- The file is a streaming pass-through proxy in front of Ollama that forwards requests unchanged, streams responses back, and writes one JSON audit line per call in observe mode.
- `src/ollama-proxy.test.js` -- Tests for the Ollama proxy in src/ollama-proxy.js, using a stub upstream server to check streaming, client aborts, body passthrough, audit logging, and error handling.

## one

- `src/one-shot-lane-entries.js` -- JavaScript module that reads one-shot lane entries from per-entry JSON files in a folder, validates them into cloud lane entries, reports skipped files, and deletes finished one-shot lane files.
- `src/one-shot-lane-real.test.js` -- This Node test runs a one-shot task through the real runner and local-worker.sh against a stand-in model gateway, to catch the claim and start faults seen on 2026-12-20.
- `src/one-shot-lane.js` -- The file is a Node.js module that starts a new single-task lane on a named model, runs a detached worker tick for it, and removes the lane when the task finishes.
- `src/one-shot-lane.test.js` -- This file is a Node.js test suite that checks the one-shot lane start, cancel, and cleanup behavior using a temporary world with a fake gateway and queue.

## orient

- `src/orient-pass.js` -- Runs the agentic "orient" pass for adhoc tasks, a read-only exploration step that maps the relevant code before a plan is written, skipping it when deterministic grounding already covers the task.
- `src/orient-pass.test.js` -- This test file checks that the orient pass skips the model run when deterministic grep grounding already covers the task, runs a read-only planning pass otherwise, caps the notes, and records usage for failed runs.
- `src/orient-reuse.js` -- Reuses an earlier attempt's orient notes on retry when the task text and cited files are unchanged, avoiding redundant cloud token spend.
- `src/orient-reuse.test.js` -- Tests that verify when cached orientation notes can be reused for a task, based on whether the task text and cited source files have changed in git.

## outside

- `src/outside-repo-path.js` -- Helpers that check whether a path is absolute and outside a repo root, and whether a path exists on disk.
- `src/outside-repo-path.test.js` -- A Node.js test file with 13 tests checking whether absolute paths fall outside a repo root at /srv/repo and whether files exist on disk.

## owner

- `src/owner-gates.js` -- Decides whether a hub piece needs the owner's approval before the serial chain runs it, matching trigger phrases and recording dismissals.
- `src/owner-gates.test.js` -- Tests that verify the 'ownerGateFor' function flags pieces needing owner approval or a design decision, and leaves ordinary or protected pieces unflagged.

## package

- `src/package-intake-code-bundle.test.js` -- Tests that verify the package intake server's GET /code/<name>.bundle endpoint serves only listed bundles, blocks path traversal, and returns the correct bytes.
- `src/package-intake-server-multi.test.js` -- This test file checks that a draft whose original task sits in one of several extra node pipeline directories is filed in the main pipeline's review queue, and that the original is removed, with a 409 error when no extra pipeline directories are configured.
- `src/package-intake-server.js` -- The file is a Node.js HTTP server that receives review packages from nodes, serves published code bundles, and checks node tokens and addresses.
- `src/package-intake-server.test.js` -- This Node.js test file checks a package intake server's authentication, lease handling, storage, and validation responses for review packages.

## partial

- `src/partial-check-status.js` -- The file defines a function that returns 'fail', 'not-checked', or 'pass' based on which required steps ran and which steps failed, and it throws a TypeError when an input is not an array.
- `src/partial-usage.js` -- Helpers that record partial usage from a failed multi-turn tool loop, so the model calls already paid for still get logged.
- `src/partial-usage.test.js` -- Tests that partialResult and recordIfThrows in partial-usage.js sum completed model-call usage and record it once when a loop throws.

## pass

- `src/pass-runs.js` -- Appends a JSON record of each pipeline pass run to pass-runs.jsonl and provides a read function plus a pure rule that flags sources whose recent runs produced nothing.
- `src/pass-runs.test.js` -- Tests for the pass-runs store, checking that run records are validated and saved, that stalled-delivery streaks are detected, and that write failures return an error instead of throwing.

## patch

- `src/patch-added-paths.js` -- Exports 'addedPaths', a function that parses a unified diff and returns the set of file paths it creates.
- `src/patch-added-paths.test.js` -- Tests that verify the addedPaths helper reports only newly created files, not modified ones, from git diff output.
- `src/patch-failure-classifier.js` -- A JavaScript module that classifies failed git-apply patches as stale_context, conflicting_edit, malformed_hunk, or missing_file by parsing a unified diff and checking the current file contents.
- `src/patch-failure-classifier.test.js` -- This file contains Node.js tests for a patch failure classifier, checking that conflicting edits, stale context, and malformed diffs each produce the expected classification and detail message.

## path

- `src/path-prefetch.js` -- Prefetches validated file paths for adhoc brain-dump tasks by keyword and dependency-graph matching, without an LLM call, so drafting passes start with real paths.
- `src/path-prefetch.test.js` -- Unit tests for the path-prefetch.js module, checking that adhoc brain-dump tasks resolve to the right source file paths (greenfield, no-match, ambiguous, and matched outcomes) and respect the prefetch cap.

## peer

- `src/peer-resolve.js` -- Resolves the local process that owns the client end of a loopback TCP connection, via /proc, for identifying requests to a proxy.
- `src/peer-resolve.test.js` -- Tests that verify resolvePeer in src/peer-resolve.js maps a local TCP connection to its owning process using a fixture /proc tree, covering the happy path, missing sockets, and command truncation.

## pending

- `src/pending-in-flight.js` -- Filters pending task files so only those this node can claim are counted toward generation throttling, while unreadable or malformed files still count.
- `src/pending-in-flight.test.js` -- Tests for 'claimablePendingFiles', checking which pending files a node may count based on task lease ownership, including unreadable or null files.

## performance

- `src/performance-review-exclusions.js` -- Defines glob and suffix-based patterns, plus directory and path-segment rules, to exclude files such as configs, minified and bundled code, node_modules, vendor, and scripts/one-shot from performance review.
- `src/performance-review-exclusions.test.js` -- The test file checks that the performance-review exclusion patterns correctly match or reject file paths, including normalization of backslashes and leading "./".

## pid

- `src/pid-check.js` -- A Node.js module that checks whether a process with a given pid is alive on Linux, and determines whether a lane's owner process is alive, gone, or unknown.
- `src/pid-check.test.js` -- A JavaScript test file containing node:test cases that check checkLaneOwner and isPidAlive from ./pid-check.js against a fake process table, covering alive, gone, and unknown owner states.

## piece

- `src/piece-contract-check.js` -- Checks a piece's SHARED CONTRACT function signatures and flags instruction sentences that reference a field, flag, provider, or option name absent from those signatures.
- `src/piece-contract-check.test.js` -- Tests for the checkPieceContract helper, covering contradictory and consistent SHARED CONTRACT blocks in a piece's raw text.

## pin

- `src/pin-critical.js` -- Node.js module that checks whether a task record is on the critical list, exporting checkCriticalBeforePin and criticalBeforePin and running as a CLI that exits 0 or 1.
- `src/pin-critical.test.js` -- A Node.js test file that checks whether pipeline records are on a critical list, covering the pin-critical.js checker's return values, exit codes, and a check that the local-worker.sh pin gate calls it only behind the CRITICAL_BORROW_TICKS guard.

## pinned

- `src/pinned-lane-cli.js` -- This Node.js command-line script pins pending tasks to off-cloud lanes, unpins lanes, settles pins, and reports pin status, printing one JSON line per call.
- `src/pinned-lane-cross-project.test.js` -- Node test file checking that pinning a task from an unregistered or non-active project to a cloud worker lane works, moves tasks correctly, and switches the lane on and off.
- `src/pinned-lane.js` -- This JavaScript module pins one pending task to an otherwise-off cloud worker lane, turning the lane on for that task and off again once the task leaves.
- `src/pinned-lane.test.js` -- This Node.js test file sets up temporary worker-lane fixtures with a fake systemctl and checks that the unpin function clears pins, stamps, and switch state.
- `src/pinned-project-draft.js` -- Builds the argv a lane worker uses to run a task in a different registered project's pipeline, using that project's env tokens.
- `src/pinned-project-draft.test.js` -- A test file that checks the exact command-line arguments used to draft a pinned task in its own project, including cross-project and same-project cases.

## pipeline

- `src/pipeline-debrief-so-what-check.js` -- This file is a deterministic post-implement check that rejects pipeline debrief reports whose SO WHAT section fails to cite any real evidence item from the task's closed set.
- `src/pipeline-debrief-so-what-check.test.js` -- A Node.js test file that checks whether a pipeline debrief's "SO WHAT" section cites real completed items or task IDs, and fails generic, uncited claims.
- `src/pipeline-errors.js` -- Defines a closed set of pipeline error classes, each with a fixed retry decision, so transient local-model failures requeue while permanent failures fail outright.
- `src/pipeline-executor.js` -- Runs git steps for a task, retrying network failures with bounded exponential backoff and marking unrecoverable network-failed tasks for later resumption.
- `src/pipeline-forensics.js` -- Detects systemic failure clusters in needs-clarification tasks and low-value task sources, producing ranked root-cause reports for the pipeline-forensics fix workflow.
- `src/pipeline-forensics.test.js` -- Unit tests for the pipeline-forensics module, covering clarification-task signatures, coverage expiry, clustering of clarification tasks, and detection of low-value task sources.
- `src/pipeline-health-audit-sweep.js` -- Runs the pipeline health audit directly from the queue watchdog tick, so it executes regardless of task backlog priority.
- `src/pipeline-health-audit-sweep.test.js` -- Unit and wiring tests for the pipeline health audit sweep, which checks injected or default next/write behavior, core-scope skipping, and error handling.
- `src/pipeline-health-audit.js` -- This file is a deterministic health-audit detector for a task pipeline that checks queue throughput, daemon processes, GPU lock state, and known error-log signatures, and reports anomalies without editing pipeline code.
- `src/pipeline-health-audit.test.js` -- This is a Node.js test file for pipeline-health-audit.js that checks due-scheduling, counts of completed and pending queue tasks, daemon lane detection, and error handling for unreadable directories.
- `src/pipeline-history.js` -- Writes and reads a unified NDJSON pipeline history log that replaces four separate audit-logging helpers, with best-effort writes and filtered reads.
- `src/pipeline-history.test.js` -- Unit tests for pipeline-history.js, checking that the unified pipeline history log writes, reads, and filters events by type, taskId, and timestamp correctly.
- `src/pipeline-self-audit-inconclusive.test.js` -- Tests that verify the audit text builder labels all-inconclusive gate clusters neutrally, omitting the "OWN code" conclusion, while keeping it for mixed and genuine clusters.
- `src/pipeline-self-audit.js` -- The file is a deterministic detector that scans blocked tasks for large clusters failing the same way and files a task asking a model to find and draft a fix for the systemic cause.
- `src/pipeline-self-audit.test.js` -- A Node test suite that checks the pipeline self-audit module, which clusters blocked tasks by failure signature and builds audit tasks from them.
- `src/pipeline-state-gitignored.test.js` -- The file is a Node.js test suite that checks every config-derived path inside the repo is either git-tracked or git-ignored, so pipeline state files aren't swept into stashes during resets.

## plan

- `src/plan-call-record.js` -- Records each plan call's prompt, reply, and model, with prompt-version hashing, into a trajectory store so prompt fixes can be replayed on real cases.
- `src/plan-call-record.test.js` -- This test file sets up temporary directories and environment variables, then checks how plan calls are recorded, stored, truncated, and re-run through the plan pass.
- `src/plan-citation-guard.js` -- Pure helper functions that classify a plan's cited file paths as existing or missing under a repo root, skipping declared create targets and converting missing paths into explicit create declarations.
- `src/plan-critique.js` -- Deterministic pre-filter and small-model fallback that critique an ad-hoc implementation plan against real repo content, flagging missing requirements, unverified paths, oversized scope, or missing verification before implementation begins.
- `src/plan-critique.test.js` -- Unit tests for the plan-critique module, checking its GAPS/PLAN OK parsing, deterministic gap detection, and model-call fallback behavior.
- `src/plan-degenerate-report.js` -- Read-only Node.js script that scans task JSON files in given queue folders and reports degenerate plan-pass attempts for one lane (default worker-p40) as a tab-separated table.
- `src/plan-degenerate-report.test.js` -- Node test file with five cases checking a report's row fields, redacted output, and skipped or unknown-lane counts.
- `src/plan-failure-states.js` -- Parses a plan's "Failure states and responses" section and converts those entries into proposed response-map lines, with a check that flags plans missing that section.
- `src/plan-failure-states.test.js` -- Tests for the plan-failure-states module, checking how it parses the failure-states section of a plan and builds the response map.
- `src/plan-grounding.js` -- Builds a deterministic, non-LLM grounding block for the adhoc plan pass by re-reading named files and grepping the repo for task identifiers.
- `src/plan-grounding.test.js` -- Tests that the plan-grounding module builds repo context for tasks by reading anchor files and grep hits, with cleanup of temp folders.
- `src/plan-loader.js` -- Loads and validates JSON plan content, checking that it has a valid targets array, and returns the parsed plan with its metadata.
- `src/plan-missing-file-gate.test.js` -- Tests that verify the plan target guard allows create-marked targets (new or existing files) and blocks unmarked missing targets with actionable feedback.
- `src/plan-path-resolver.js` -- JavaScript module that resolves cited file paths against tracked files and create markers, classifying each as create-marked, existing, corrected, corrected-typo, ambiguous, or created-by-default.
- `src/plan-principles-new-modules.test.js` -- This test file checks that the taskNamedNewModules function from ./plan-principles.js returns only string task file entries that name new modules, skipping empty, absolute, bare-name, non-source, and repeated entries.
- `src/plan-principles-p4.test.js` -- This file is a Node.js test suite that checks plan failure-state rules (P-4), verifying that each failure line names a catching event and a responding role, and that unreadable principles pages hold the plan.
- `src/plan-principles.js` -- The file is a JavaScript module that checks a plan for a "## Principles" section, answering each principle's plan question, by reading a principles skill file and building a prompt block for it.
- `src/plan-principles.test.js` -- A Node.js test file that checks plan-principles gate behaviour, including P-4 failure-state lines, send-back prompts, and checkP4 validation, and ends with an unfinished line.
- `src/plan-reask.js` -- The file is a Node.js script that re-asks stored plan cases through a local client, optionally with a changed prompt, and compares whether the old and new replies look finished.
- `src/plan-reply.js` -- A JavaScript module that exports two prompt strings, ONE_REPLY_RULE and NOT_A_PLAN_NOTE, which tell a tool-less planning reply to write a complete plan rather than announce future file reads.
- `src/plan-schema.js` -- Defines the JSON-style schema and validation functions for plan targets, which are repository file paths with an optional boolean "create" flag.
- `src/plan-scope-gate.js` -- JavaScript module that flags plan or criteria lines handing work to a person or naming paths or git remotes outside the repo.
- `src/plan-scope-gate.test.js` -- A Node.js test file containing four tests that check the planScopeLines function's handling of deferred work phrases, paths outside /srv/repo, the AGENT_MANAGER_PLAN_SCOPE_GATE environment toggle, output length and prefixes, and bad input.
- `src/plan-step-split.js` -- Splits a task's own numbered plan steps into sequential sub-task pieces, without any model call, as a fallback when decomposition fails.
- `src/plan-step-split.test.js` -- This test file checks that the plan-step splitter turns numbered plan steps into ordered sub-tasks, handles alternate numbering, caps splits at five pieces, and reads the repair environment flag.
- `src/plan-target-guard-existence.test.js` -- Unit tests checking that the plan-target guard's isDeclaredCreateTarget function correctly distinguishes phrases saying a file doesn't exist yet (create targets) from ones saying it doesn't exist elsewhere.
- `src/plan-target-guard.correction.test.js` -- A JavaScript test file, using node:test and node:assert, that checks planTargetGuard's correction, create-intent, and attempted-record behaviour across four cases (A through D) built on temporary repositories.
- `src/plan-target-guard.js` -- The file is a JavaScript guard module that blocks adhoc plans citing nonexistent file targets before the implement pass, using regex-based create-intent detection.
- `src/plan-target-guard.test.js` -- This file is a Node.js test suite that checks a plan-target guard, covering missing-file revise and block outcomes, runtime path detection, and temp repo setup.
- `src/plan-truncation-gate.js` -- Gates drafts whose hunk review reports UNKNOWN verdicts alongside a "NO CORRECTNESS ISSUES" claim, blocking them before the implement pass to avoid repeated failures.
- `src/plan-truncation-gate.test.js` -- Tests for the plan-truncation gate, which blocks drafts that report an UNKNOWN hunk yet still claim no correctness issues.
- `src/plan-units.js` -- Parses and validates the UNITS block a planner writes to split a large task into ordered, self-contained work units, and supplies the planner instructions for that format.
- `src/plan-units.test.js` -- Tests for the parsePlanUnits function, checking how it parses plan UNITS blocks into units with files, dependencies, and Covers lines, and rejects malformed blocks.

## plugin

- `src/plugin-api.test.js` -- This file is a test suite that checks the exported functions and values of agent-manager's modules still match the contract that an out-of-tree plugin relies on, so a refactor can't silently break it.
- `src/plugin-import-boundary.test.js` -- Tests that enforce the plugin import boundary, checking plugins only import public agent-manager modules and that the allowlist only shrinks.
- `src/plugin-watchdog-loop.test.js` -- Tests that verify the plugin watchdog loop keeps running triggers on a fixed tick even during slow sweeps, stops when the watchdog exits, and that queue-watcher.sh starts the loop before its main loop.
- `src/plugin-watchdog-scripts.js` -- A JavaScript module that lists plugin watchdog scripts from plugins.json, validates their relative paths, and prints them via a CLI with optional JSON output.
- `src/plugin-watchdog-scripts.test.js` -- Tests for the plugin watchdog script lister, checking that valid relative .js scripts are listed with absolute paths and unsafe or malformed entries are rejected with reasons.

## plugins

- `src/plugins-manifest.js` -- The file is a JavaScript module that reads a JSON plugin manifest, returns enabled register.js paths, and exports related helper functions.
- `src/plugins-manifest.test.js` -- Unit tests for the plugins manifest reader, checking that missing, malformed, or non-array manifests return null, and that plugin entries are filtered correctly.

## policy

- `src/policy-change.js` -- Source file that classifies finished code diffs as pipeline-behaviour policy changes and routes them to replay settlement or human escalation.
- `src/policy-change.test.js` -- Tests the policy-change classifier, its routing and escalation through the reject-retry sweep, and the policy-change report script, which flag pipeline-behaviour changes in diffs.

## poll

- `src/poll-avoidance-prompts.test.js` -- Tests that verify the poll-avoidance prompt lines (ADR-0024) are included in the plan, implement, and review prompts for adhoc tasks and the reviewer verdict.
- `src/poll-detector.js` -- A command-line tool that scans a repository or diff for polls, maintains a baseline of known findings, and produces calibration reports.
- `src/poll-detector.test.js` -- This test file checks the poll-detector CLI's scan and baseline commands, verifying that seeded setInterval calls and polling loops are found, reported, and matched against a saved baseline.

## pool

- `src/pool-claim-index.js` -- Tracks which projects have been scanned and whether they need rescanning, storing state in a JSON file set by an environment variable.
- `src/pool-projects-signature.test.js` -- Tests that a pool project a lane found empty stays skipped until its queue changes or a 30-minute reconcile runs, rather than being rechecked every 5 minutes.
- `src/pool-projects.js` -- This file is a JavaScript module that computes which registered suite projects an idle agent lane may borrow work from, in what order, and the environment for each borrowed run.
- `src/pool-projects.test.js` -- This file is a Node.js test suite that checks how pool-projects.js orders and filters suite projects, plus pinning of the shared instances directory, and it ends with a truncated test.

## pre

- `src/pre-dispatch-gate-registry.js` -- Registry of pre-dispatch gate detectors that classify flagged code snippets as 'archive' (safe to dismiss) or 'investigate' (needs review) before tasks reach an agent.
- `src/pre-dispatch-gate-registry.test.js` -- Unit tests verifying that the pre-dispatch gate registry registers, looks up, and consults gates correctly, archiving only startup-scope bounded loops and never hot-path cases.
- `src/pre-dispatch-gate.test.js` -- Unit tests for the pre-dispatch gate registry and the sequential-await-in-loop detector, covering verdict cases and registry guard behavior.

## premise

- `src/premise-cross-repo.js` -- The file defines a function, findInNamedProject, that looks up a relative path inside a named project's repository root whose name appears as a whole token in a sentence, returning the repo name and absolute path if the file exists.
- `src/premise-recheck-decision.js` -- Decides whether a "_fix" candidate's FALSE POSITIVE claim is still valid by re-running the sibling review source's deterministic scanner rules against the cited file's current content, so the task isn't wrongly blocked.
- `src/premise-recheck-decision.test.js` -- Unit tests for the premise-recheck decision logic, checking when a "FALSE POSITIVE" refusal is approved or rejected based on whether cited files pass registered deterministic rules.

## premium

- `src/premium-rotation.js` -- Premium-task rotation and lane-avoidance guards that stop one repeatedly failing premium task from starving the rest of the queue.
- `src/premium-rotation.test.js` -- Unit tests for premium-rotation.js, covering demotion of premium tasks after repeated recent blocked attempts, lane avoidance rules, and how stranded tasks are prevented.
- `src/premium-share.js` -- Decides, per lane, whether a premium turn goes to another registered project (every Nth turn when home has premium work) to stop home projects from starving the others.
- `src/premium-share.test.js` -- Tests the premium-share feature, where every Nth premium turn per lane is lent to another project when that project has work waiting.

## private

- `src/private-topics.js` -- This JavaScript module tags notes with private topic labels, detects likely person names by structure, and excludes private notes from public use, but its text is truncated mid-function.
- `src/private-topics.test.js` -- The file is a Node.js test suite that checks private-topic tagging, including topic matching, people detection, fail-closed tagging, and note tag parsing.

## prod

- `src/prod-property-read.js` -- Gated, audited read-only access for pipeline workers to Property Forager production data, with masking of personal fields and a row limit.
- `src/prod-property-read.test.js` -- Tests that the prod-property-read module masks personal owner data by default, enforces audit logging, row limits, and unmask-reason rules, and has no polling loops.

## product

- `src/product-spec-assembly.js` -- Generates the skeleton of 'Docs/PRODUCT_SPEC.md' with ordered, marker-delimited section placeholders so independent section drafts can fill disjoint parts of the file.
- `src/product-spec-assembly.test.js` -- Unit tests verifying that the product spec skeleton and marker helpers in product-spec-assembly.js produce byte-identical section markers and apply the product spec outline correctly.
- `src/product-spec-to-hub.js` -- Files a coordinator hub and per-section adhoc tasks for each fully-filled product spec section, when the request has 'buildHub: true'.
- `src/product-spec-to-hub.test.js` -- Tests for product-spec-to-hub.js, checking that filled spec sections turn into a coordinating hub and child tasks, with idempotency, a force option, and a kill switch.

## profession

- `src/profession-panel.js` -- This JavaScript file defines a pure function that renders a profession row as markup and a mount function that renders registry rows, handles switch, count, and cost-confirm clicks, and re-renders on fs.watch events.
- `src/profession-panel.test.js` -- This test file checks the profession panel's row rendering, cost-confirm write behavior, watcher error handling, and that its browser copy matches the source module.
- `src/profession-state.js` -- Stores each profession's on/off switch and lane count in a JSON file, writing atomically and keeping the last good count on failure.
- `src/profession-state.test.js` -- Tests for the profession-state module, checking that profession counts and switches are saved correctly and that the lane-on check behaves as expected.

## project

- `src/project-search-duplicates.js` -- Finds and marks for archiving the redundant copies of queued project_search tasks for the same project, keeping only the newest one.
- `src/project-search-duplicates.test.js` -- Tests that verify the duplicate-cleanup expiry hook for project_search tasks keeps the newest copy per repo, archives older duplicates, and runs the real sweepExpiry against a temp pipeline.
- `src/project-search-fetch.js` -- Harness-side script that runs GitHub and Hugging Face searches for the project_search task, since the local model has no internet access, and outputs the results as JSON.

## prompts

- `src/prompts-prior-rejection.test.js` -- Node test file checking the wording and length limits of the prior-rejection and prior-verdict prompt blocks that feed reviewer feedback into drafter prompts in src/prompts.js.
- `src/prompts.js` -- This file is a Node.js module that imports and assembles prompt text for a local model across many task domains and sources, with fenced file-content formatting and retry-hygiene rules.
- `src/prompts.test.js` -- A JavaScript test file that checks prompt-builder functions in prompts.js, covering critique truncation, pre-check rendering, and brain-dump project labeling.

## proposal

- `src/proposal-files.js` -- Validates and normalizes the 'files' list on a decompose proposal (dedupe, trim, drop invalid paths, cap at 12) so it can safely become the piece's 'Files:' scope line.
- `src/proposal-files.test.js` -- Tests for the 'validProposalFiles' helper, checking that it trims, deduplicates, filters invalid entries, and caps the list of proposal file paths.

## question

- `src/question-answers.js` -- The file is a JavaScript module that saves question answers as NDJSON lines to a ledger file and finds the closest saved answers to a question by token overlap.
- `src/question-answers.test.js` -- A Node.js test file for question-answers.js that checks saving answers to an NDJSON ledger, finding matching answers, and handling malformed lines and unwritable locations, using temporary folders.
- `src/question-entry.test.js` -- A Node.js test file that checks how questions filed in a Feature Forge pipeline are assigned to developers, entries, and dev managers, including entry slug validation and task-based entry lookup.
- `src/question-fault.js` -- Holds questions whose reader failed, reports the cause as one open concern, and releases held questions when calls work again.
- `src/question-handler.js` -- This file is a Node.js question-handling worker that answers claimed questions with one model call, using role pages, and records a decision for the chain of managers.
- `src/question-handler.small-steps.test.js` -- It is a Node.js test file that sets up stubbed question-handling scenarios and asserts how stalled tasks are settled by a lane provider, escalated to a present read, or routed to a default model.
- `src/question-handler.test.js` -- The file is a Node.js test suite for question-handler.js that stubs the model provider, fault reporting, and queue, then tests settleMovedOn and settleStalledByRule using temporary folders.
- `src/question-notify.js` -- This Node.js module sends recorded answers to a chat plugin, reads chat transcripts, and resolves the plugin's address from an environment variable or plugins.json.
- `src/question-notify.test.js` -- A test file checking that answers are marked pending, sent once, retried after failure, and skipped for closed chats.
- `src/question-trust.js` -- A Node.js module that tracks per-kind trust counts for question checks, stored in a JSON file, where a kind becomes trusted after a threshold of consecutive clean checks and any correction resets only that kind's count.
- `src/question-trust.test.js` -- Node.js test file that uses the built-in test runner to check the isTrusted and recordCheck functions, which track clean checks per kind against a configurable threshold, with each test using a temporary trust file.
- `src/question-usage.test.js` -- A Node.js test file that checks saved model and CLI usage entries on question records during stalled-question reads, with the model provider and fault reporting stubbed out so no real model calls occur.
- `src/question.js` -- The file is a JavaScript module that handles questions routed up a chain of roles, defining a question record's states, where it is stored, and a CLI for filing, answering, escalating, closing, and settling them.
- `src/question.test.js` -- This Node.js test file uses node:test to check question.js behavior, including answer ledger lines, routing to holders, and dispatch queue entries.

## queue

- `src/queue-adhoc-replaces.test.js` -- Test that verifies a queued ad-hoc task accepts a 'replaces' ID that exists only in the 'done/' folder and writes it under 'replaces'.
- `src/queue-adhoc-submit.js` -- Command-line entry point that files a single adhoc task, given as a JSON argument, into a chosen pipeline directory.
- `src/queue-adhoc-submit.test.js` -- Tests the queue-adhoc-submit CLI, checking that a valid submission writes a matching record and that an empty title fails with no queue entries created.
- `src/queue-adhoc-task-friction.test.js` -- Tests that check the friction fields (kind, blocks, severity) that queue-adhoc-task.js writes when filing a task, including validation and command-line handling.
- `src/queue-adhoc-task-long-title.test.js` -- Regression tests checking that long task titles are capped to a bounded file name and id in the adhoc task queue, while keeping the full title.
- `src/queue-adhoc-task-replaces.test.js` -- Tests that verify the 'replaces' field of 'queueAdhocTask', checking that replaced task IDs are normalised, located across queue folders, and rejected without writing anything when any are missing.
- `src/queue-adhoc-task.js` -- Queues ad-hoc tasks for a human or orchestrating agent, letting them preempt the deterministic task sources in task-sources.js.
- `src/queue-adhoc-task.test.js` -- Tests that verify the queueAdhocTask function writes correctly shaped task records, picks the right default domain, and validates its inputs.
- `src/queue-cache.js` -- A JavaScript module that provides a RAM-only cache of parsed task files for a queue stage directory, with mtime-based revalidation, racy-timestamp handling, fail-open behavior, and a disable switch via AGENT_MANAGER_QUEUE_CACHE=false.
- `src/queue-cache.test.js` -- Tests for queue-cache.js, the RAM-only cache of parsed queue task files, checking hits, misses, revalidation timing, and file add/remove behavior.
- `src/queue-events.js` -- A Node.js module that appends past-tense queue events to a journal file, with functions to drain, snapshot, and record corrections.
- `src/queue-events.test.js` -- Tests for the queue-events journal, checking that appended events drain correctly, consumer positions survive rotation and restarts, and snapshots return the current journal.
- `src/queue-owner-cli.js` -- CLI wrapper that moves a task record between queue states via 'node src/queue-owner-cli.js move <taskId> <toState>', reading the pipeline directory from AGENT_MANAGER_PIPELINE_DIR.
- `src/queue-owner.js` -- JavaScript module that serializes task-record moves and history updates in queue folders, using hard-link-and-unlink moves, a single-flight lock, and no timers.
- `src/queue-owner.test.js` -- This file is a Node.js test suite for a queue-owner module, covering update, move, and lock behavior on JSON task records in a pipeline directory.
- `src/queue-presence.js` -- Returns whether a task id already exists anywhere in the queue, archive, or former hub ids, so task sources avoid regenerating duplicate tasks.
- `src/queue-presence.test.js` -- Tests that verify the queue-presence module reports task IDs correctly across every queue state, archive bucket, and renamed hub, and that its extraction from task-sources.js left no circular require.
- `src/queue-reconcile.js` -- This module marks the older of two live copies of a task id as stale by writing a reason file, without moving or deleting either record.

## rank

- `src/rank-priority.js` -- Shared ranking helper that computes a task's claim priority (source priority plus bot-adhoc penalty, owner-capture bump, premium override, hub tier), loaded after the registry so task-sources.js can use it without a require cycle.
- `src/rank-priority.test.js` -- Tests that verify the rank-priority leaf module's ranking logic, its separation from the workflow-priority wrapper and source registry loading, and that task-sources.js no longer depends on next-claimable-task.js.

## reasoning

- `src/reasoning-bench-cases.js` -- This file is a fixed set of reasoning benchmark probes, each with a prompt and an automatic grader, for the reasoning-bench.js harness.
- `src/reasoning-bench.js` -- A Node.js script that runs a fixed set of reasoning cases against local Ollama models, grades the answers by objective matching or a judge model, tracks model load and unload timing, and saves each response as task-shaped JSON and Markdown files.
- `src/reasoning-bench.test.js` -- A Node.js test file with tests for reasoning-bench.js functions like answer extraction, grading, metrics, and summarization, which ends mid-statement at a truncated slugify test.

## reclaim

- `src/reclaim-borrowed-lanes.test.js` -- Tests that verify reclaiming stale orphaned drafts in borrowed worker lanes, skipping busy or recent tasks and lanes with dead daemons.
- `src/reclaim-orphaned-drafts-preserves-fields.test.js` -- Tests that orphaned draft tasks are reclaimed to the pending queue with all prior-stage fields preserved and a "reclaimed" history event added, without overwriting existing pending files.
- `src/reclaim-orphaned-drafts.js` -- Reclaims a dead worker's orphaned draft claims at startup by moving them back to queue/pending/, and retires drafts from defunct worker lanes.
- `src/reclaim-orphaned-drafts.test.js` -- Unit tests verifying that orphaned tasks stuck in a dead worker's drafting folder are reclaimed back into the queue's pending folder without overwriting existing files.

## redo

- `src/redo-supersede-open-fallback.test.js` -- This file is a Node.js test suite that checks doneFacts falls back to reading the done folder directly when openFinishedRecords throws FINISHED_RECORDS_OPEN, logging the run id, and rethrows other open errors unchanged.
- `src/redo-supersede-sweep.js` -- A JavaScript module that, when a redo task merges, records a discard verdict on the branch it replaced.
- `src/redo-supersede-sweep.test.js` -- This is a Node test file that checks how the redo-supersede sweep retires the cards of tasks that a merged redo replaced, using fixture projects, a fake dashboard, and CLI runs.

## registry

- `src/registry-variants.js` -- Runs as a child process to load the task source registry and add 'variantOf' annotations to scorecard rows read from stdin, kept separate so the ledger avoids a circular import.
- `src/registry-variants.test.js` -- Tests that verify the registry-variants child process annotates ledger rows with variantOf and that capability-ledger.js avoids importing task-sources.js.

## reject

- `src/reject-retry-check-decompose.test.js` -- Tests that a rejected decompose task is requeued to pending with feedback, or escalated to needs-clarification at the retry cap.
- `src/reject-retry-check.js` -- This Node.js module requeues tasks rejected by review back to queue/pending for redrafting, capped at two local retries per task.
- `src/reject-retry-check.test.js` -- Unit tests for rejectRetryCheck() in reject-retry-check.js, covering requeueing review-rejected tasks, clearing stale plan, implement, and blocked state, and preserving draft-block continuations.
- `src/reject-retry-critique-degenerate.test.js` -- Tests that a critique-degenerate blocked draft is requeued by reject-retry-check.js with its plan and draft preserved, within a bounded retry limit.
- `src/reject-retry-feedback.test.js` -- Tests that pin the exclusive if/else-if feedback-branch selection and feedback-string building in the reject-retry check, so later refactors can't break branch precedence or cleanup.

## remote

- `src/remote-url.js` -- Reads the git 'origin' remote URL for a repository path, returning it trimmed or an empty string if any step fails.
- `src/remote-url.test.js` -- Tests that readRemoteUrl returns the trimmed origin remote URL of a git repo, or an empty string in every other case.

## repair

- `src/repair-infra-sort-attempts.js` -- Repairs inflated sortAttempt counts for brain-dump-sort entries caused by infrastructure failures, restoring them and logging each fix once.
- `src/repair-target-gone.test.js` -- The file is a Node.js test that checks repairTargetGone returns a branch name only for repair tasks whose remote branch is absent, and null otherwise.

## replay

- `src/replay-exemption.js` -- Replays the newly-declared-identifier exemption against historical fact-check ungrounded-field blocks in pipeline history and writes a markdown report showing which would now pass.
- `src/replay-lab.js` -- Replays recorded pipeline tasks through a chosen model and scores its outputs, focusing on recall for positive cases and false-positive rate for no-finding cases.
- `src/replay-lab.test.js` -- Tests for the replay-lab module, checking how recorded AI review outcomes are classified, sampled into a corpus, and scored against replayed model outputs, with recall and false positives as the headline metrics.

## repo

- `src/repo-upkeep.js` -- Keeps every registered project's git repository maintained by running 'git gc' with cruft packs when loose objects or gc.log pile up.
- `src/repo-upkeep.test.js` -- Test file that checks the repo-upkeep script against real temporary git repositories, covering gc cruft packs, reachability retention, and gc limits.

## request

- `src/request-object-tokens.js` -- Extracts candidate concrete identifiers (API paths, quoted phrases, camelCase/snake_case names, content words) from a raw request so they can be grepped against the repo.
- `src/request-object-tokens.test.js` -- Regression tests for the 'extractRequestObjectTokens' module, checking that it extracts quoted phrases, paths, and identifiers while ignoring stopwords and prose fragments.
- `src/request-path-check.js` -- JavaScript module exporting checkRequestPaths, which finds file paths in request text and adds unlisted ones to pieces.

## requeue

- `src/requeue-attribution-client.js` -- Client module that records requeue causes to, and reads burn-rate and actor counts from, the requeue-attribution database by shelling out to its CLI for writes and querying it read-only in-process.
- `src/requeue-attribution-client.test.js` -- Node.js unit tests for requeue-attribution-client.js, checking that requeue causes and burn rates are recorded and queried correctly in a temporary SQLite database.
- `src/requeue-attribution-db.js` -- Stores each pipeline requeue's cause signature, actor, and stage in a dedicated SQLite database for later tallying.
- `src/requeue-attribution.js` -- A classifier module that tags each pipeline requeue with a deterministic cause category, using blocker and timeout signals, GPU-contention history, and a rate-limited model fallback.
- `src/requeue-attribution.test.js` -- Unit tests for the requeue-attribution classifier, using real throwaway SQLite databases to verify deterministic categorization and rate-limited model fallback.
- `src/requeue-keep.js` -- The file contains JavaScript code that captures a branch's head commit and diff against a base, and writes a local refs/keep/<taskNumber> ref pointing at a commit, then verifies it.

## required

- `src/required-plugins.js` -- Checks that required plugins are present, at the right version, and have their entry file, failing loudly otherwise, via a config-driven manifest.
- `src/required-plugins.test.js` -- It's a Node.js test file that checks the required-plugins module, covering version parsing, semver range matching, config loading, and plugin status checks.

## rereview

- `src/rereview-task.js` -- Re-queues a review-blocked task back into the review queue with its existing draft intact, skipping the costly redraft when the review side was at fault.
- `src/rereview-task.test.js` -- Test file for the 'rereviewTask' and 'isRereviewable' functions, checking that review-blocked tasks move back to the review queue with their drafts intact and failed-review fields cleared.

## research

- `src/research-agentic-draft.js` -- Shallow-clones GitHub repos into temp directories and runs agentic, web-backed research drafts whose write-up is captured for human confirmation before being saved to SecondBrain.
- `src/research-agentic-draft.test.js` -- Tests for the research-agentic draft module, checking that the research write-up is captured, inconclusive or malformed results are blocked, failures are reported, tool access is granted, and GitHub repo URLs are extracted and cloned.

## resolve

- `src/resolve-plugin-root.js` -- Resolves a named, enabled plugin's root directory from the plugin manifest (falling back to the AGENT_MANAGER_REGISTER_PATH env var), so queue-watcher.sh can find it regardless of load order.
- `src/resolve-plugin-root.test.js` -- It's a Node.js test file for resolve-plugin-root.js, checking that plugins are found by name in a manifest, with disabled, missing, and fallback cases covered.

## response

- `src/response-queue-cli.js` -- A Node.js script that prints the open questions in handling order as JSON, labeling each as an answer awaiting reply or a role question based on its answer and delivery status.
- `src/response-queue.js` -- This file is a pure JavaScript module that orders waiting items by a kind-priority rule, then by waiting time, and marks items with unknown kinds or missing timestamps.
- `src/response-queue.rules.json` -- A JSON file that defines a sorting rule: four kinds are ranked by priority numbers, with items ordered by oldest waitingSince and missing values placed last.
- `src/response-queue.test.js` -- A JavaScript test file using node:test and assert to check an 'order' function from ./response-queue.js, covering reasons, priority by kind, waitingSince sorting, invalid timestamps, unknown kinds, positions, and error handling.

## review

- `src/review-advisory-checks.js` -- This file is a JavaScript module of advisory and deterministic review checks (inert additions, mock seams, undefined-after-removal, skip paths) that runReview runs before the vote, with helpers and block-reason builders.
- `src/review-advisory-checks.test.js` -- Tests that verify the advisory review checks, split out of runReview, still pass the injected finders and repo root through, export the same functions, and avoid an import cycle.
- `src/review-advisory-undefined-reason.test.js` -- This file contains Node.js tests that check the block reason text from 'summariseUndefinedRemoval' and 'undefinedRemovalBlockReason', covering counts of 3, 8, 9, and 12 stale names and the "not listed here" note.
- `src/review-auto-resume.js` -- JavaScript module that decides whether to move a review record into an awaiting-service-recovery state after an outage and resume it when an injected health probe passes.
- `src/review-built-status.js` -- Checks whether each task point from a spec is implemented in a git diff by matching identifiers and distinctive words to added lines, and flags new src/ modules that nothing in the worktree calls.
- `src/review-call-failure.js` -- The file is a Node.js script that decides whether a failed review call counts against a task, holding HTTP 404 failures from a non-model-server URL and counting all others.
- `src/review-callers.js` -- JavaScript module that finds importers of a given module by running git grep for its file stem, stripping comments from candidate files, and checking for relative import, require, or dynamic import forms, with Python import support.
- `src/review-callers.test.js` -- A JavaScript test file with eight node:test cases checking that findImporters detects JS and Python imports while ignoring comment-only mentions, plus a stripComments check.
- `src/review-claim-lookup.js` -- This JavaScript module looks up named functions, classes, methods, and constants in a file, including lines a diff adds, and exports helpers for parsing absence claims from review reasons.
- `src/review-claim-lookup.test.js` -- A JavaScript test file that checks parsing of absence claims and name lookup in source files, including JS and Python definitions, diff-added lines, and a fixed line number in a Python file.
- `src/review-claim-verdict.js` -- This file is a JavaScript module that drops reviewer REJECT votes in the claim-contradicts-output category when the finished-diff test run passed and the reason names a covering test.
- `src/review-claim-verdict.test.js` -- The file contains unit tests for dropping claim-contradicts-output REJECT votes that name a test passing on the finished diff.
- `src/review-comment-only.js` -- Heuristic for deciding whether a git diff changes only comments, so that comment-only branches can be discarded instead of sent through the normal review vote.
- `src/review-comment-only.test.js` -- This test file checks that the comment-only diff analyzer, 'src/review-comment-only.js', correctly identifies diffs that change only comments (across JavaScript, Python, shell, and YAML) and rejects diffs that alter code or strings.
- `src/review-config-failure.test.js` -- This test file checks that an unlisted task domain produces a descriptive config error, that the runner treats it as a configuration failure rather than a counted review failure, and that the history note is written only once.
- `src/review-content-overlap.js` -- Finds content overlap between a diff's new or changed files and unmerged remote branches or the base, so duplicated work gets flagged during review.
- `src/review-content-overlap.test.js` -- Tests for the content-overlap check that detects duplicate or near-duplicate code across unmerged git branches and the base, wired into the review-task pipeline.
- `src/review-continuation.js` -- The file is a JavaScript module that classifies review-pass continuation findings into dispositions and builds resume or enumeration prompts, with helper functions for recording and closing remaining work.
- `src/review-continuation.test.js` -- Tests a review-continuation module, checking how continuation findings with or without remaining-work items are classified, how prompts and signatures are built, how remaining work is recorded and closed, and that the module has no timers or model routes.
- `src/review-decompose-format.test.js` -- Tests that verify the review prompt for decompose tasks treats the numbered-list IMPLEMENT draft as valid and reports whether the structured sub-tasks array on the record is valid.
- `src/review-deterministic-gates.js` -- JavaScript module containing deterministic review gate functions that return a final result or null, run in order by runDeterministicGates.
- `src/review-deterministic-gates.test.js` -- This test file loads the deterministic review gates and the task-source, decompose, and recheck registries, then defines a fixture helper class and runs tests for the ungrounded-value, reverts-prior-fix, and one-pass-decompose/script-extract gates.
- `src/review-differential-tests.js` -- Classifies covering-test failures as blocking or pre-existing advisory by comparing branch failures against base failures, and formats failure records for display.
- `src/review-early-gates.js` -- This file holds the deterministic pre-review gates that runReview runs before any grounding, fact-checking, or majority voting: a truncation guard, a source's own mechanical validator, the honest-null outcome, and the comment-only no-op.
- `src/review-early-gates.test.js` -- Tests that verify the early deterministic review gates in review-early-gates.js (truncation, validator, null-outcome, comment-only, and ordering) work as intended after being moved out of runReview.
- `src/review-executed-verification-real-verify.test.js` -- This test file checks that a verifyDiff result keeps its status of passed, failed, or inconclusive when passed through summariseExecutedVerification, using three mocked modes.
- `src/review-executed-verification.js` -- JavaScript module defining an executed-verification review stage that runs covering tests and returns a blocked result or null.
- `src/review-executed-verification.test.js` -- This JavaScript test file checks the executed-verification review stage's gates, verifier handoff, error handling, and diff helpers using a fake verifier and temporary git repositories.
- `src/review-file-digest.js` -- Produces a bounded, hash-stamped digest of a unified diff (split by 'diff --git' section, with size limits and first added lines) for use in LLM prompts.
- `src/review-file-digest.test.js` -- Unit tests for review-file-digest.js, checking how diffs are split into sections, digested, and rendered into a size-limited prompt.
- `src/review-gate-helpers.js` -- JavaScript helper module that defines deterministic review-gate functions, including empty-approval and advisory-prose source checks, design-description classification, and symbol relocation validation for draft reviews.
- `src/review-gate-helpers.test.js` -- The file is a Node.js test suite for review-gate helper functions, containing test cases that check their exported behavior and cleanup of temporary folders.
- `src/review-gate.invariant.test.js` -- This file holds two Node.js tests that check the review-gate-helpers.js module has no import cycle with review-task.js and no literal or non-literal requires of review-task.js.
- `src/review-grounding.js` -- This JavaScript module runs the fact-check stage of a review, resolving domain config, work dir, repo root, and grounding text, then running pre-validation and the fact-checker.
- `src/review-grounding.test.js` -- This is a Node.js test file that exercises the grounding and fact-check functions of review-grounding.js, including domain config lookup, work-dir resolution, and pre-validation of cited file paths, and it ends mid-statement.
- `src/review-guidance-protected-outcome.test.js` -- Regression test that checks the pipeline_forensics and pipeline_debrief review guidance strings in src/task-sources.js still tell reviewers not to reject honest "insufficient evidence" drafts.
- `src/review-inert-addition-path.test.js` -- This file is a Node.js test suite with tests for an inert-additions review check, covering a caller-less gate, exemption phrases, and the environment-variable-controlled block behavior.
- `src/review-inert-addition.js` -- This JavaScript module exports an inertAdditionBlock function that returns a block message when changed files are newly added and have no non-test, non-markdown callers.
- `src/review-inert-addition.test.js` -- A Node.js test file using node:test and assert that checks the inertAdditionBlock function from ./review-inert-addition across cases involving new modules, callers, hubChild, the kill switch, and errors.
- `src/review-inert.js` -- The file is a JavaScript module that checks a unified diff for newly added top-level functions and classes that nothing else references, reporting them as possibly inert.
- `src/review-inert.test.js` -- Tests for review-inert.js, checking whether newly added functions, classes, and Python defs go unused and are flagged as inert additions.
- `src/review-mock-seam-wiring.test.js` -- Test file for the review task's mock-seam check, verifying its advisory, block, and disabled modes end to end using fixture diffs.
- `src/review-mock-seam.js` -- Detects mock patterns in test diffs that double production functions being changed, flagging seams where tests exercise doubles instead of real behaviour.
- `src/review-mock-seam.test.js` -- Tests that verify the mock-seam reviewer detects production functions mocked in tests, using JS and Python diff fixtures.
- `src/review-move.js` -- Moves a reviewed queue item to its destination, quarantining it instead of overwriting when the destination already exists.
- `src/review-move.test.js` -- Node.js test file checking that reviewed queue items move to their destination, get quarantined on name clashes, and that the runner script uses the new move helper.
- `src/review-outage-backoff.js` -- The file is a self-contained JavaScript module that computes review-outage backoff delays (30s, 60s, 120s with the default base), and runs a single injected health probe after a wait, reporting whether the endpoint is healthy.
- `src/review-package.js` -- Defines functions that build and validate review packages for lent tasks, removing votes, history, and secret-looking keys, and sendPackage POSTs them.
- `src/review-package.test.js` -- The file is a Node.js test suite with tests for a review package module, covering building, scrubbing, validating, and sending packages, but it is truncated mid-test.
- `src/review-picker.js` -- A Node.js script that orders review items so critical ones come first, then premium, then the rest, by modification time, and includes a command-line block that reads review JSON files and prints the picks as TSV.
- `src/review-picker.test.js` -- This Node.js test file checks that review-picker.js reads the critical-state slot path resolved by critical-state.js, placing the critical review item first, with temp directories and a bash-run check of review-runner.sh lines.
- `src/review-prevote-checks.js` -- The file is a JavaScript module that groups pre-vote review checks, including an edit-set syntax gate, a hit-count gate, and an unnamed-deletion gate, and runs them in order.
- `src/review-prevote-checks.test.js` -- A Node.js test file that checks the pre-vote gates (edit-set syntax, hit-count) and the runner's order, using temp-folder fixtures and a mocked task context.
- `src/review-principles.js` -- The file is JavaScript code that reviews a diff against principles from a principles skill file, producing needs-work verdicts for failed "Review check" items, and it includes helper functions for detecting setInterval, poll loops, and error paths.
- `src/review-principles.test.js` -- A JavaScript test file that imports helpers from review-principles.js and plan-principles.js and tests principle review checks, diff file extraction, and principles-file loading, including a temporary SKILL.md fixture.
- `src/review-reachability.test.js` -- This file is a Node.js test suite that checks a review runner script's behavior when the model server is unreachable, using a temp queue, a closed port, and a stub server.
- `src/review-reject-category.js` -- This file defines a closed list of seven review-rejection categories, prompt lines, and helper functions that tag REJECT votes with a category without changing the verdicts.
- `src/review-reject-category.test.js` -- This file is a Node.js test suite with assertions for review-reject-category, review-vote-decision, and local-client modules, covering category lists, vote tallying, and blocked-review tagging.
- `src/review-repro.js` -- Helper module for the review step that runs a "defect not reproduced" check, reverting a diff's production changes and re-running its added tests, for brain-dump-derived adhoc fixes.
- `src/review-repro.test.js` -- This Node.js test file checks a "not reproduced" verification step by running real throwaway git repos and node:test files, covering checkFailsOnBase, review-repro.js, and its wiring in review-task.js.
- `src/review-routing.js` -- Routes pending review records to cloud-free or local review lanes in dispatch order, skipping claimed records and falling back to unchanged order when the queue is small and fresh.
- `src/review-routing.test.js` -- Tests for the review-routing module, checking how records are assigned to cloud and local review lanes, including stale-record handling, node-draft priority, and the default threshold.
- `src/review-runner-once-borrow.test.js` -- This file is a Node.js test suite that runs a review-runner shell script as a subprocess against temporary fixture directories and a local stub model server, checking whether an empty review queue borrows a waiting review from another project and exits with code 10.
- `src/review-skip-paths.js` -- This file is a JavaScript detector that scans added lines in non-test source diffs for skip, dismiss, archive, and early-exit patterns and reports them for review, with a 'findSkipPaths' export.
- `src/review-skip-paths.test.js` -- Unit tests for review-skip-paths.js, checking that the detector flags archived, dismissed, or skipped status labels, skip flags, early-exit identifiers, and gate-like functions in added diff lines while ignoring comments, test files, and moved code.
- `src/review-task-could-not-run.test.js` -- Contains two Node tests checking that verification output lists covering files that ran no tests, or reports none found.
- `src/review-task-create-targets.test.js` -- The file is a Node.js test suite with five tests checking that 'buildVerdictPrompt' in review-task.js emits a create-target block listing new file paths with pre-apply wording, and omits it for edits or empty responses.
- `src/review-task-empty-draft.test.js` -- It is a Node test file that checks the review gate refuses empty adhoc implement drafts (no code or diff) as needs-work before any vote is spent.
- `src/review-task-p4-age.test.js` -- A JavaScript test file containing five node:test cases that check planP4Gate refuses or advises on P-4 failure-state plans depending on draft timestamps relative to a cutover moment.
- `src/review-task-split-prompt.test.js` -- The file is a Node.js test suite with four tests that check the wording of verdict prompts built by buildVerdictPrompt for split and non-split review tasks.
- `src/review-task-verify-gate.test.js` -- Tests that verify the verification gate blocks failing diffs identically for performance_fix and adhoc tasks, and that the grounding re-check sweep never auto-approves them.
- `src/review-task-zero-votes.test.js` -- Tests that a review task with zero real votes on an adhoc source never passes through, while one real vote still does.
- `src/review-task.js` -- This JavaScript file is a review step that reads a queued task and decides whether it is approved or blocked, porting the local review-provider path.
- `src/review-task.principles.test.js` -- A Node.js test file that sets up temporary directories and a principles file, then checks that a principle refusal from reviewTask() returns needs-work with reasons[0] equal to blockedReason and naming P-1.
- `src/review-task.test.js` -- This file is a Node.js test suite for review-task.js that covers the review gate's approval and rejection logic, including fixtures, stubbed task-source registration, and regression tests for a 2026-08-16 brain_dump_sort fix.
- `src/review-test-coverage-counter.js` -- Counts review-test gate outcomes (evaluated, wouldReject, rejected) per day in a JSON file under AGENT_MANAGER_INSTANCES_DIR, written atomically and failing silently.
- `src/review-test-coverage-counter.test.js` -- Four node:test cases verify that recordTestGate tallies daily evaluated, wouldReject, and rejected counts correctly in a JSON file, including date keys, failure handling, and JSON validity.
- `src/review-test-coverage.js` -- Pure, I/O-free module that decides whether a code diff needs a test by checking repo-local test files and override rules.
- `src/review-test-coverage.test.js` -- Tests for the test-coverage review logic ('testCoverageVerdict'), covering its rules and the default file lister that scans real folders under the repo root.
- `src/review-unclaimed.js` -- Node.js module that checks whether any non-empty queue/review/*.json file lacks a live claim, using pid liveness and a 3-hour claim age limit, and exports helper functions plus a CLI exit-code check.
- `src/review-unclaimed.test.js` -- Its test suite checks whether unclaimed review items in a queue are correctly detected, accounting for live, dead, stale, and malformed process claims.
- `src/review-undefined-after-removal.js` -- The file is a JavaScript module that detects identifiers left undefined after a change removes their declarations, by rebuilding the post-change file and scanning it.
- `src/review-undefined-after-removal.test.js` -- This file is a Node.js test suite, run with node --test, that checks a review tool called findUndefinedAfterRemoval for reporting names that are used after their declarations are removed, across destructuring, parameter, and catch cases.
- `src/review-verify-constants.test.js` -- This file is a Node.js test suite with four tests that check extracting changed module-level constants from diffs and selecting covering Python tests, including one that verifies the deps-object route.
- `src/review-verify-dash-title.test.js` -- Regression test confirming that a test title starting with two dashes still runs under node --test using the equals-form --test-name-pattern filter.
- `src/review-verify-endings.test.js` -- This test file checks that a failure appearing earlier than the last 4000 characters of a base test run's output is still counted as pre-existing rather than blamed on the draft diff.
- `src/review-verify-fixture.js` -- The file is a JavaScript module exporting 'makeDeps', a mock-dependency factory with modes like 'pass', 'fail-with-diff', and 'throw' for driving verifyDiff.
- `src/review-verify-gate.test.js` -- Tests for how the review verification gate summarises and classifies failing tests and blocks on degenerate or failed plans.
- `src/review-verify-outcomes.test.js` -- Node test file asserting verifyDiff returns one result object with status and reasons across passing, failing, and erroring test runs.
- `src/review-verify-preexisting.test.js` -- Test file that checks the review gate lists already-failing base tests as pre-existing and still blocks diffs that truly break a test.
- `src/review-verify-pytest.test.js` -- This file is a Node.js test suite that checks verifyDiff's handling of pytest and unittest test files, covering pass, fail, missing-pytest, and error cases.
- `src/review-verify.js` -- This file is a JavaScript module that runs executed verification for a review step by applying a diff in a scratch worktree, running covering tests and acceptance commands inside a sandbox, and returning passed, failed, or inconclusive.
- `src/review-verify.test.js` -- This file is a Node.js test suite with cases for 'capFailureMessages', 'pythonTestArgs', 'pythonTestCommandNote', and a 'pythonSandboxUnresolvedDependency' section that is cut off partway through.
- `src/review-vote-decision.js` -- This JavaScript module defines 'runVoteAndDecide', which waits for a free local model, builds a verdict prompt, takes a 3-vote majority, and records vote summaries.
- `src/review-vote-decision.test.js` -- This is a Node.js test file that uses node:test and assert to check the vote and approve/block decision logic (runVoteAndDecide) through stubs and end-to-end reviewTask() calls with a fake majority vote.
- `src/review-vote-discount.js` -- This file is a JavaScript module that exports discount rules for REJECT review votes, classifying withdrawn objections and claims about undeclared names or missing files.
- `src/review-vote-discount.test.js` -- A JavaScript test file that checks how review votes containing undeclared-variable claims are discounted, withdrawn, or counted, using sample vote and diff text.

## reviewer

- `src/reviewer-hallucination-guard.js` -- Reviewer-quote checker module that flags double-quoted spans in a reviewer's text that don't appear in the implementer's response.
- `src/reviewer-hallucination-guard.test.js` -- Tests for a detector that flags quoted spans in a reviewer's response as hallucinated when they don't appear in the source text.

## role

- `src/role-wake.js` -- Routes events and numbers to owning roles, filing wake questions for stalls and stopped loops.
- `src/role-wake.test.js` -- A Node.js test file using node:test that checks the role-wake module's routing, limit-based and stall-based wake behavior against a temporary pipeline store.

## root

- `src/root-drift.js` -- Rewrites task record file paths (promptContext files, Files: lines, fetchedFiles) from an old repo root to a new one, without mutating the input.
- `src/root-drift.test.js` -- Unit tests for the 'normalizeTaskPathsToRoot' function in 'src/root-drift.js', verifying that task file paths are correctly rewritten when the git root changes.

## run

- `src/run-bash-path.test.js` -- This file is a Node.js test suite that checks how 'runBashTool' sets up the sandboxed shell's PATH, blocks secret environment variables, and finds Rust toolchains.
- `src/run-cmd.js` -- Runs shell commands for the unattended pipeline with a timeout, optional logging, and a guarantee that it always resolves to an exit code and output instead of rejecting.

## sandbox

- `src/sandbox.js` -- This file is a JavaScript module that builds a bubblewrap-based filesystem sandbox for running unattended Claude Code CLI calls, with network left open and the host's user database kept out.
- `src/sandbox.test.js` -- This test file for sandbox.js checks that buildBwrapArgs and related helpers correctly order read-only and writable bind mounts, handle worktree .git paths, clear the environment, and place --dev, among other behaviors.

## schedule

- `src/schedule-cutover.js` -- Guards a cron-style job migrated from a systemd user timer, refusing to run it while that old timer is still enabled or running.
- `src/schedule-cutover.test.js` -- Tests that check whether a systemd timer is disabled and not running before the books-sync cutover is allowed to proceed.
- `src/schedule-ledger.js` -- Persists run state for the schedule registry as one atomically written JSON file, tracking each entry's runs, failures, and next due time.
- `src/schedule-ledger.test.js` -- Tests for the schedule ledger, which records each scheduled job's run state, results, failures, and process liveness in a JSON file.
- `src/schedule-loader.js` -- Loads and validates a schedule JSON file, defaulting missing nodes to "wok" and checking for duplicate entry IDs.
- `src/schedule-loader.test.js` -- Unit tests for the schedule loader's 'loadSchedule' function, covering valid files, error handling, default and pass-through fields, duplicate-ID detection, and the SCHEDULE_PATH override.
- `src/schedule-next-due.js` -- Computes when a schedule-registry entry is next due, and how many missed occurrences it has, from its cadence and timestamps without touching I/O or the clock.
- `src/schedule-next-due.test.js` -- Tests for a scheduler module that computes the next run time and due state for jobs on interval, wall-clock, or custom-rule cadences.
- `src/schedule-schema.js` -- Validates schedule entry objects (cadence, job, and optional fields) against the expected structure and value formats for the scheduler.
- `src/schedule-schema.test.js` -- This is a Node.js test file that checks the validation functions (validateEntry, validateCadence, validateJob) for a job schedule schema, covering cadence types, job types, and their error cases.
- `src/schedule-view.js` -- Read-only Schedule view that lists each registry entry's next due time, last run, result, and overdue status, plus the polls still pending replacement.
- `src/schedule-view.test.js` -- It's a Node test file for the schedule viewer, checking that 'view()' and 'cadenceText()' report entries, last runs, overdue flags, scheduler state, damaged-file errors, and the JSON command output.
- `src/schedule-watch.js` -- Watchdog script that reads the scheduler's run ledger and alerts the owner about overdue, repeatedly failing, misconfigured, or stopped scheduled jobs.
- `src/schedule-watch.test.js` -- Tests for the schedule watch, checking that overdue jobs, repeated failures, a down scheduler, and undelivered notices are flagged and reported correctly.

## scheduler

- `src/scheduler.js` -- The scheduler worker runs schedule.json jobs: run-command jobs as child processes and queue-task jobs filed into project pipelines.
- `src/scheduler.test.js` -- A Node.js test file for a job scheduler that uses fake timers, temp folders, and a collected notification list to test scheduling, missed runs, skipped overlapping jobs, failure isolation, and reloading of the schedule file.

## scoped

- `src/scoped-clarification.js` -- Turns ambiguous brain-dump tasks into scoped work items, or generates specific clarifying questions when the task details are too vague to scope.
- `src/scoped-clarification.test.js` -- A Node.js test file that checks the acceptance criteria for brain-dump task clarification, covering scoping, questions, escalation, and repeat-ambiguity handling.
- `src/scoped-test-runner.js` -- This file is a JavaScript module that scopes test execution to the test files covering a set of changed files, using co-located and reverse-dependency lookups with run caps and a timeout.
- `src/scoped-test-runner.test.js` -- This file holds unit tests for scoped-test-runner.js, which find and run the real node --test and python3 unittest files affected by a code change.
- `src/scoped-test-runner.whole-suite.test.js` -- This file is a Node.js test suite that checks whether a whole-suite test command is refused by run_bash, using an injected sandbox seam, with named test runs and task-level cases also covered.

## scratch

- `src/scratch-guards.js` -- Lists the things a scratch-folder cleaner must not delete, such as paths in use by processes, git worktrees, and mount points.
- `src/scratch-rules.js` -- Sets the rules for what the scratch cleaner may delete from /dev/shm, /tmp, and the test temp folder, and what it must always keep.
- `src/scratch-rules.test.js` -- It's a Node.js test file that checks the rules for identifying, protecting, and sweeping leftover temporary scratch folders, using only temp directories.

## script

- `src/script-extract.js` -- Provides a deterministic, V8-parser-based helper for extracting top-level functions and script blocks from JavaScript and HTML source, used by file-decompose moves.
- `src/script-extract.test.js` -- Unit tests for script-extract.js, the shared V8-parser-based logic for locating, extracting, and moving named top-level functions out of inline script blocks in HTML.
- `src/script-handler-dependency.test.js` -- This test file checks that a task marked with terminalDisposition 'recorded' in the done queue satisfies a dependsOn edge, while a done task without that disposition or a merge does not.
- `src/script-handler-registry.js` -- Registry module that maps task source names to script handlers, which local-draft.js calls before any model call to record results.
- `src/script-handler-registry.test.js` -- Unit tests for a script handler registry module, checking that handlers are registered, looked up per source, guarded against duplicates and invalid input, and reset between tests.
- `src/script-references.test.js` -- Regression guard tests that fail if any Python script launched by path from the JS modules or shell scripts goes missing from 'python/'.

## search

- `src/search-preflight.js` -- Preflight check that verifies the side-finding inbox holds at least one parseable record with a title, body, and tokens before a sweep proceeds.
- `src/search-preflight.test.js` -- Tests that verify the search pre-flight check confirms the side-findings inbox has at least one parseable, non-empty record before the sweep runs.

## serial

- `src/serial-intent.js` -- Heuristically flags whether an await-in-a-loop is intentionally sequential (via comments, sleeps, retries, cursors, early exits, or loop-carried state) so the performance scanner can skip likely-deliberate cases before dispatch.
- `src/serial-intent.test.js` -- This is a Node.js test file for 'serial-intent.js' that checks whether its 'detectSerialIntent' function correctly flags loops showing evidence of intentional serial execution (such as order comments, sleeps, retries, pagination, and loop-carried state) while leaving independent or parallelisable loops unflagged.

## shared

- `src/shared-branch-restore.js` -- Restores a hub sibling task's approved, unmerged work by re-applying its reviewed diff when a requeue of another task had destroyed its shared branch.
- `src/shared-branch-restore.test.js` -- This test file checks that a branch-restore feature correctly decides when to restore a task's shared-branch changes that were destroyed by another task's requeue, and writes the restored task back to the approved queue.
- `src/shared-branch-siblings.js` -- CLI wrapper that prints the live sibling tasks on a shared git branch for the Python dashboard, exiting 2 on error so callers keep the branch.

## shm

- `src/shm-scratch-sweep.js` -- Plans and removes stale top-level entries in a scratch folder (such as /dev/shm or /tmp) while skipping protected, in-use, worktree, and mounted items.
- `src/shm-scratch-sweep.test.js` -- Tests for the shm scratch sweep script, covering which old temp entries get removed, which are kept, and the CLI's dry-run and ledger logging.
- `src/shm-sweep-status.js` -- Provides helpers to read the last run record from a shared-memory sweep ledger file and to report inode usage for a /dev/shm mount point.

## side

- `src/side-finding-origin.test.js` -- Tests that verify side findings are routed to the project whose pipeline raised them, and that brain-dump sorting and investigation-finding classification behave correctly.
- `src/side-finding-sweep.js` -- Sweeps the side-finding inbox into brain-dump.json in batches, merging repeats of an existing machine-raised finding into a count-tracked entry and filing new ones as captured.
- `src/side-finding-sweep.test.js` -- This test file checks that the side-finding sweep files new findings as captured entries, merges near-duplicates only into machine-raised entries (never suppressed or human-typed ones), and numbers serials correctly.
- `src/side-finding.js` -- Extracts "SIDE-FINDING:" blocks from model responses and files them into an inbox, after injecting an instruction that tells the model how to flag unrelated defects.
- `src/side-finding.test.js` -- Test file for side-finding.js, checking how SIDE-FINDING blocks are injected into prompts, extracted from responses, de-duplicated, capped, and written to an inbox.

## signature

- `src/signature-parse.js` -- Parses a blocked-task signature like 'source::category' into its source and category parts, splitting on the last '::'.
- `src/signature-parse.test.js` -- Contains Node.js tests verifying that parseSignature splits a signature string into its source and category at the last '::' separator.

## silent

- `src/silent-catch-gate.test.js` -- A Node.js test file that checks a silent-catch-block pre-dispatch gate, asserting it investigates incomplete or bare empty catch snippets and archives a complete try/catch with an intent comment while incrementing a dismissal counter.
- `src/silent-catch-plan-cap.js` -- Caps plan-stage output at 1500 characters for silent-catch-block findings expected to be dismissed, leaving all other rule and disposition combinations unchanged.
- `src/silent-catch-plan-cap.test.js` -- Unit tests for the silent-catch-plan-cap module, checking how plan output is capped to 1500 characters based on rule ID and disposition, and how the helper functions derive those values.
- `src/silent-noop.js` -- This file exports an 'isSilentNoop' check that flags certain "noop" task records as silent failures, plus helpers 'newestReviewVerdict' and 'CODE_DOMAINS' for reviewing record history.
- `src/silent-noop.test.js` -- A JavaScript test file, using Node's built-in test runner, that checks silent-noop classification, hub sibling blocking, and a noop-done-report script against temporary queue directories it creates.

## single

- `src/single-flight-lock-head.test.js` -- Node.js test file that checks a bash shell lock-queue head-selection rule against a JavaScript reference, using temporary folders and spawned shell processes.
- `src/single-flight-lock.js` -- This file is a Node.js module that reimplements a single-flight file lock, with per-process reentrancy, a FIFO ticket queue, and per-model lockfiles, compatible with a bash version that uses the same flock(2) lockfile.
- `src/single-flight-lock.test.js` -- This JavaScript test file checks lock acquisition backoff, discuss-waiting marker freshness, and priority marker functions, and it ends mid-sentence.

## site

- `src/site-traffic-monitor-classify.test.js` -- Unit tests checking that the site traffic monitor correctly classifies peer IP addresses (loopback, tailnet, LAN, other) and parses and counts established socket connections.
- `src/site-traffic-monitor-threshold.test.js` -- This is a Node.js test file with four tests that check how a site-traffic monitor counts site sockets against a configurable minimum (AGENT_MANAGER_SITE_PAUSE_MIN_SOCKETS), pausing, resuming, or backstopping accordingly.
- `src/site-traffic-monitor.js` -- Comments describe a monitor that pauses Agent Manager workers while site traffic is detected on local ports, then resumes them.
- `src/site-traffic-monitor.test.js` -- This is a Node.js test file that checks a site traffic monitor's pause logic, activity-file handling, socket counting, and port settings, and it ends mid-test.

## size

- `src/size-ratchet.test.js` -- Hard-fail size ratchet test that blocks source files over 500 lines or functions over 100 lines unless they are frozen on an allowlist, which can only shrink.
- `src/size-refactor-filer.js` -- A Node.js script whose header comments describe filing deduplicated refactor tasks for source files that exceed their size caps.
- `src/size-refactor-filer.stages.test.js` -- Tests that check the error stage tags and halt behavior of fileRefactorTasks(), covering corrupt state and queue files, ENOENT handling, and queueAdhocTask failures.
- `src/size-refactor-filer.test.js` -- Unit tests for the size-refactor filer, covering how it groups and dedupes refactor tasks and how dry-run and error handling behave.
- `src/size-refactor-on-merge.js` -- Scans files changed by each merge for size-cap overruns and files refactor tasks for them, with a dry-run default.
- `src/size-refactor-on-merge.test.js` -- It's a Node.js test file that checks the size-refactor-on-merge feature, which files refactor tasks for source files that exceed their size caps after a branch merge.

## source

- `src/source-file-patterns.js` -- The file defines a regular expression and an isSourceFile function that identify JavaScript (.js, .mjs, .cjs) and Python (.py) source files by extension, and exports them.
- `src/source-file-patterns.test.js` -- Tests that check whether a filename counts as a JavaScript or Python source file, reject look-alike names, and verify the SOURCE_RE pattern's source and flags.
- `src/source-owner-guard.js` -- Provides a fail-closed helper, 'ownerAllows', that checks whether the running root's canonical path matches a source's declared owner list, with unscoped sources allowed by default.

## split

- `src/split-chain-cut.test.js` -- This JavaScript test file checks that a split request is queued as ordered ordinary tasks, with the request as the final step, and that tests clean up temporary folders.
- `src/split-chain-link.test.js` -- This file contains Node.js tests using the built-in test runner that check the 'linkPiece' and 'becomeLastStep' helpers from 'split-chain.js', including throwing on unlinked later steps and setting 'dependsOn' values.
- `src/split-chain.js` -- This file defines helper functions for splitting a task into a chain of separate steps, each merged into main before the next begins, with a linking and cutting logic that is exported as module functions.
- `src/split-chain.test.js` -- This file is a Node.js test suite with assertions checking the behavior of split-chain.js functions like becomeLastStep, linkPiece, and stepNote, covering chained step text, dependsOn links, and nested piece stacking.
- `src/split-check.js` -- Checks a split of a parent task into child tasks for dependency and signature violations before the split branch is pushed.
- `src/split-check.test.js` -- Tests that verify the split-check tool correctly flags ordering, signature, and nonexistent-file violations in split specs.
- `src/split-coverage-judging-route.js` -- Defines the swap point that judges whether a candidate-split proposal covers every deliverable in the original request, including the prompt text used for that judgment.
- `src/split-coverage-judging-route.test.js` -- Unit tests for the split-coverage judging route, checking how original requests, recorded human design decisions, and coverage gaps are injected into the judge's prompt.
- `src/split-covers.js` -- Pure helper module that reports which parent acceptance lines each split step covers, flags uncovered lines, and feeds coverage gaps into the review prompt and the requeue gate.
- `src/split-covers.test.js` -- Tests for helper functions that check how a task's split steps cover the parent task's acceptance criteria and report coverage gaps.

## stacked

- `src/stacked-empty-diff.js` -- Pure function that classifies empty diffs from stacked tasks into already-landed, redraft-on-landed-base, or needs-clarification outcomes based on task end status, tool errors, and base branch state.
- `src/stacked-empty-diff.test.js` -- Tests that verify a pure classifier mapping stacked empty-diff run outcomes (already-landed, redraft, or needs-clarification) and their reasons, including guards against false "already-landed" results.
- `src/stacked-grounding.js` -- This JavaScript module resolves a git ref for stacked tasks, with helpers that read files, grep, and check blobs at a ref using git's object database.
- `src/stacked-grounding.test.js` -- Tests that verify the stacked-branch grounding helpers read files, grep, and resolve paths against real git refs on a throwaway repo and bare origin.
- `src/stacked-rederive.js` -- A JavaScript module exporting a pure rederiveChange function that returns the task content as resolved when base and task content match, and otherwise reports unresolved with empty content.
- `src/stacked-rederive.test.js` -- A Node.js test file with four tests for a 'rederiveChange' function, covering identical content, differing content reported as unresolved, and a TypeError for non-string inputs.

## stale

- `src/stale-code.js` -- Classifies whether a node's code is stale relative to the primary's HEAD by comparing commit SHAs and dates, using a pure 24-hour threshold.
- `src/stale-premise.js` -- A JavaScript module that builds a stale-premise report from cited paths by checking which are missing via injected 'exists' and 'ground' functions, performing no I/O itself.

## staleness

- `src/staleness-audit-dedup.js` -- This file is a helper module that detects duplicate and stale tasks by comparing text similarity while excluding hub-and-child and sibling relationships and file-target mismatches.
- `src/staleness-audit-dedup.test.js` -- Regression tests for the staleness flagger's duplicate-of rule, guarding against false positives between hub/child task pairs and different-file decompose hubs.
- `src/staleness-audit-signals.js` -- It is a Node.js module that detects stale, fabricated, and already-implemented blocked tasks by checking their history, rejection feedback, and repository state.
- `src/staleness-audit.js` -- This JavaScript module is a staleness audit that deterministically flags individual queue/blocked or queue/needs-clarification tasks for rechecking, without modifying queue files itself.
- `src/staleness-audit.test.js` -- This Node test file checks the staleness-audit module, covering how task activity is timestamped, how stale tasks and fabrication repeats are detected, and related candidate-selection logic.
- `src/staleness-auto-archive.js` -- Auto-archives stale blocked tasks flagged by a reviewed staleness-audit report recommending archive, only when real resolution evidence exists.
- `src/staleness-auto-archive.test.js` -- Unit tests verifying that the staleness-audit auto-archive module correctly parses audit recommendations and moves or flags original blocked tasks on a real temp filesystem, without human approval.
- `src/staleness-false-retire.test.js` -- This test file checks that the staleness audit no longer produces false "high, retire" flags, covering the cases where task titles say to create something, files are missing but being modified, cross-repo studies, and "already defined" symbol checks.
- `src/staleness-fastpath.js` -- Deterministic staleness recheck for scanner findings: re-runs the original rule against current file contents to decide whether the flagged issue still exists, avoiding slow LLM audits.
- `src/staleness-fastpath.test.js` -- Unit tests for the 'deterministicRecheck' function, using fixture rules to check registry lookup, per-file and repo-wide dispatch, path safety, file handling, and report text.
- `src/staleness-feature-preamble.js` -- Helper module that detects sibling feature records and strips "This piece is part of..." preamble paragraphs from text.
- `src/staleness-feature-preamble.test.js` -- Tests for a module that strips feature preamble text from task prompts and checks whether two tasks belong to the same feature, chain, or branch.
- `src/staleness-files-line.test.js` -- Tests that verify the 'invalidPremiseSignal' check ignores forward references to not-yet-created files when a task's own 'Files:' line names files that exist.
- `src/staleness-flag-action.js` -- Module that applies "already-implemented" closes to records when evidence confirms the work exists, with dry-run support and evidence-write callbacks.
- `src/staleness-flag-action.test.js` -- Unit tests for the staleness-flag-action module, checking that the "already-implemented" close action validates evidence, respects dryRun mode, and fires the trigger hook.
- `src/staleness-stacked-ref.test.js` -- Regression tests confirming the staleness audit doesn't wrongly flag tasks whose files exist only on a stacked chain branch, not the shared checkout.

## stall

- `src/stall-announcer.js` -- The file is a Node.js module whose code and comments describe a stall announcer that watches the blocked and needs-clarification queue folders and appends task_stalled events to each pipeline's journal.
- `src/stall-announcer.test.js` -- This file is a Node.js test suite that checks a stall announcer's handling of records in queue folders, emitting task_stalled events with reasons for blocked and needs-clarification tasks.
- `src/stall-cause.js` -- A Node.js module that asks a local model to pick one stall cause from a closed list and checks that the quoted line appears in the sent text.
- `src/stall-cause.test.js` -- A Node.js test file for a stall-cause classifier that checks its closed list of seven causes, JSON parsing, quote verification, prompt building, and the injected client's behavior.
- `src/stall-code-lines.js` -- The file is JavaScript code that gathers the base-branch code lines, functions, and tests named in a stall's stop text, and reports blocks that fit, blocks not fitting, not-found names, and errors.
- `src/stall-code-lines.test.js` -- This test file checks a module that returns code lines from a git base branch, covering line lookups, named functions, length limits, missing files, and git errors.
- `src/stall-correction.js` -- This JavaScript module builds prompts for a local model to write stalled-task corrections, then validates the model's replies by parsing the JSON, rejecting forbidden phrases and repeats, and checking that named files and functions exist.
- `src/stall-correction.test.js` -- A JavaScript test file for a stall-correction module, containing tests for buildPrompt, parse, check, decide, and ask functions, with assertions on file names, forbidden phrases, repeat detection, and a mocked client.
- `src/stall-decision.js` -- JavaScript module that narrows candidate actions by cause, history, and owner-only rules, then asks a model to pick one.
- `src/stall-decision.test.js` -- This file is a Node.js test suite with tests for a stall-decision module, covering narrowing of allowed actions, parsing and checking model responses, prompt building, and decision outcomes.
- `src/stall-facts.js` -- A JavaScript module that builds a fact sheet for a stalled task by collecting its stage, stop text, history, acceptance criteria, named files, dependency states, manager actions, and kept diff files, using injected dependency lookups.
- `src/stall-facts.test.js` -- This file is a Node.js test suite with in-memory fixtures that checks the stallFacts function's output for blocked records, field truncation, determinism, missing fields, dependency lookup failures, and history line limits.
- `src/stall-rule-facts.js` -- Builds six facts for a stalled task from its record, folder, and stall details, and exports a ruleFacts function for src/stall-rules.js.
- `src/stall-rule-facts.test.js` -- This is a Node.js test file, using node:test and node:assert, that checks the output of a ruleFacts function across true, false, and unknown cases and verifies decisions made by decideByRule.
- `src/stall-rules.js` -- Pure JavaScript module of ordered rules that settle stalled tasks without a model call, returning a decision or null.
- `src/stall-rules.test.js` -- This file is a Node.js test suite that checks the 'decideByRule' function from './stall-rules' against fixture stall records, asserting the expected action and rule names.
- `src/stall-step-misses.js` -- This JavaScript module records misses from small-model stall steps to a JSONL file and, on the second case of the same kind, files a fix task, never throwing errors.
- `src/stall-step-misses.test.js` -- This test file checks that recording a repeated step miss writes log lines, files a single fix on the second miss of the same kind, and that kind matching, error-path handling, and fix routing behave as asserted.
- `src/stall-steps.js` -- The file src/stall-steps.js holds a three-step runner that calls a model for each stall (cause, action, text), measuring each prompt against a token limit before sending it.
- `src/stall-steps.test.js` -- A Node.js test file that uses node:test and node:assert to check a 'runSteps' function from './stall-steps.js', covering scripted replies, prompt limits, escalation, and evidence validation.

## stalled

- `src/stalled-task-question-start.test.js` -- Node.js test that runs a bash function 'dead_process_pass' with a stubbed 'start_singleton_bg' and asserts it starts stall-announcer.js and stalled-task-question.js once each, with their own lock and log paths.
- `src/stalled-task-question.entry.test.js` -- This Node.js test file runs two tests that check a stalled critical task and a needs-work verdict each file a question record with the feature slug as entry and "dev-manager" as holder.
- `src/stalled-task-question.js` -- A JavaScript module that listens to each registered project's pipeline queue and turns stalled-task events into dev manager questions for critical tasks.
- `src/stalled-task-question.test.js` -- This test file contains Node.js tests for a stalled-task question feature, covering how a pending task whose text names a missing file is reported as a task_stalled event after a branch merge, with sandboxed temp repos and state directories.

## stop

- `src/stop-sh-drains.test.js` -- Tests that verify stop.sh stops pipeline drain processes (even with --keep-plugins), creates the pipeline-stopped marker, and force-kills stubborn drains, using a sandboxed HOME and private pattern markers.
- `src/stop-sh-orphans.test.js` -- Regression test ensuring scripts/stop.sh kills orphaned draft/apply child processes (even when no pidfiles exist) so the dashboard stops reporting a stopped pipeline as running.
- `src/stop-sh-plugins.test.js` -- Automated tests verifying that the pipeline stop script's '--keep-plugins' flag preserves plugin server processes and their pidfiles while still stopping pipeline daemons, using sandboxed fake processes and private markers.

## stranded

- `src/stranded-sources.js` -- Reports stranded task sources in pool projects, flagging work with no claiming lane or stalled work that the owner wants to hear about.
- `src/stranded-sources.test.js` -- This file is a Node.js test suite that checks the stranded-sources logic, covering which pending task sources have no capable lane, stalled lanes, and how claiming, pending-task, and last-attempt data are read.

## stuck

- `src/stuck-task-notifier.js` -- The file is a Node.js module that notifies the owner when premium tasks enter blocked or needs-clarification states, tracking seen entries in a state file and using event-driven waits.
- `src/stuck-task-notifier.test.js` -- This test file checks the stuck-task notifier by running scanOnce against temp directories with fake notify and task-reader functions, verifying open CEO questions, wake.log entries, and duplicate and error handling.

## sweep

- `src/sweep-chain-links.js` -- JavaScript module exporting sweepChainLinks, which gives each waiting chain step N>1 lacking dependsOn a dependency on its unique sibling step N-1 and logs unmatched or failed cases.
- `src/sweep-chain-links.test.js` -- The file is a Node.js test suite that uses an in-memory stub store to check that 'sweepChainLinks' links multi-step chain tasks to their sibling steps, leaves unfindable or ambiguous siblings unchanged, and logs those cases.
- `src/sweep-durations.test.js` -- Tests that verify a watchdog's sweep-duration recording: each script run through node logs its runtime, the record is replaced rather than accumulated, other node calls pass through untouched, and queue-watcher.sh sources the library.
- `src/sweep-gate.js` -- The file is a fail-open event gate that tells the watchdog whether each per-project sweep should run or be skipped, based on file fingerprints.
- `src/sweep-gate.test.js` -- Tests that a sweep-gate module skips reruns when inputs are unchanged and recovers safely from corrupt state files.
- `src/sweep-silent-done.js` -- Reads completed tasks in queue/done/ and lists those with decompose or question drafts and no build output, without modifying any records.
- `src/sweep-zero-hit-arch-import.js` -- Sweeps the blocked and parked task queues in one pass, closing arch_import tasks that have zero harness hits as no-op, with a dry-run default.

## symbol

- `src/symbol-existence-check.js` -- Checks whether a given symbol is defined in a source file by regex-matching Python, JavaScript, and class/function declarations, and logs dismissals.
- `src/symbol-existence-check.test.js` -- Tests that check whether a symbol is defined in a Python or JavaScript file, and that appending dismissal records to a JSON lines log works.

## sync

- `src/sync-check.test.js` -- This is a deterministic test file that checks whether hand-maintained copies of facts (such as the Python '_PREEMPT_CHILD_PASSES' allowlist and the duplicated 'INFRA_FAILURE_PATTERN' regexes) still match the real source code, failing when they diverge.
- `src/sync-io-in-loop-gate.test.js` -- Unit tests verifying that the sync-io-in-loop gate exempts small startup-time bounded loops while still flagging request-hot-path loops and large or unbounded loops.

## system

- `src/system-report-compute.js` -- This JavaScript file defines functions that classify tasks, scan task folders for activity in a time window, and compute downtime from uptime samples.
- `src/system-report-format.js` -- Provides helper functions that format an ISO timestamp as a localized date string, a number of seconds as a human-readable duration, and a USD amount to four decimal places.
- `src/system-report.js` -- A Node.js CLI that generates hourly, daily, and weekly pipeline reports, tracking task outcomes, downtime, and time spent on junk versus beneficial work, and files them into the Second Brain vault.
- `src/system-report.test.js` -- This file is a Node.js test suite for the system-report module, covering task classification, activity scanning, and handling of malformed task JSON.

## task

- `src/task-anchor-files.js` -- Extracts the file paths and ADR references a task names and reads their current contents, so edit prompts target the right files.
- `src/task-anchor-files.test.js` -- This test file checks that the task-anchor code picks which repo files to offer as edit targets, including windowing large files around matching lines and identifiers.
- `src/task-anywhere.js` -- Node.js module that searches for task JSON files across queue directories (drafting, pending, done archives, and others) and reads top-level header fields from them.
- `src/task-anywhere.test.js` -- Its test suite checks that 'findTaskAnywhere' locates a task by ID across pipeline queue lanes and archive folders, with correct precedence when duplicates exist.
- `src/task-chain-edit.js` -- Pure, deterministic editing functions for chain steps (edit, reorder, remove) that refuse changes to started, done, or removed steps.
- `src/task-chain-edit.test.js` -- Tests for the task-chain edit, reorder, and remove functions, checking that only queued steps can be changed and that removed steps keep their record.
- `src/task-completion-gate.js` -- A JavaScript module that exports a gateCompletion function, which returns whether a task with a decompose or question draft may move to done based on whether that draft was applied or resolved.
- `src/task-complexity-score.js` -- Scores a task's complexity on five binary factors (0 to 5) to suggest a low or high model tier, but has no call sites and does not route anything yet.
- `src/task-compute.js` -- Computes per-task model call totals (tokens, latency, cost, GPUs) from a read-only model-stats.db, returning zeros or null instead of throwing when data is missing.
- `src/task-disposition-debrief-single-line.test.js` -- Regression tests confirming that a pipeline_debrief apply detail resolves to a single 'filed' disposition and is never treated as a no-op.
- `src/task-disposition.js` -- A JavaScript module that determines the terminal disposition of applied tasks, defining terminal stages such as merged, abandoned, and pending-merge, and using git probes to check whether task code reached the main branch.
- `src/task-disposition.test.js` -- A JavaScript test file that checks the 'resolveDisposition' function's handling of task records, covering merged, pending-merge, abandoned, applied-direct, and filed outcomes, and ends mid-comment.
- `src/task-domains-registry.js` -- Derives the standard set of task domains from registered task sources (plus 'default' and 'adhoc') and provides shape lookups so every pipeline's task-domains.json stays consistent.
- `src/task-domains-registry.test.js` -- Tests that verify the task-domains registry lists standard domains, validates their shapes, and updates when new task sources are registered.
- `src/task-graph-cycle-guard.js` -- Provides a safe, iterative way to detect cycles, excessive depth, or the root in a task's parent chain.
- `src/task-graph-cycle-guard.test.js` -- Unit tests for findParentCycle, which checks whether a task's parent chain loops back on itself, exceeds a depth limit, or terminates normally.
- `src/task-history.js` -- Appends timestamped pipeline checkpoint entries to each task's history log, with shared persistence hooks and collapsing of repeated stages.
- `src/task-history.test.js` -- Unit tests for the task history module, covering collapsing repeated "exhausted" entries and the history persist hook.
- `src/task-links-client.js` -- Provides a thin, best-effort wrapper for recording and querying task links in task-links-db.js, using subprocess writes and read-only in-process reads.
- `src/task-links-client.test.js` -- Unit tests for the task-links client, checking that links are recorded, read in both directions, and handled safely when payloads are malformed or the database is missing.
- `src/task-links-db.js` -- Stores forward-only "mention" cross-references between task records in a SQLite database, recorded via a short-lived Node CLI subprocess.
- `src/task-live-record.js` -- Code that finds a task's live queue record by checking status folders in rank order (approved, review, drafting, pending, adhoc) and returns the most advanced match, reading only directory entry names.
- `src/task-log-reconcile.js` -- Standing sweep that reconciles each applied task's pipeline history log against git state (origin/main, unmerged agent branches, or vanished branches) and appends a terminal event so logs stay closed.
- `src/task-log-reconcile.test.js` -- This test file checks that the task-log reconcile script correctly closes out finished pipeline records, handling no-op, dismissed, abandoned, and malformed cases, and that it respects dry-run and remembers resolved records.
- `src/task-log-store.js` -- Writes a curated, git-ignored snapshot of each task's full history and metadata to task-logs/<taskId>.json for durable local reference.
- `src/task-log-store.test.js` -- Tests that verify the task-log store writes stable file paths and keeps full task history and prompt context while dropping bulky source snapshots.
- `src/task-order.js` -- Orders queue-like task lists by tiers (pinned, defaults, catalog, then others) as a pure, non-mutating function that takes its lists as parameters.
- `src/task-reference-check.js` -- Checks whether repo paths and branch names in a task's blockedReason exist in a project checkout, using local reads only.
- `src/task-shape.js` -- Deterministically classifies an adhoc task's shape (investigation, cross-repo, one-file-fix, or multi-file) before decomposition, so tasks aren't split incorrectly.
- `src/task-shape.test.js` -- A Node test file that checks task-shape classification of sample task texts, including multi-file, cross-repo, and investigation cases.
- `src/task-similarity.js` -- Ranks candidate tasks against a query using BM25 scoring with a distinctive-phrase bonus, to find duplicate or similar tasks.
- `src/task-source-registry.gate.test.js` -- Tests that verify a task source registry's gate wrapper, which blocks or passes 'next()' calls based on a gate function and validates gate types on registration and update.
- `src/task-source-registry.js` -- Registers task sources with an eligibility gate, records owner-mismatch suppressions to pipeline history, and resolves source and domain aliases for tasks.
- `src/task-source-registry.test.js` -- Unit tests for 'resolveSourceName()' in task-source-registry.js, covering the domain and source-based resolution, alias registration, and unresolved-source tracking.
- `src/task-sources-noop-release.test.js` -- Tests that a pipeline's dependency check treats empty "implemented" noop tasks and "needs-human-decision" or unresolved noops as unsatisfied, while other completed or no-code noops still release dependents.
- `src/task-sources-registry.test.js` -- The file is a test that freezes a snapshot of 28 registered task sources, checking their names, priorities, scopes, next/apply kinds, and config keys against a hardcoded list.
- `src/task-sources.js` -- This JavaScript file is the task-source selector for a drafting daemon, and it embeds full file text into each self-contained task JSON it writes, because the local model has no filesystem access.
- `src/task-sources.test.js` -- This file is a Node.js unit test suite for task-sources.js that covers the task-source registry, archive lookups, a pinned model profile, and the getNextTask allowlist.
- `src/task-state-hook.js` -- Hook that records a pinned task leaving its lane by appending a lifecycle row (with optional meter tokens) to pinned-lane-logs.json.
- `src/task-target-repo.js` -- Pure helper that turns a task's "owner/name" project name into a GitHub clone URL and repo name, returning null on invalid input.
- `src/task-target-repo.test.js` -- Unit tests for the getTaskTargetRepo function, checking that it parses "owner/name" project strings into a repo name and GitHub clone URL and returns null for malformed or missing input.

## test

- `src/test-box.js` -- Runs test commands inside a PID-namespace sandbox (unshare and setsid) so they can only signal their own processes, plus a check that the isolation works.
- `src/test-box.test.js` -- This JavaScript test file requires modules including test-box.js, sandbox.js, and review-verify.js, then defines tests that check whether boxed commands run in their own PID namespace and process group, and that the probe refuses boxes that fail to isolate.
- `src/test-branch-liveness-check.js` -- It's a Node.js test suite that checks the branch-liveness-check.js CLI's exit codes and JSON output against real temporary git repositories.
- `src/test-fix-hub0340.js` -- A Node.js test script that checks whether adhoc task sanity logic correctly distinguishes code-change requirements from documentation-only diffs.
- `src/test-scope-complexity-gate.js` -- Tests that the scopeComplexityGate function flags multi-endpoint requests touching an oversized file for decomposition, and skips decomposition for single-endpoint or unflagged-file cases.
- `src/test-tmp-cleanup.js` -- Makes a test file that records temp folders created via mkdtemp and removes them when the process exits or receives SIGINT/SIGTERM, so direct test runs stop leaking folders.
- `src/test-tmp-cleanup.test.js` -- Tests that verify a Node.js helper removes the temporary folders a process creates, even when it exits normally, crashes, or gets SIGTERM.
- `src/test_project_search_zero_findings_prompt.js` -- A Node.js test file that checks the 'projectSearchImplementPrompt' function's output includes zero-findings wording, a "do not narrate" instruction, and a "not a refusal" or "approvable" completion note.

## text

- `src/text-match.js` -- Provides a shared matcher for search queries that first tries an exact substring match and falls back to matching all query tokens in any order, case-insensitively.
- `src/text-similarity.js` -- Shared deterministic text-similarity helpers (token normalization, Jaccard overlap, and re-exported distinctive-phrase utilities) for comparing plain strings without an LLM call.
- `src/text-similarity.test.js` -- Unit tests for the text-similarity module, checking token normalization, Jaccard similarity, and distinctive-phrase matching for detecting near-duplicate findings.

## token

- `src/token-efficiency.js` -- Read-only report that sums model-stats.db calls per task and lane, joins each task's final queue result, and computes input tokens per merged task.
- `src/token-efficiency.test.js` -- This test file checks the token-efficiency report tool, verifying how model-call token counts are grouped by lane, day, and final task result from a queue and SQLite database.

## tool

- `src/tool-budget-profiles.json` -- Provisional tool-call budget and multiple placeholders, unmeasured with zero runs, for reviewer, drafter, and apply roles on local models.
- `src/tool-budget.js` -- A pure, timer-free per-run tool-call budget tracker that returns ok, soft, over, or hard verdicts as calls exceed a configured budget.
- `src/tool-budget.test.js` -- Tests for the tool-budget module, checking its soft and hard usage thresholds, per-run isolation, input validation, profile config, and absence of timers.
- `src/tool-loop-audit.js` -- The file is a measurement-only audit module that writes per-turn and per-tool-call NDJSON entries to a separate log, classifying how model turns ended and what results edit and write tool calls returned.
- `src/tool-loop-audit.test.js` -- This file is a Node.js test suite that checks the turn-end and tool-outcome classifiers, the audit writer and its off switch, the privacy rule, and the summary and CLI read side.
- `src/tool-timeout-log.js` -- A JavaScript module that wraps async tool handlers with a one-shot timeout, logging a line and returning a timedOut result when the limit is exceeded, and exporting withToolTimeout and runToolHandler.
- `src/tool-timeout-log.test.js` -- This file contains three tests and a fourth test for a tool-timeout wrapper, checking that timeouts log a line with tool, limit_ms, and elapsed_ms fields.

## trajectory

- `src/trajectory.js` -- This file is a JavaScript module that records agent-run trajectories as gzip JSON files, with a CLI for listing and showing them.
- `src/trajectory.test.js` -- This file is a Node.js test suite for trajectory.js that checks building, writing, reading, versioning, and listing of gzipped JSON trajectory recordings.

## transcript

- `src/transcript-index-facts.js` -- JavaScript module of pure functions that extract feature-forge, task-queue, repo/file, and design-doc references from parsed Claude Code transcript lines, sorted by line number.
- `src/transcript-index-sweep-inflight.test.js` -- This file is a Node.js test suite that checks a transcript index sweep's handling of pending writes, retries, cursor state, and dry runs.
- `src/transcript-index-sweep-retry.test.js` -- A JavaScript test file with three Node.js tests that check a transcript index sweep for retry behavior after a failed cursor save, first-time sweeps, and appending only new line ranges.
- `src/transcript-index-sweep.js` -- This JavaScript file defines a transcript index sweep that appends new lines from Claude Code session transcripts to SecondBrain notes and writes pending summary and decisions records, gated by an environment kill switch.
- `src/transcript-index-sweep.test.js` -- A JavaScript test file that uses Node's built-in test runner to check a transcript index sweep module, covering quote filtering, session note creation and appending, edit-tool detection, feature slug wiki links, and note naming.
- `src/transcript-session-end.test.js` -- Tests that verify the transcript session-end hook writes a single valid inbox marker per session and rejects malformed or unsafe session IDs.

## ui

- `src/ui-visibility-audit.js` -- The file is a deterministic hygiene detector that flags Flask routes in the dashboard with no frontend reference, as candidates for missing UI display.
- `src/ui-visibility-audit.test.js` -- Test suite for ui-visibility-audit.js, checking Flask route detection and whether each API route is referenced by the dashboard's frontend code.

## unlaunched

- `src/unlaunched-workers.js` -- Lists the unlaunched-trigger detector's code that finds plugin 'bin/*-trigger.js' scripts not launched by the watchdog or deliberately turned off, reporting them as JSON or tab-separated text.
- `src/unlaunched-workers.test.js` -- A JavaScript test file, marked 'use strict', that contains node:test cases for findUnlaunchedTriggers, using stubbed fs and git helpers and a CLI check that runs unlaunched-workers.js.

## uptime

- `src/uptime-log.js` -- Appends a timestamped health sample of each instance's heartbeat to a JSONL log, so system-report.js can compute downtime from gaps in the samples.
- `src/uptime-log.test.js` -- Tests for the uptime log module, checking that instance heartbeat samples are recorded, marked stale correctly, read within a time window, and pruned by age.

## usage

- `src/usage-headers.js` -- Builds X-AM-* usage-attribution headers for model calls, validating a closed set of consumer values (lane, review, loop, terminal, chat, other) and inferring a consumer when none is given.
- `src/usage-rollup.js` -- This file is a JavaScript module that builds and maintains an hourly usage rollup database from cloud-provider spend ledgers, with catch-up, reconcile, and rebuild operations.
- `src/usage-rollup.test.js` -- The file is a Node.js test suite that checks an incremental usage rollup against full rebuilds, torn and garbage line handling, account inference, ledger truncation, cost sums, and reconciliation.

## validate

- `src/validate-implement-truncation.js` -- Detects whether a model's implement response was cut off mid-output, so the review pipeline can reject broken drafts before applying them.
- `src/validate-implement-truncation.test.js` -- This is a Node.js test file that checks whether a validator correctly distinguishes truncated AI implementation responses (such as cut-off code or JSON) from complete ones, including prose, diffs, and quoted code.
- `src/validate-resolution.js` -- It validates a brain-dump resolution verdict by downgrading any 'yes' to 'unclear' unless its cited commit hash, file:line, or quoted phrase appears in the evidence pack.

## verdict

- `src/verdict-hold-guard.js` -- The file defines a pure JavaScript guard, decideVerdictWrite and isHeldForHead, that blocks automatic verdict writes from overwriting a person hold ('chat' or 'manual') recorded for the same sha.
- `src/verdict-hold-guard.test.js` -- The file is a Node.js test suite with assertions on 'decideVerdictWrite' and 'isHeldForHead' from './verdict-hold-guard.js', plus a check that that module contains no 'require()' calls.

## verify

- `src/verify-hub0879-fix.test.js` -- A test script that simulates a fact-checking scenario to verify that a draft citing a grep exit code passes when that code appears in recorded tool output.
- `src/verify-merged-work.js` -- Checks whether code from a task's diff still exists, by content, somewhere in the current repo, reporting present, partial, missing, or unknown.
- `src/verify-merged-work.test.js` -- Tests for verifyMergedWorkPresent, which checks by file content whether a task's merged code actually exists in the current repo, including code moved to other files.

## visible

- `src/visible-state-detector.js` -- Detects plan and diff text that adds user-visible state (state files, ledgers, queues, status fields) and checks that a P-5 line names where it appears at 375 px.
- `src/visible-state-detector.test.js` -- Test file for the visible-state detector, checking that new state (ledgers, state files, queues, record fields) is flagged while plain code and docs are not.

## wait

- `src/wait-for-change.js` -- Waits until a watched directory gains an entry (or a file is written), a catch-up is found, or a timeout expires, then prints one result line.
- `src/wait-for-change.test.js` -- Tests that verify the file-change waiter (src/wait-for-change.js) and the lane's idle-wait function in scripts/local-worker.sh, using real inotify on temp directories.

## wikilink

- `src/wikilink-card.js` -- The file is a Node.js script, src/wikilink-card.js, that provides a dashboard card for the wikilink command by checking codebase maps and reading the command's records.
- `src/wikilink-card.test.js` -- This file is a Node.js test suite that checks a wikilink card helper, covering config defaults, error messages, old link callers, and the check routine's page and skill-copying behavior.

## wire

- `src/wire-decomposed-blueprints.js` -- Registers Flask Blueprint modules into a decomposed source file's bottom, on a throwaway git worktree, deterministically, without the LLM.
- `src/wire-decomposed-blueprints.test.js` -- Tests for the wire-decomposed-blueprints module, covering how it splices Flask blueprint imports and registrations into app.py and commits them via git.

## wok

- `src/wok-recover.js` -- A JavaScript module for wok recovery that tries an SSH crash-recover, sends capped Wake-on-LAN packets to port 22's host, and sends urgent notifications when those attempts fail.
- `src/wok-recover.test.js` -- A JavaScript test file that checks wake-on-LAN recovery behavior, including magic packet bytes, a five-packet limit with one notification, state persistence across restarts, SSH retries, and reset.
- `src/wok-recover.wake-mac.test.js` -- The file is a Node.js test suite that checks a 'readWakeMac' function reads, trims, and returns the 'AGENT_MANAGER_WAKE_MAC' environment variable, returning undefined when it is unset, empty, or whitespace-only.

## work

- `src/work-log.js` -- A JavaScript module that writes per-task tool-call transcripts to queue/worklogs/<task_id>.json as capped, auditable work logs for draft attempts, with pruning and size limits.
- `src/work-log.test.js` -- The file is a Node.js test suite for a work-log module, checking how tool-call transcripts are appended, read, pruned, and merged per task.
- `src/work-queue-data.js` -- Serves the /api/work-queue data: builds the ordered, paged, filtered work-queue rows from the overseer's order file, joined with task, feature and friction records.
- `src/work-queue-data.test.js` -- This file is a Node.js test suite for work-queue data that uses temporary project folders, checking pins, paging, row sorting, and row fields such as title, status, rank, and severity.
- `src/work-queue-pins.js` -- This JavaScript module manages the owner's work-queue pins: it reads, writes, and applies a JSON list of pinned row numbers to ordered work rows.
- `src/work-queue-pins.test.js` -- It's a Node test file that checks the work-queue pinning feature, covering how pinned rows reorder the queue, dispatch order, the pins file, and the CLI.
- `src/work-queue-records.js` -- Builds the Work queue page's list of task records across registered projects, caching per-record summaries in an index file so only new or changed records are re-read.
- `src/work-queue-triage.js` -- Groups every open task by creation month and failure cause, oldest month first, so the owner can bulk-requeue or archive them after confirmation.
- `src/work-queue-triage.test.js` -- Unit tests for the work-queue triage function, checking how open tasks are grouped by month and failure cause and how dependent-task counts are computed.

## worker

- `src/worker-model-override.js` -- Reads the dashboard's per-instance model overrides from dashboard-settings.json so the lane registry, health probes, and routing see the model a worker actually runs.
- `src/worker-model-override.test.js` -- Tests that the worker model override setting from the dashboard settings file correctly replaces lane models and tiers, while ignoring invalid entries and missing or malformed files.
- `src/worker-switch-message.js` -- A JavaScript module that builds the one-line log message explaining why a worker is not claiming work, based on an operator switch marker or a node or global pause marker, and can print it when run with a worker ID.
- `src/worker-switch-message.test.js` -- This test file checks that the worker-switch message correctly reports whether a worker is paused by a node pause, switched off by its on-until time, or simply disabled by an operator.
- `src/worker-switch-reason.test.js` -- This file contains two Node.js tests that check whether setDisabled writes disabled-worker marker files containing a disabledAt timestamp, with a reason field only when one is supplied.
- `src/worker-switch.js` -- The file is a JavaScript module that sets up operator on/off switches and global or node pause markers for worker lanes, stored as marker files in a state directory.
- `src/worker-switch.test.js` -- A Node test file that checks worker disable and pause functions, including ID validation, pause expiry, and CLI exit codes.

## workflow

- `src/workflow-claim-order.js` -- Converts the authored workflow group order into cached claim-order priority bands, gated behind AGENT_MANAGER_PRIORITY_MODE=group, for the agent manager's claim path.
- `src/workflow-claim-order.test.js` -- Tests for the workflow claim-order logic, checking how groups map to priority bands and that sorting matches the displayed group priority order.
- `src/workflow-config.js` -- Optional authoring layer for the Workers dependency graph, defining groups, authored edges, and labels in a workflow.json file, validated fail-closed with returned warnings.
- `src/workflow-config.test.js` -- Unit tests for the workflow config loader, checking that its validation of groups, edges, and labels handles valid and malformed input correctly.
- `src/workflow-graph.js` -- This file is the pure builder that turns lanes, instances, topology, and model data into a deterministic workflow graph for the pipeline dashboard.
- `src/workflow-graph.test.js` -- Node test suite checking that buildWorkflowGraph correctly maps worker lanes, task classes, reviewer edges, offline placeholders, and model overrides into a workflow graph.
- `src/workflow-loop-types.js` -- Defines the loop-type grouping for the Workers graph, pairing the task pipeline and script/worker loops with model size info.
- `src/workflow-loop-types.json` -- A JSON config defining the schema for the pipeline-ops workflow loops (stalled-task, verifier, needs-work, and grill workers), their triggers, gates, and steps.
- `src/workflow-loop-types.test.js` -- Tests that verify how 'src/workflow-loop-types.js' derives loop types, steps, and model sizing from a workflow graph and registry.
- `src/workflow-overlay.js` -- Adds the optional authored layer from workflow.json to a built Workers graph, applying groups, parents, labels, and edges without mutating input or replacing derived routing edges.
- `src/workflow-overlay.test.js` -- Tests for 'applyWorkflowConfig' in 'src/workflow-overlay.js', checking how config-defined groups, labels, and authored edges are merged into a hand-built workflow graph.
- `src/workflow-priority.js` -- This module orders task sources by their registered claim priority (flat and authored-group ranks), and loads the full source registry so the claim path ranks plugin-registered tasks correctly.
- `src/workflow-priority.test.js` -- Unit tests for the 'workflow-priority.js' module, checking its flat and grouped priority ordering and competition ranking of task sources.
- `src/workflow-split.js` -- Pure, non-mutating function that splits one loop node of a workflow graph into several loop nodes, rewiring edges, parent links, and groups accordingly.
- `src/workflow-split.test.js` -- This test file checks that the 'splitNode' function correctly divides a workflow loop node into multiple parts, rewires its edges, and rejects invalid splits.

## working

- `src/working-notes-store.js` -- Saves and loads model-maintained working notes per session as JSON, truncating them to 1600 characters and warning when they go stale.
- `src/working-notes.test.js` -- This test file checks that working notes are saved, loaded, truncated to 1600 characters, and flagged with a warning when stale.

## worktree

- `src/worktree-retire.js` -- Script that retires finished, clean scratch git worktrees by moving them to an archive folder and pruning them, dry-run by default.
- `src/worktree-retire.test.js` -- Node test file checking that the worktree-retire script safely archives finished, clean git worktrees while keeping any that are dirty, unmerged, locked, held, or in use.

## other

- `src/agent-slug.js` -- Returns the last non-empty segment of a file path, treating both forward and back slashes as separators.
- `src/announce-shutdown.js` -- A Node.js script that announces a clean shutdown by POSTing a 'shutting-down' event with the node's Bearer token to a node registry, always exiting 0 and never printing the token.
- `src/atomizer-attempts.js` -- Read-only helper that folds the task atomizer's ledger and case files into per-stage attempt records for the dashboard's /atomizer page.
- `src/ceo-status-surface.js` -- The file is JavaScript that builds, writes, and reads a JSON status object containing per-category before/after counts and a list of unclassified ids.
- `src/core-ui-plugin-tab-debounce.test.js` -- This test file checks that the dashboard's core-ui.js redirects away from a vanished plugin tab only after two consecutive misses, with a present plugin resetting the count.
- `src/decode-group-b-content.js` -- Decodes Group B JSON envelopes so the review-runner's fixedLiterals compliance check compares real newline-containing code rather than escaped JSON text.
- `src/distinctive-phrases.js` -- Extracts distinctive 2–3 word phrases from text to capture what a line is about, split out from text-similarity.js for decoupling.
- `src/doc-accuracy-check.js` -- A deterministic, stateless checker that verifies every repo-relative .js or .md path referenced in AGENTS.md exists in the repository tree, emitting a JSON pass/fail verdict.
- `src/edit-file-tiers.test.js` -- Tests that the edit_file tool's tiered text matching (exact, whitespace/indentation-relaxed, and JSON-unescaped fallbacks) behaves correctly on real temp files, with the tiers on and off.
- `src/entry-points-register.test.js` -- Regression test confirming that the worker and reviewer entry points (local-draft.js, review-task.js, and the others) call ensureRegistered() at load so plugin task sources get registered.
- `src/evidence-pack.js` -- Builds a size-capped evidence pack for a brain-dump entry by safely checking its cited paths, identifiers, and recent git commits.
- `src/extract-task-points.js` -- Extracts numbered or bulleted WANTED and ACCEPTANCE points from task text into structured objects.
- `src/history.js` -- Records critical-borrow-failed events, with their task, project, and timestamp, into the home project's pipeline history log on a best-effort basis.
- `src/implementation-response-classifier.js` -- Classifies implementation responses as tool-call requests, meta-commentary, concrete changes, or non-implementation, using regex pattern checks.
- `src/import-cycles.test.js` -- Tests for the import-cycle ratchet script, checking that new, grown, or static import cycles fail while shrunk cycles must be recorded with --shrink.
- `src/inconclusive-review-retry.test.js` -- Test file checking that inconclusive review results are retried once with their draft, escalated to needs-clarification at the retry cap, and genuine rejects are still redrafted.
- `src/is-infra-error-patterns.test.js` -- Unit tests for the isInfraError classifier, checking that HTTP/gateway/errno infrastructure failure messages are flagged while bare numbers in code, line references, and test counts are not.
- `src/journalforge-handoff.js` -- Hands a journal-type, non-actionable brain-dump entry to JournalForge's local API via a time-limited child process, skipping ineligible or non-loopback cases.
- `src/log-tail.js` -- Event-driven log tail module that advances a cursor through in-order data chunks, fetching missing ranges via 'fetchFrom' when offsets mismatch.
- `src/marker-extraction.js` -- A shared, pure JavaScript helper that extracts CONCEPT-BUILD inline markers and AMPLIFY block markers from text, returning the cleaned text and parsed results.
- `src/misdirected-reclassify.js` -- A JavaScript module that reclassifies parked needs-clarification tasks mislabeled as infra-error requeues when their repo path or branch is missing, recording the prior reason in history.
- `src/missing-premise-resolver.js` -- Given a task object and a repository root, this module resolves a missing file path by matching its basename against a single walk of the repo (skipping .git), returning a resolved target, a draft note for zero or multiple matches, or an uninterpretable status.
- `src/name-sanitizer.js` -- Module that performs a deterministic first-name-only replacement of listed full names in text and objects before they enter shared or indexed stores.
- `src/new-test-gate.js` -- A JavaScript module exporting checkNewTestGate, which fails a change when it modifies non-test, non-docs code files and adds no new test names.
- `src/no-plugin-source-names.test.js` -- Guards against core production code naming plugin-owned task sources, enforcing ADR-0022 by scanning src, scripts, and Python dashboard files.
- `src/onboard-node.js` -- This JavaScript file defines an 'onboardNode' function that validates a node's config, registers it with lanes, creates a 32-byte token file if missing, and delivers the token over ssh via stdin.
- `src/planner-section-check.js` -- Pure JavaScript module that checks whether a plan's lines contain required markdown headings, matching trimmed and case-insensitively, and returns any missing ones.
- `src/premature-stop-retry.test.js` -- This file is a Node.js test suite with four tests that check how the reject-retry watchdog handles premature budget stops, requeues, and clean-slate readmits.
- `src/prerequisite-stop.test.js` -- Unit tests for 'detectPrerequisiteStop', checking that it catches STOP/PREREQUISITE lines and unquoted needs-clarification while ignoring quoted text, infra errors, and non-matching words.
- `src/principle-error-path.js` -- This JavaScript module exports two pure helper functions: findErrorPaths, which finds added catch or throw lines in a unified diff, and checkAcceptanceLineClaims, which checks file:line claims against diff hunk ranges.
- `src/principles.js` -- Parses and extracts labeled fields (Rule, Why, Plan question, Review check, Source) from a principles text block into a key-value object.
- `src/promote-adhoc.test.js` -- This Node test file runs the task-sources CLI's --promote-adhoc command against throwaway sandbox pipelines in its test cases.
- `src/prompt-tuning-audit.js` -- Helper module that gathers prompt-tuning corpus records and extracts prompt-builder source text for an allowlist of judgment-heavy prompts, without network calls or writes.
- `src/property-forager-readonly-role.test.js` -- Node.js test file that checks a read-only database role SQL script limits connections, sets a statement timeout, and excludes sensitive tables.
- `src/questions-page-cases.test.js` -- A Node test file that runs the questions page's script in a sandboxed VM with a fake document and fetch, and checks that cases without usage show "not recorded" instead of "tokens 0", along with step rows and daily settlement counts.
- `src/record-claim.js` -- A JavaScript module that implements an atomic, per-record claim mechanism using directory-based locking, with stale-owner takeover logic, owner and started files, and a shared review-claims convention.
- `src/recorded-tool-output.js` -- Module that extracts recorded tool-call output (exit codes, stdout, stderr) from draft attempts into tagged text strings, with exit-code aliases.
- `src/register-project.test.js` -- This file is a Node.js test suite that checks a register-project shell script's handling of malformed and valid projects.json and Second Brain links files, plus missing-file creation.
- `src/rust-file-lists.test.js` -- Tests that Rust (.rs) files are found by codebase search, grounding, citation checks, and path resolution while skipping target/ build output.
- `src/rx580-automation.js` -- A Node.js script that switches the worker-rx580 lane on while a weekly Claude plan limit is in force on a gateway and back off afterward, run via the 'check' command.
- `src/scope-complexity-gate.test.js` -- Tests the scopeComplexityGate function in src/local-agentic-write-draft.js, checking that it decomposes a task only when a prefetched file is currently flagged oversized and the task names enough API endpoints or domain keywords.
- `src/suppression-attribution.test.js` -- Unit tests confirm that recordSuppression() files one durable suppression record per taskId, even when distinct tasks share a signature, and that it is idempotent.
- `src/variant-of.test.js` -- Tests for variantOf task-source registration and resolution, the annotateVariants scorecard tagging, and the lanes.js --json output format.
- `src/voter-requirements.js` -- A JavaScript module exporting checkVoters, which checks each voter against required capabilities (reasoning, input modalities, context length) and returns pass, fail, or unverified statuses without I/O or mutating inputs.
- `src/web-fetch.js` -- A read-only fetch tool that retrieves a URL's content as text, stripping HTML tags and handling timeouts and HTTP errors.
- `src/wiki-content-apply-route.js` -- Provides the swap-point module through which the wikiforge content-pipeline plugin registers the real function that writes wiki_content task output to its separate WikiForge content-space repo.
<!-- wiki-index:end -->
