# agent-manager: src/lib/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## apply

- `src/lib/apply-clone-dirt.js` -- This JavaScript file defines helpers that classify git status output, restore generated Python cache files ('__pycache__' and '.pyc'/'.pyo') in an apply clone, and sort other dirty paths as unattributable.
- `src/lib/apply-clone-dirt.test.js` -- The file is a Node.js test suite with cases for healing generated '.pyc' and '__pycache__' changes in a git clone, covering modes, staged files, and error handling.
- `src/lib/apply-commit-guard.js` -- Guards the apply step by quarantining any staged files not in the reviewed diff before 'git commit', so unreviewed changes can't reach the pushed branch.
- `src/lib/apply-core.js` -- This file is a JavaScript module that manages a hook registry, task-source dispatch, and helpers for applying task results, and it is cut off mid-comment at the end.
- `src/lib/apply-core.test.js` -- This file holds Node.js unit tests for the assertStageableFiles guard and related apply-core.js helpers, covering path validation, child_process mocking, co-author trailers, and task-source registry branches.
- `src/lib/apply-main-batch.js` -- The file is a JavaScript module that exports helpers for applying a batch of tasks directly to main, with a gitRunner pre-flight check that validates required methods.
- `src/lib/apply-main-batch.test.js` -- Unit tests pinning how applyDirectToMainBatch records stale, skipped, and normal directToMain artifacts, plus a gated-triage pruning check.

## archived

- `src/lib/archived-dirs.js` -- Shared helper that defines one rule, skipping any directory named archive or archived (optionally underscore-prefixed, any case), so every directory walker ignores retired code.
- `src/lib/archived-dirs.test.js` -- Test file checking that directories named archive or archived are skipped by the file-lookup and grep walkers, so retired code isn't cited or treated as ambiguous.

## backtick

- `src/lib/backtick-identifiers.js` -- Returns the backtick-quoted identifier names from a task description as a deduplicated list, kept in a leaf module so two files can share it without importing each other.
- `src/lib/backtick-identifiers.test.js` -- Tests that verify the backtick-identifier leaf module keeps its behaviour after being moved, that both old import paths still resolve to it, that it has no requires, and that fact-checker.js and task-anchor-files.js no longer import each other.

## brain

- `src/lib/brain-dump-duplicate-check.js` -- The file is a deterministic pre-queue check that flags brain-dump entries as duplicates by matching cited file paths and the first identifier against queued entries and unmerged agent branches.
- `src/lib/brain-dump-duplicate-check.test.js` -- Unit tests for the brain-dump duplicate-check module, verifying that it detects repeated file-and-function entries and fails open otherwise.

## candidate

- `src/lib/candidate-dedupe.js` -- It builds a deduplication key for finding-driven candidate docs, so a candidate already in the doc (same file and function) is not appended again.
- `src/lib/candidate-dedupe.test.js` -- This test file checks that the candidate deduplication logic correctly flags duplicate refactoring findings by file and function, so the same issue isn't re-added to the candidates list.
- `src/lib/candidate-doc-refs.js` -- Helper module that gives git-aware, fail-open reads of a Docs/*_CANDIDATES.md file, so ID allocation and task generation use only merged or branch-aware candidate content.
- `src/lib/candidate-doc-refs.test.js` -- Tests that verify candidate-doc lookups read the merged default branch and include unmerged agent/* branches' candidate IDs, using real git repos.
- `src/lib/candidate-split-route.js` -- Exports a single helper, 'candidateSplitToHubEnabled()', which reads the 'AGENT_MANAGER_CANDIDATE_SPLIT_TO_HUB' env var to decide whether blocked candidate splits route to the coordinator hub.

## cited

- `src/lib/cited-path-grounding.js` -- Verifies file paths cited in a task exist under the repo and, when they don't, re-locates them by unique basename match, with no model calls or timers.
- `src/lib/cited-path-grounding.test.js` -- Tests for the cited-path grounding helpers, checking that create targets are skipped, unique basenames resolve, ambiguous or case-mismatched names don't, and unresolved paths get reported.

## context

- `src/lib/context-provenance.js` -- Builds a small, size-capped JSON "provenance stamp" recording which grounding sources (anchor files, grep hits, codebase-map paths) fed a task's plan draft.
- `src/lib/context-provenance.test.js` -- Unit tests for 'buildContextProvenance', checking that it builds the context-provenance stamp correctly from grounding, orient, and task data, including size limits and handling of malformed input.

## decompose

- `src/lib/decompose-context.js` -- The file defines and exports two helpers, hasDecomposeContext and getDecomposePieces, which read decompose-context fields from a task object.
- `src/lib/decompose-context.test.js` -- The file contains Node.js tests, using the node:test and assert modules, for the hasDecomposeContext and getDecomposePieces functions in ./decompose-context.js.
- `src/lib/decompose-draft-gate.js` -- Validates whether a decompose draft contains a well-formed JSON array of sub-task proposals, flagging prose-only or wrong-shape drafts, and defines a shared schema error class.

## deliberate

- `src/lib/deliberate-pattern-prefilter.js` -- Decides whether to auto-dismiss flagged sequential-await or sync-IO loop findings, using pure, fail-open rules for bounded loops or deliberate markers.
- `src/lib/deliberate-pattern-prefilter.test.js` -- Tests for a prefilter that decides whether flagged loop warnings (sync I/O or sequential await) should be auto-dismissed based on deliberate markers and bounded-loop patterns.

## draft

- `src/lib/draft-context-images.test.js` -- This test checks that the draft context sends task images to the local Ollama model and that a missing image file makes resolution throw an error.
- `src/lib/draft-context-skip.test.js` -- This test file checks that a preliminary decompose gate skips the size check for rejected or pre-resolved tasks, folds test-only pieces into code pieces, and leaves splits without test-only pieces unchanged.
- `src/lib/draft-context.js` -- This file is a JavaScript module, "draft-context.js", that resolves the local model call for a task by merging model-profile settings, vision images, and side-finding options, and it imports many other modules.
- `src/lib/draft-context.test.js` -- The file is a Node.js test suite that checks how 'runPreliminaryDecomposeGate' and 'draftAdhocBranch' handle feature-forge items, size-check failures, owner questions, and how-to-build questions using mocked contexts.
- `src/lib/draft-lifecycle.js` -- Shared helpers for the local draft workflow: writing task JSON atomically while keeping premium flags, checking whether Claude research drafting is enabled, and marking drafts as needing review.
- `src/lib/draft-lifecycle.test.js` -- Tests that verify the Claude pause mechanism is removed and that research_task drafting requires both AGENT_MANAGER_CLAUDE_SOURCES and CLAUDE_CODE_OAUTH_TOKEN.
- `src/lib/draft-sandbox.js` -- The file is a JavaScript module, src/lib/draft-sandbox.js, that gives draft worktrees a private copy of the repo's node_modules or strips criteria that need a toolchain, and its text is cut off mid-comment at the end.
- `src/lib/draft-sandbox.test.js` -- This test file checks how a draft sandbox copies node_modules into a git worktree, strips plan-derived criteria, and cleans up temporary folders.
- `src/lib/draft-side-effects.js` -- This JavaScript module defines helpers that keep side-effect files like lockfiles, node_modules, and Python bytecode out of a draft's staged diff, and flag unnamed deletions and saved test runs.
- `src/lib/draft-side-effects.test.js` -- A JavaScript test file, cut off mid-assertion, that checks path matching for lockfiles and node_modules and tests stageDraftChanges, isSavedTestRun, and changedFilesOfDiff behavior using a temporary git repo and a fake git helper.

## drafting

- `src/lib/drafting-model.js` -- Groups the Failures tab's piece and implement-run statistics by the model that drafted each piece, with a date filter for before-and-after comparison.
- `src/lib/drafting-model.test.js` -- Tests the drafting-model helpers and the failure reader against a temporary pipeline, friction ledger, and model-stats database, leaving the real state untouched.

## edit

- `src/lib/edit-set-syntax.js` -- Checks every file in a JSON edit set for syntax errors by parsing its resulting text in a temp copy, without applying changes to the repo.
- `src/lib/edit-set-syntax.test.js` -- Test file checking that every file an edit set creates or modifies still parses after the edits are applied in order.

## external

- `src/lib/external-resource-block.js` -- The file is a pure JavaScript module that classifies blocked tasks needing a human to provision an external resource, and builds retry guidance for them.
- `src/lib/external-resource-block.test.js` -- A Node.js test file with assertions for functions that classify external-resource blocks, classify planned operations, and produce retry guidance, using a config object mapping operation keys to resources and owners.

## fabricated

- `src/lib/fabricated-path-retry.js` -- This file is a JavaScript module containing recovery steps for implement drafts that cite nonexistent repository file paths, including a grounded redraft, a degenerate-revision retry, and recorded blocking.
- `src/lib/fabricated-path-retry.test.js` -- This file is a Node.js test suite with tests for functions that find correction candidates for fabricated file paths, run grounded and degenerate revision retries, and block tasks with fabricated paths.

## fact

- `src/lib/fact-checker-paths.js` -- A JavaScript module that exports four helper functions for checking negated headings, validating and normalizing split paths, and listing split pieces from a task object.
- `src/lib/fact-checker-paths.test.js` -- This file contains Node.js tests for fact-checker path and split-piece helpers, covering unsafe path detection, path normalization, negated headings, and list parsing.
- `src/lib/fact-checker-text-utils.js` -- Utility functions for fact-checker text handling: locating line ranges of a substring, extracting the changed span between two texts, and normalizing whitespace in code.
- `src/lib/fact-checker-url-utils.js` -- Extracts the domain root label from a URL's hostname, returning null for IP literals and invalid URLs, so named-service checks never exempt IP addresses.
- `src/lib/fact-checker-urls.js` -- It exports an isNamedServiceUrl function that checks whether a URL's domain root (at least 3 characters) appears as a whole word in source text, case-insensitively.
- `src/lib/fact-checker-urls.test.js` -- This file contains Node.js tests, using the node:test runner, for an isNamedServiceUrl function, checking that a URL's domain root is named in source text, with cases for short roots, substring matches, and unparseable URLs.

## failure

- `src/lib/failure-reader.js` -- This file is a Node.js module that reads task-failure records across registered projects, classifies failure causes, and produces summary reports for a Failures tab, with the file text stating it is read-only and makes no model call.
- `src/lib/failure-reader.test.js` -- A JavaScript test file that requires a failure-reader module and tests its classify and readFailures functions against temporary pipeline folders, projects.json, and a friction ledger, with the file text cut off mid-assertion.

## failures

- `src/lib/failures-cli.js` -- Command-line bridge that lets the Flask Failures tab read failure reports, record marks, and cache drafting-model data via the FF-1 reader.
- `src/lib/failures-cli.test.js` -- This file is a Node.js test suite for the failures CLI, checking its read, write-mark, refresh, lock-cleanup, and drafting-model modes against fake readers.
- `src/lib/failures-resolved.js` -- Stores the user's resolved marks for dashboard failure causes in a JSON file, with read and write helpers for it.
- `src/lib/failures-resolved.test.js` -- Tests that the failures-resolved module saves and reads resolution marks for failure causes, handling missing files, unknown causes, and empty task IDs.

## fetch

- `src/lib/fetch-throttle.js` -- Throttles repeated 'git fetch origin' calls per repository using a shared stamp file so watchdog scripts reuse one recent full fetch instead of launching many.
- `src/lib/fetch-throttle.test.js` -- Tests for the fetch throttle module, which limits each repository to one 'git fetch origin' per interval (default 45 s) shared across watchdog scripts.

## find

- `src/lib/find-canonicalize.js` -- Normalises typographic characters so Group B edit "find" strings match a file's real text, then restores those characters in replacements.
- `src/lib/find-canonicalize.test.js` -- Tests for a helper module that normalizes curly quotes and dashes in find/replace edits so they match the real file text.
- `src/lib/find-polluter.js` -- Finds the test file that first leaves a shared clone dirty by binary-searching prefixes of the file list, using injected run, check, and reset functions.
- `src/lib/find-polluter.test.js` -- Tests for findPolluter, which bisects a list of test files to find the one that leaves shared state dirty, and checks it returns inconclusive for flaky cases.
- `src/lib/find-recheck.js` -- Checks whether the final set of edits to a draft change will apply cleanly by replaying them in order against in-memory copies of the files, flagging any edit whose find string is missing or ambiguous.
- `src/lib/find-recheck.test.js` -- The file is a Node.js test suite that checks edit-simulation and recheck functions (find-recheck.js and recheckFinalEdits) by creating temporary repositories and asserting on edit results, but its text is cut off mid-assertion.

## gate

- `src/lib/gate-readmit.js` -- Provides paired re-admission predicates that let tasks stalled by the fixed plan-target and ungrounded-URL gates be released only when the corrected gates no longer block them.
- `src/lib/gate-readmit.test.js` -- Tests that verify when the gate should re-admit blocked plans and ungrounded-URL test fixtures, and when it should not.
- `src/lib/gate-verdict.js` -- Builds the model-free "false positive" draft for a pre-dispatch gate archive verdict, so flagged tasks flow through the normal review and apply pipeline instead of stalling in needs-clarification.

## git

- `src/lib/git-diff-capture.js` -- Captures a git diff by having git write it to a file, reads it back as utf8, and removes the file in a finally block.
- `src/lib/git-diff-capture.test.js` -- Test file that checks captureWorktreeDiff against a 45,000-line git diff, verifying full output without ENOBUFS, outFile cleanup on success, and a git "fatal" error for a missing worktree.
- `src/lib/git-empty-files.js` -- Moves empty (0-byte) git ref and loose-object files left by crashes aside into a dated quarantine folder so fetches can work again.
- `src/lib/git-empty-files.test.js` -- Test file for git empty-file healing: it checks that 0-byte refs and loose objects break fetch, get moved to quarantine, and fetch recovers.
- `src/lib/git-lock-utils.js` -- Removes stale git ref lock files in an apply clone, judging staleness by age and whether any git process is running in the repo.
- `src/lib/git-lock-utils.test.js` -- Tests for the git-lock-utils module, checking that stale ref lock files are removed only when old enough and no git process is running in the repo.
- `src/lib/git-ownership.js` -- Defines helpers that stop drafting sandboxes and task requests from attempting git write operations (commits, merges, pushes), since the pipeline itself commits and pushes unmerged branches.
- `src/lib/git-ownership.test.js` -- Tests that verify the git-ownership rule: they check that history-dependent git-write criteria are dropped, that git-write requests are refused while read-only git tasks are allowed, and that the rule text forbids committing, merging, and pushing.
- `src/lib/git-remote-check.js` -- Probes whether a named git remote exists in a repository by running 'git remote get-url', returning a boolean so apply-main-batch.js can flag local-only clones.
- `src/lib/git-timeout.js` -- Defines the per-call git timeout for agent-manager, read from AGENT_MANAGER_GIT_TIMEOUT_MS with a 60-second default and a 5-second floor.

## grill

- `src/lib/grill-model.js` -- Source file defining the Grill model labelling and grouping logic for Feature Forge tasks, used by the dashboard's Failures tab to report outcomes per Grill model.
- `src/lib/grill-model.test.js` -- Tests for the grill-model and failure-reader modules, using temporary Feature Forge folders, pipeline records, and a friction ledger to check which model ran each feature's Grill and how failures are reported.

## grounding

- `src/lib/grounding-correction.js` -- A JavaScript module that makes one correction attempt for a draft blocked over ungrounded citations, by asking a model to remove or ground the flagged names, rechecking the revision, and returning the corrected text or null.
- `src/lib/grounding-correction.test.js` -- The file is a Node.js test suite for a grounding-correction module, covering name extraction, prompt construction, correction attempts with stubbed models, and failure handling.

## harness

- `src/lib/harness-search.js` -- This JavaScript module exports helpers that refresh a task's fetched file context by healing declared files, adding cited context files, and relocating missing files within the repository.
- `src/lib/harness-search.test.js` -- This is a Node.js test file that checks the offline and failure handling of the project-search step in 'harness-search.js', including that searches where every query hits a transient network error are treated as network unavailable rather than as zero results.

## implement

- `src/lib/implement-critique-find.test.js` -- Unit tests verifying that the checkFindStrings function correctly flags missing, ambiguous, or valid find strings in edit items.
- `src/lib/implement-critique.js` -- This JavaScript module exports a critique-and-revision workflow for drafted code changes, with checks for missing files, find-string uniqueness, and test frameworks, but the text is truncated.

## inert

- `src/lib/inert-target.js` -- Decides whether a derived finding's target code is unreachable, using the dead-code scanner's flags and genuine triage verdicts to hold, retire, or re-admit the task.
- `src/lib/inert-target.test.js` -- This file is a Node.js test suite that checks how the inert-target module finds unreferenced "dead code" symbols cited in tasks and how it recognizes genuine triage verdicts in completed records.

## infra

- `src/lib/infra-outage.js` -- Helpers that classify errors as infrastructure outages or content errors, compute deterministic exponential backoff delays, and format give-up messages, with no I/O.
- `src/lib/infra-outage.test.js` -- A JavaScript test file containing node:test cases that check the backoff delays, give-up text, error classification, and review-text outage detection for src/lib/infra-outage.js.
- `src/lib/infra-recovery.js` -- Registers a handler that requeues tasks held for an infra outage (excluding content and design-question blocks) when the local model becomes ready.
- `src/lib/infra-recovery.test.js` -- It's a Node.js test suite checking that infrastructure-held tasks are requeued only when the local-model-ready event fires, and only for infra-blocked tasks.

## io

- `src/lib/io-avoidance-lines.js` -- Shared prompt lines that stop AI agents from triggering Ollama model reloads (a 21 GB disk-IO cost) when they plan, write, or review code changes.
- `src/lib/io-churn-detector.js` -- Shared, deterministic detector defining the code patterns (caller-set num_ctx, finite keep_alive, unload calls, direct Ollama POSTs) that cause Ollama to reload the model, used by prompt lines and pre-merge gates.

## js

- `src/lib/js-test-runner.js` -- Picks which test runner (node:test, vitest, or none) executes each JS/TS test file, based on its owning package.json.
- `src/lib/js-test-runner.test.js` -- Tests for js-test-runner.js, which picks node:test, vitest, or no runner for a JS/TS test file based on its owning package.

## leftover

- `src/lib/leftover-references.js` -- Checks a code diff for removed or renamed identifiers that the rest of the codebase still references, flagging likely ReferenceErrors or TypeErrors before review.
- `src/lib/leftover-references.test.js` -- This test file checks that the leftover-reference detector flags names removed in a diff that are still used elsewhere, while ignoring comments, docstrings, and unrelated files.

## main

- `src/lib/main-push-policy.js` -- Gatekeeper module that blocks the pipeline from pushing to the remote main branch unless a human-approved "merge" verdict exists for that exact commit.
- `src/lib/main-push-policy.test.js` -- Its tests check that the main-branch push policy allows only exact-head merge verdicts from human or worker sources, refuses everything else, and handles the env bypass.

## no

- `src/lib/no-split-correction.js` -- Exports noSplitReason, which returns a reason string when a newest correction or request text forbids splitting a task, else null.
- `src/lib/no-split-correction.test.js` -- A Node.js test file for a 'noSplitReason' function that checks whether a task's correction or request text forbids splitting the work, covering commit-apply directives, "build it whole" directives, and edge cases like short hex strings and mid-sentence phrases.
- `src/lib/no-split-directive.js` -- A JavaScript module that exports detectNoSplitDirective, which scans text line by line for the phrases "Do NOT split" or "DO NOT SPLIT" outside backtick spans and double quotation marks.
- `src/lib/no-split-directive.test.js` -- This file is a Node.js test suite with cases checking that a 'detectNoSplitDirective' function flags a "Do NOT split" phrase on unquoted lines, reporting its line number, and ignores it when quoted, in backticks, lowercase, or part of a longer word.

## outcome

- `src/lib/outcome.js` -- Defines a three-way outcome model (saved, needs_human, error) and a 'park()' helper that parks a worker item for human action with a reason and handoff details.
- `src/lib/outcome.test.js` -- Tests for the 'park' helper and 'OUTCOME' statuses in outcome.js, checking that parked items return a needs_human result with reason and handoff data.

## path

- `src/lib/path-validator.js` -- JavaScript module that checks whether file paths mentioned in a draft exist in a repository, suggests close matches for missing ones, and exports helper functions for path extraction and revision checks.
- `src/lib/path-validator.test.js` -- A Node.js test file that uses node:test and node:assert to check validateDraftPaths, findCloseMatch, isDegenerateRevision, and missingBacktickPaths from ./path-validator.js through a series of test cases, ending in an incomplete test.

## plan

- `src/lib/plan-needs-facts.js` -- Decides whether a plan-pass response is degenerate (empty, tool-call markup, or a stop-to-read phrase) and needs a re-orient pass, and builds the focus question for that re-orient.
- `src/lib/plan-needs-facts.test.js` -- Test file for the plan-needs-facts module, checking that plans needing codebase reads are flagged and buildReorientFocus picks the right file or fallback question.
- `src/lib/plan-presence.js` -- A JavaScript module exporting a presenceCheck function that reports whether planned paths and symbols are already present in a repository, using an injected search function and returning a status with evidence.
- `src/lib/plan-retry-strategy.js` -- Retries a degenerate or incomplete planner output with three progressively stronger prompt modifications before marking the plan as exhausted.
- `src/lib/plan-target-resolve.js` -- A pure JavaScript module that resolves a missing plan target path to create, correct, or block, using explicit create markers and repo-file candidate matching by basename, case-insensitive equality, or single-segment difference.
- `src/lib/plan-validation.js` -- Detects degenerate, incomplete, or exploratory planner output so it can be filtered before reaching the retry pipeline.

## poll

- `src/lib/poll-avoidance-lines.js` -- Shared prompt lines that steer planning, implementing, and reviewing code changes away from new polling loops and timers, toward event-driven triggers, with an explicit 'poll-ok:' exception marker.
- `src/lib/poll-calibrate.js` -- Scans a repository's tracked files for polling patterns and summarises the findings to calibrate the ADR-0024 pre-merge gate, without setting any threshold.
- `src/lib/poll-calibrate.test.js` -- Tests for the poll-calibrate script, checking that it counts polling loops per language and repo while skipping vendor directories, test files, and unreadable or non-code files.
- `src/lib/poll-detector.js` -- Shared, deterministic detector for "polls" (unbounded sleeping loops and self-re-arming or scheduled timers) across code files and diffs, per ADR-0024.
- `src/lib/poll-detector.test.js` -- Unit tests for poll-detector.js, checking annotation parsing, language and test-path detection, and finding output for setInterval polling rules.

## prior

- `src/lib/prior-feedback-block.js` -- This JavaScript module exports 'priorFeedbackBlock' and 'newestCorrection', which render prior rejection feedback and the newest person correction into text blocks for plan or implement modes.
- `src/lib/prior-feedback-block.test.js` -- This test file checks that the priorFeedbackBlock function formats prior rejections and corrections correctly for plan and implement modes, and that it throws on unknown modes.

## prompt

- `src/lib/prompt-assembly.js` -- Joins a list of stable and volatile prompt lines into one newline-separated prompt string, extracted from src/prompts.js.
- `src/lib/prompt-blocks.js` -- This file is a JavaScript module exporting helper functions that build prompt text blocks for acceptance criteria, fixed literals, prior rejection or verdict feedback, and strict-cite file constraints.
- `src/lib/prompt-contract.test.js` -- A Node.js test file that uses node:test and assert to check that three pinned instruction sentences appear verbatim in the prompt built by brainDumpSortImplementPrompt.
- `src/lib/prompt-implementation.js` -- Generates the implementation prompts for a task-integration pipeline, which ask the model to write JSON verdicts, deep-dive item write-ups, backlog candidates, and note classifications.
- `src/lib/prompt-implementation.test.js` -- This is a Node.js test file that checks the instruction text of the 'brainDumpSortImplementPrompt' prompt, ensuring it keeps the distinction between external research sources and this repo's own code, config, and queue state for the 'requiresResearch' field.
- `src/lib/prompt-planning.js` -- Module that builds the LLM planning and brain-dump triage prompts for tasks, extracted from src/prompts.js.
- `src/lib/prompt-resolution-check.js` -- Builds the plan and implementation prompts for a brain-dump resolution check, asking a model to judge from a git-built evidence pack whether a jotted note is already fixed.

## prune

- `src/lib/prune-retracted-candidates.js` -- Removes candidate blocks that main has already retracted from the rolling triage branch's Docs/*_CANDIDATES.md, then commits the removal.
- `src/lib/prune-retracted-candidates.test.js` -- Unit tests for pruneRetractedCandidates, which removes candidate blocks from an architecture-candidates doc on a triage branch when main has already retracted them.

## read

- `src/lib/read-config.js` -- Shared helper that reads the configured 'repoRoot' from 'config.js' and throws a 'ConfigReadError' if it is missing, with no fallback values.
- `src/lib/read-config.test.js` -- Unit tests for the 'readRepoRoot' helper in 'read-config.js', verifying it throws the correct 'ConfigReadError' for a failing, malformed, or missing 'repoRoot' config.

## shared

- `src/lib/shared-branch.js` -- JavaScript code that finds other tasks with applied work on the same agent/* branch, so requeue paths avoid deleting it.
- `src/lib/shared-branch.test.js` -- This JavaScript test file checks the behavior of shared-branch sibling detection, pipeline queue snapshots, and a CLI across multiple Node.js test cases.

## source

- `src/lib/source-scope.js` -- Gates task sources marked as core (agent-manager's own audits) so they run only when agent-manager is the active project, unless an environment override is set.
- `src/lib/source-scope.test.js` -- Test file verifying that core-scope task sources (pipeline self-audits) run only on the agent-manager repo and are skipped on other projects.

## structured

- `src/lib/structured-change.js` -- Validates whether a model's response is a structurally valid Group B change set (JSON edit, delete, or create items with repo-relative paths) and detects read-only tool-call requests, so the review gate doesn't wrongly reject short correct responses.
- `src/lib/structured-change.test.js` -- Unit tests for the structured-change validator, checking which text inputs count as valid delete, edit, or create change requests versus read requests or unsafe paths.

## sweep

- `src/lib/sweep-gpu-lock.js` -- Wraps local Ollama model calls from background sweep scripts in the GPU arbiter's lowest-priority mutex so they serialize against draft and review work.
- `src/lib/sweep-gpu-lock.test.js` -- Tests that verify the sweep GPU lock wrapper ('lockedModelFn') passes calls through, serializes across separate processes, and leaves non-function inputs unchanged.

## symbol

- `src/lib/symbol-claim-verifier.js` -- This JavaScript module checks whether symbol-absence claims in review block reasons are true by running a read-only 'git grep' against the base branch, dropping claims when the symbol is found.
- `src/lib/symbol-claim-verifier.test.js` -- This JavaScript test file, which the text shows as containing node:test cases for extractSymbolFromClaim, checkSymbolInBaseBranch, verifySymbolClaims, and applyVerification, builds temporary git repositories to check symbol-claim verification.

## syntax

- `src/lib/syntax-check.js` -- Helper module that gates syntax checks on changed files in the review pipeline, comparing parse results between the base and the diff, with TypeScript parsed in-process via esbuild or Node.
- `src/lib/syntax-check.test.js` -- Tests for the syntax-check module, verifying which checker is picked for each file type, how Python and TypeScript files are checked, and how errors are summarized.

## task

- `src/lib/task-audit.js` -- Defines helper functions that mark pipeline health and UI visibility audits as checked and record pipeline debrief coverage for a task.
- `src/lib/task-images.js` -- Loads and validates up to four absolute-path PNG, JPG, or WebP task images and returns them as base64 strings for Ollama vision calls, throwing on any unreadable or invalid image.
- `src/lib/task-images.test.js` -- Unit tests for the 'loadTaskImages' function, checking that it converts valid image files to base64 and throws clear errors for invalid inputs.
- `src/lib/task-leaf.js` -- Shared pure predicate 'isLeafTask' identifies tasks already confirmed as atomic leaves (via 'decomposedFrom' or 'rescopedFromDecompose') so decompose gates can skip offering the "too large" escape hatch.
- `src/lib/task-priority.js` -- Provides a helper function that reads a configured priority override for a task name from the config and falls back to a default value.
- `src/lib/task-resolve.js` -- Helper module that lists held tasks oldest-first and builds, deduplicates, and self-heals the path-prefetch resolve tasks used to suggest file paths.
- `src/lib/task-selection-loaders.test.js` -- Tests that verify task-selection.js uses registered adhoc and derived loaders for premium tasks, rejects invalid loader registrations, and avoids requiring task-sources.js.
- `src/lib/task-selection.js` -- Selects which task to run next by preempting the normal priority walk for premium-flagged and hub-tier adhoc and derived tasks.
- `src/lib/task-selection.test.js` -- This test file checks that premium-flagged and live-hub tasks in the queue are generated ahead of lower-ranked task sources, regardless of registry priority order.
- `src/lib/task-state.js` -- Defines the task state enum and the allowed transitions into the 'planner-failure' state for the HUB0316 task pipeline.

## test

- `src/lib/test-dependencies.js` -- Helpers that link a decomposed "tests" child task to the sibling task whose behavior it exercises, and validate those dependency edges.
- `src/lib/test-dependencies.test.js` -- Unit tests for the test-dependency logic that links test-writing child proposals to the implementation proposals they verify.
- `src/lib/test-framework.js` -- The file src/lib/test-framework.js decides whether a newly created test file uses a framework its package can actually run, and builds a matching test-conventions line for implement prompts.
- `src/lib/test-framework.test.js` -- Test file for the test-framework checker, verifying it detects which test framework each new test file uses and flags files whose framework has no configured runner.

## tests

- `src/lib/tests-only-fold-draft.test.js` -- This file contains Node.js test cases, run with node:test, for a foldDraftSplit function and an isVerificationOnlyPiece check that merge tests-only pieces into code pieces.
- `src/lib/tests-only-fold.js` -- This JavaScript module folds tests-only planned pieces into the code pieces they test, exporting helpers such as isTestFile, isTestsOnlyProposal, planTestsOnlyFolds, and foldedText.
- `src/lib/tests-only-fold.test.js` -- It is a JavaScript test file using node:test and assert that checks the behaviour of a tests-only proposal folding module, './tests-only-fold.js'.

## verification

- `src/lib/verification-failure-signature.js` -- Provides helpers that normalize a verification failure message into a stable signature and route a task to 'blocked' or 'needs-fix' depending on whether the same failure repeats.
- `src/lib/verification-failure-signature.test.js` -- Unit tests for the verification failure signature module, checking that failure messages normalize to stable keys and that routing returns needs-fix for repeated failures and blocked otherwise.
- `src/lib/verification-failure-text.js` -- Renders test failure objects or strings into readable, non-empty text for display in review and block-reason messages.
- `src/lib/verification-failure-text.test.js` -- Unit tests for the 'verification-failure-text.js' module, checking how it renders failure messages and unwraps message fields from objects, strings, and null values.
- `src/lib/verification-gate-route-format.test.js` -- Tests that verify 'renderFailureText' turns verification failure objects, nulls, and strings into readable text without showing "[object Object]".
- `src/lib/verification-gate-route.js` -- Builds a human-readable summary and classifies failures from executed verification results, routing genuine test failures separately from formatting defects.
- `src/lib/verification-gate-route.test.js` -- A unit test file checking that 'classifyExecutedVerificationFailure' labels a failed test run as a 'test-failure'.
- `src/lib/verification-patch-precheck.js` -- The file is a JavaScript module with comments and functions that pre-check a diff with git apply before tests run, returning status kinds and conflict details.
- `src/lib/verification-patch-precheck.test.js` -- Tests for the 'precheckPatch' function, checking that it correctly reports empty diffs, patches that fail to apply, valid patches, and 3-way merge fallback behavior on drifted worktrees.

## whole

- `src/lib/whole-suite-criteria.js` -- Defines helpers that replace whole-suite test criteria with covering-test criteria unless the task asks for the whole suite.
- `src/lib/whole-suite-criteria.test.js` -- This file is a Node.js test suite with tests for replacing whole-suite test criteria with covering-tests criteria, checking the plan prompt, and verifying input handling.

## other

- `src/lib/claim-audit.js` -- Three helpers that append best-effort JSON audit-log lines when hub-tier or feature-rank tasks displace others at the head of a claim queue, and when cloud lanes skip tasks due to the pass cap.
- `src/lib/continuation-isolation.js` -- JavaScript module exporting helpers to validate rejects, read and write a JSON handoff file, and list uncommitted paths.
- `src/lib/create-intent.js` -- Classifies whether a missing file path is meant to be created, using pure string and regex checks on the task and plan text.
- `src/lib/deep-dive-exhausted.js` -- Stamps a deep-dive community as exhausted in the coverage file when its retries run out, so the rotation stops reselecting it.
- `src/lib/deterministic-extract.js` -- Thin wrappers and helpers that route a task to the matching deterministic draft handler (script-extract, one-pass, node-module, blueprint decompose, and literal find/replace) and compute the plan token budget.
- `src/lib/dismissal-history.ts` -- Tracks task plan dismissals as structured audit events and provides lookup by task or bucket for retry and observability.
- `src/lib/escalate-oversized-draft.js` -- Escalates structurally oversized draft-call failures to a needs-clarification directory for a human to decide how to split or narrow the task.
- `src/lib/escalation-record.js` -- Defines a buildEscalation function that validates a single-statement decision and a non-empty array of evidence strings, then returns them as a record.
- `src/lib/fetched-content-set.js` -- The file defines JavaScript helpers that build a set of fetched content paths, extract backticked path citations from a draft, and find citations not present in that set.
- `src/lib/file-resolver.js` -- Resolves a bare filename to its full path(s) in a repository by case-insensitive basename search, reporting an exact match, candidates, or nothing.
- `src/lib/gpu-broker-url.js` -- Resolves the GPU broker base URL from the 'GPU_BROKER_URL' environment variable, falling back to a caller-provided value and stripping any trailing slash.
- `src/lib/inconclusive-review-retry.js` -- Bounded retry module that re-queues an inconclusive review block for the same draft up to a cap, then escalates the task to a human.
- `src/lib/index.js` -- It is the index module that re-exports the brokerUrlFromEnv helper from gpu-broker-url.js for other code in src/lib to import.
- `src/lib/lane-preference.js` -- Converts the AGENT_MANAGER_LANE_PREFERENCE_GRACE_SECS environment variable into a lane-preference grace period in milliseconds, defaulting to 120 seconds.
- `src/lib/local-client-ready.test.js` -- A Node.js test file that checks the local-model-ready event fires exactly once per successful callOnce or call and never on failure or after unsubscribe.
- `src/lib/model-search.js` -- Provides forgiving, pure helper functions that normalize and fuzzy-match model tags, workers, and queue item names for human search.
- `src/lib/near-match.js` -- Finds files elsewhere in a repository that share a missing path's basename, skipping node_modules and .git, to suggest near matches.
- `src/lib/ollama-lock-key.js` -- Derives the per-endpoint lock keys (one per physical GPU) that serialize Ollama access, so the interactive chat and worker lanes contend correctly.
- `src/lib/prefilter-audit.js` -- Logs each pre-filter dismissal as a JSON line to a sink file and keeps an in-memory per-rule count for review.
- `src/lib/proposal-accounting.js` -- Computes counts, dropped proposals, and unmatched titles for a decomposition by comparing proposals against children, refusals, and folds.
- `src/lib/rebuildStaleSharedDocs.test.js` -- Tests that verify a stacked-branch rebuild auto-resolves cherry-pick conflicts on the shared generated docs file Docs/ARCH_IMPORT_CANDIDATES.md.
- `src/lib/rebuildStaleStackedBranch.js` -- Rebuilds a stale stacked git branch from current main by replaying its unique commits, rescuing the old tip first.
- `src/lib/reject-retry-check.js` -- This JavaScript module, decomposed from a larger file, contains helper functions that classify rejected-task retries, fingerprint deterministic blocks, and guard one-shot clean-slate re-admission.
- `src/lib/repo-apply-hold.js` -- The file defines functions to set, get, and clear a per-repo apply hold record stored at .git/agent-manager-repo-apply-hold.json, written atomically via writeJsonAtomicSync.
- `src/lib/require-scan.js` -- Scans JavaScript source text to list module specifiers from require, import, and from statements while ignoring comments and literal contents.
- `src/lib/review-capacity.js` -- Helpers that classify provider capacity limits (HTTP 429, plan limits, five-hour limits) apart from ordinary review failures, and compute retry or resume times.
- `src/lib/runtime-data-paths.js` -- Maps per-repo runtime data files that pipeline runs write, so they stay exempt from blocking an apply.
- `src/lib/rust-detect.js` -- Checks whether a repository is a Rust project by testing for a Cargo.toml file at its root.
- `src/lib/size-check-policy.js` -- This JavaScript module exports a pure function, decideSizeCheck, that decides whether the preliminary size check runs, based on an env flag and a model-ID prefix.
- `src/lib/stalled-task-worker.js` -- A JavaScript class, StalledTaskWorker, that resolves bare filenames in plan text to full repo paths and handles retry logic and dismissal recording for truncated plans.
- `src/lib/stronger-tier-retry.js` -- Picks the biggest-tier lanes to redraft a rejected decompose task at the retry cap by returning an avoidLanes list that excludes smaller lanes, or null when no stronger attempt remains.
- `src/lib/transient-remote-error.js` -- Defines a error class and helpers that classify unreachable git remote failures (DNS, connection, or network errors) as transient, retryable issues while leaving auth, missing-ref, and merge-conflict errors as blocking.
<!-- wiki-index:end -->
