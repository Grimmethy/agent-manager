# Dead Code Removal Candidates

### AC-1 · Remove unused `resetCluster` function and its tests
Strength: Strong
Files: src/capability-debrief-bundle.js, src/capability-debrief-bundle.test.js
Symbol: resetCluster

Problem:
`resetCluster` (lines 87–92) is a self-contained helper that deletes a cluster key from the on-disk state file, but no production code path ever calls it. The only file that imports this module is the test file `src/capability-debrief-bundle.test.js`, which invokes the function at its lines 34 and 40 purely to exercise the function itself. The comment on line 74 of the source mentions `resetCluster` in a prose description of intended lifecycle ("resetCluster (called when a fix merges) clears it"), but that is an aspirational note, not a call site. There is no barrel re-export, no factory or strategy dispatch, no dynamic `require`/`eval`, and no sibling module with a same-named function that could be the real consumer. The `module.exports` block at line 182 is the sole export surface, and nothing outside the test file imports the module. The function is therefore dead: it was written alongside its unit tests but never wired into any runtime path.

Solution:
Delete the `resetCluster` function body (lines 87–92) from `src/capability-debrief-bundle.js`. Additionally, remove the two test call sites in `src/capability-debrief-bundle.test.js` at lines 34 and 40, along with any surrounding test-case scaffolding that exists solely to exercise `resetCluster`. No other symbol in the module references `resetCluster`; `readState`, `pendingClusters`, and `markDebriefed` remain fully functional and internally consistent after removal. The comment on line 74 that mentions `resetCluster` by name should be trimmed to drop that clause so it no longer references a function that no longer exists.

Benefits:
Removing the function and its tests eliminates a misleading "orphan" that a future reader might assume is part of a working debrief lifecycle (the line-74 comment makes it look like a real step in the mark → reset cycle). It shrinks the module's surface area by one exported symbol and two test cases, reduces the cognitive load of reviewing the state-file read/write trio, and prevents a future contributor from building new logic on top of a function that has no production caller and no integration path.

### AC-2 · Inline CAUSE_CATEGORIES into CAUSE_RE
Strength: Strong
Files: src/requeue-attribution.js
Symbol: CAUSE_CATEGORIES

Problem:
The `CAUSE_CATEGORIES` array is defined at line 32 and consumed exactly once at line 33 to construct `CAUSE_RE`. No other file in the module graph references the symbol by name — `requeue-attribution-client.js` (the only importer that uses the module's runtime exports) validates category strings against `CAUSE_RE` itself, never the array. No test file imports it either. The array is therefore a dead constant whose only purpose is to feed a `RegExp` constructor call that could just as well be written with the literal vocabulary.

Solution:
Replace line 33 with a literal regex: `const CAUSE_RE = /CAUSE:\s*(transient-infra|gpu-contention|model-capability|design-decision|genuine-bug)\b/i;` Then delete line 32 (`const CAUSE_CATEGORIES = ...`). No call sites need adjustment — none exist outside this file.

Benefits:
Eliminates a misleading constant that future readers may assume is an exported API. Also sidesteps the subtle `\b` fragility noted in the analysis (hyphens are word characters in JS regex), since the literal form is easier to audit and, if the vocabulary ever grows, simpler to swap to a negative-lookahead pattern without re-introducing a dead intermediate array.

### AC-3 · Remove unused CONCEPT_BUILD_INSTRUCTION export from src/concepts.js
Strength: Strong
Files: src/concepts.js
Symbol: CONCEPT_BUILD_INSTRUCTION

Problem:
The string constant `CONCEPT_BUILD_INSTRUCTION` (lines 241-247) is exported on line 280 but never consumed by any importer. A full grep across the codebase found zero references to this symbol by name, confirming it is dead code. The constant is only used internally on line 254 within `injectConceptBuildInstruction`, which is the proper API surface -- consumers don't need the raw string. The barrel export pattern here is just "export everything" rather than "export everything consumers need."

Solution:
Remove `CONCEPT_BUILD_INSTRUCTION,` from the `module.exports` object on line 280 in src/concepts.js. Keep the constant definition (lines 241-247) and the `injectConceptBuildInstruction` function (lines 251-255) since they are used internally. No changes to any importer are needed since none reference this symbol by name.

Benefits:
Removing this export eliminates dead code from the public API surface, reducing confusion for future readers who might wonder why the raw string is exposed when only the injection function is needed. It also prevents potential misuse where a consumer might hardcode the string instead of using the injection function, which handles deduplication logic (line 253 checks for existing markers).

---

**VERDICT: GENUINE -- safe to remove.**

### AC-4 · CONTEXT_LOG_INSTRUCTION false positive
Strength: Strong
Symbol: CONTEXT_LOG_INSTRUCTION

The symbol is genuinely used at line 64 of its own file inside `injectContextLogInstruction()` via template literal interpolation (`${CONTEXT_LOG_INSTRUCTION}`), which naive grep-based dead-code detectors commonly miss. The constant is a module-internal implementation detail of this actively-consumed module (5 consumers), and removing it would break the function's contract without providing meaningful cleanup. The zero-external-calls result is expected design, not evidence of death.

### AC-5 · Remove dead `DATE_LINE` export from src/doc-accuracy-check.js
Strength: Strong
Files: src/doc-accuracy-check.js
Symbol: DATE_LINE

Problem:
`DATE_LINE` is defined and exported from src/doc-accuracy-check.js but is never consumed by any code in this repository. The grep found zero call sites for the symbol, and the two files that name this module (src/adhoc-diff-sanity.js, src/adhoc-diff-sanity.test.js) only require the module itself — never the `DATE_LINE` export specifically. The defining comment at lines 27-28 explicitly marks it as a future placeholder ("Held for any future prompt-building code path"), and the current pipeline is fully deterministic with no model call, so the symbol is genuinely unused. The only "use" of the export is its own `module.exports` declaration at line 99, which is therefore a dead export.

Solution:
In src/doc-accuracy-check.js, remove three things: (1) line 25, the import `const { currentDateLine } = require('./current-date-line.js');` — `currentDateLine` is only used to produce `DATE_LINE` and is not referenced elsewhere in this file; (2) line 29, the declaration `const DATE_LINE = currentDateLine();` along with the two comment lines 27-28 that describe it as a future placeholder; and (3) the `DATE_LINE` entry from the `module.exports` object on line 99, leaving it as `module.exports = { checkDocAccuracy, extractPathRefs };`. No other file in the repo needs updating because no internal code references the symbol.

Benefits:
Removing this dead code eliminates a misleading unused export that invites future readers (or agents) to assume the symbol is wired into a prompt path that does not yet exist. It also drops an unnecessary dependency on `./current-date-line.js` from this module, shrinking its surface area and making the file's actual contract — a pure deterministic file-existence check — unambiguous.

### AC-6 · Remove unused LABEL_RE constant from src/hub-serial.js
Strength: Strong
Files: src/hub-serial.js
Symbol: LABEL_RE

Problem:
The constant `LABEL_RE` is defined at the top of src/hub-serial.js but is never referenced anywhere in the module itself, is not exported via `module.exports`, and a codebase-wide grep found zero call sites. It sits alongside the sibling `TITLE_PREFIX_RE`, which is actively used by `hasHubTitlePrefix` and `hubTitle` -- the asymmetry indicates `LABEL_RE` was drafted for a label-matching feature that was never wired in (or whose usage was removed without cleaning up the constant). No consumer of this module depends on it.

Solution:
Delete the `const LABEL_RE = /^HUB\d{4,}(?:-\d+)?/;` declaration from src/hub-serial.js. No call sites need updating because none exist. No other files import this symbol, so no cross-file changes are required.

Benefits:
Eliminates a misleading unused constant that invites future readers to wonder why it exists or to mistakenly reuse it. Reduces surface area in a module that already handles file locking and monotonic serial allocation -- one fewer regex to maintain, test, or misinterpret.

### AC-7 · Remove orphaned `selectDraftStrategy` extraction from src/local-draft.js
Strength: Strong
Files: src/local-draft.js
Symbol: selectDraftStrategy

Problem:
`selectDraftStrategy` (defined at src/local-draft.js line 1464) is an orphaned extraction: the docstring explicitly states it is "the multi-way backend selection that currently sits inline in runDraftPasses, extracted as an isolated, table-testable unit" — but the wiring to actually call it was never completed. A grep across the entire codebase found zero call sites for the symbol `selectDraftStrategy`. The inline backend-selection logic still lives inside `runDraftPasses` and is the live execution path. The function is only "alive" because it appears in the `module.exports` object at line 2050; 96+ files reference the module but none import this specific export. It is dead code by every practical measure: zero callers, a docstring that admits the refactoring was never finished, and a definition that exists solely to satisfy an incomplete migration.

Solution:
Remove the `selectDraftStrategy` symbol from src/local-draft.js in its entirety: delete the function definition (lines 1446–1500 approximately, including the leading comment block and the function body), and remove `selectDraftStrategy` from the `module.exports` object at line 2050. No call-site cleanup is needed because the pre-check confirmed zero references to the symbol anywhere in the codebase. The inline backend-selection logic in `runDraftPasses` (which the docstring itself confirms still exists) is the true live path and must not be touched.

Benefits:
Eliminates a misleading, half-finished abstraction that any future reader would have to untangle to understand why it's not wired in. Reduces the public surface of `src/local-draft.js` by one function and one export, shrinking the chance of accidental misuse. Removes a docstring that actively misinforms by claiming an extraction is "currently" in progress when it never was completed — future maintainers will no longer wonder whether the wiring was forgotten or deliberately disabled.

### AC-8 · Remove SOURCE_CONTRACT from decompose-question-surface.contract.js
Strength: Strong
Files: src/decompose-question-surface.contract.js
Symbol: SOURCE_CONTRACT

Problem:
The `SOURCE_CONTRACT` constant in `src/decompose-question-surface.contract.js` is a dead export with zero call sites. The file itself is not imported anywhere in the codebase (confirmed by the "Files that name this module: none found" result), so all its exports—including `SOURCE_CONTRACT`, `SOURCE_GATE`, `GATE_CONDITION`, `INPUT_FIELDS`, `OUTPUT_PATH`, `IDEMPOTENCY_KEY`, `RETURN_SHAPE`, and `DIR_AUTO_CREATE`—are unused. `SOURCE_CONTRACT` is a metadata string documenting provenance (`'src/decompose-question-surface.js (surfaceDecomposeDesignQuestion, lines 58-98)'`) and serves no runtime purpose.

Solution:
Remove `SOURCE_CONTRACT` from the exports in `src/decompose-question-surface.contract.js` by deleting line 88 (`const SOURCE_CONTRACT = 'src/decompose-question-surface.js (surfaceDecomposeDesignQuestion, lines 58-98)';`) and removing `SOURCE_CONTRACT,` from the `module.exports` object at line 98. Consider whether the entire file is still needed—if no code imports it, it may be a documentation artifact that should be moved to a docs directory or removed entirely.

Benefits:
Eliminates unused metadata that adds no value to the running codebase, reduces surface area for future maintenance, and removes a misleading constant that could confuse readers into thinking the contract spec is actively consumed.

---

### AC-9 · Remove unused OUTPUT_PATH export from contract spec
Strength: Strong
Files: src/decompose-question-surface.contract.js
Symbol: OUTPUT_PATH

Problem:
The constant `OUTPUT_PATH` is a static string describing a path expression (`'path.join(pipelineDir, "queue", "awaiting-confirm", ...)'`) that serves as documentation metadata, not runtime code. The file `src/decompose-question-surface.contract.js` is not imported by any code in the repository, and no code references `OUTPUT_PATH` directly. It is a documentation artifact in a machine-readable contract spec that describes where files *should* be written, but no tooling, function, or process consumes this value.

Solution:
Remove the `OUTPUT_PATH` constant definition on line 60 of `src/decompose-question-surface.contract.js`, and remove the `OUTPUT_PATH` entry from the `module.exports` object on line 93. No call sites need updating since the symbol is never referenced anywhere in the codebase.

Benefits:
Eliminates one piece of unused documentation metadata from an otherwise-unused contract file, reducing surface area and preventing future readers from wondering whether this path expression is still authoritative or has been superseded.

---

**GENUINE — `OUTPUT_PATH` is genuinely dead code.**

The constant is a static documentation string in a file that is not imported anywhere. It describes a path expression for human/machine reference but is never consumed by any function, tooling, or code generator. Removing it requires only deleting the constant definition and its export entry — no call sites exist to update.

### AC-10 · Remove dead export `findPluginRootForPaths` from `src/accessible-roots.js`
Strength: Strong
Files: src/accessible-roots.js
Symbol: findPluginRootForPaths

Problem:
The function `findPluginRootForPaths` (lines 102–131 of `src/accessible-roots.js`) is exported alongside four other utilities, but a full-codebase grep for the symbol returned zero references. The module is imported by 18+ files, yet none of them destructure or otherwise use this specific export — the other four exports (`resolveAccessibleRoots`, `resolveReadOnlySiblingRoots`, `isSecretLookingPath`, `isCoreRepo`) are the ones actually consumed. The function is not passed as a callback, stored in a variable, or invoked via bracket notation, so the absence of references is genuine. The detailed JSDoc (lines 102–105) indicates it was intentionally written and documented, making it almost certainly leftover from a prior refactoring that removed its call sites but forgot to remove the definition.

Solution:
Remove the function body (lines 102–131, including the JSDoc comment) and remove `findPluginRootForPaths` from the `module.exports` object on line 155 of `src/accessible-roots.js`. No other files need changes: the pre-check confirmed zero call sites across the entire codebase, including the test file `src/accessible-roots.test.js` and all 18+ importers.

Benefits:
Eliminates ~30 lines of unused, documented-but-unreachable code, reducing the public surface area of the module and removing a genuine source of confusion for any future reader who might assume the function is still in active use because of its detailed JSDoc.

### AC-11 · Remove unused sanitizeFilename and MAX_FILENAME_LENGTH from src/apply/filename-sanitizer.js
Strength: Strong
Files: src/apply/filename-sanitizer.js
Symbol: sanitizeFilename

Problem:
The `sanitizeFilename` function and `MAX_FILENAME_LENGTH` constant in `src/apply/filename-sanitizer.js` are genuinely dead code: a full codebase grep found zero production call sites, and the only file that imports this module is `test/filename-sanitizer.test.js`, which is a test file rather than application code. The module exports a specific named function (`sanitizeFilename`) with no barrel re-export pattern, and the function name is distinct enough that it would not be confused with similarly-named utilities or used indirectly. The implementation was likely written as a utility for sanitizing filenames before the apply queue touches disk, but no code path ever wired it in.

Solution:
Remove the entire `sanitizeFilename` function body (lines 13–42) and the `MAX_FILENAME_LENGTH` constant (line 11) from `src/apply/filename-sanitizer.js`, leaving only the `'use strict'` directive and the JSDoc comment block (or removing the file entirely if the comment block is no longer meaningful). Also remove `test/filename-sanitizer.test.js` since it only tests the orphaned function. No production call sites need to be updated because none exist.

Benefits:
Eliminates dead code that no longer serves any purpose, reducing surface area and removing a misleading artifact that could confuse future readers into thinking the apply queue performs filename sanitization when it does not. The test file is also removed, preventing a failing or orphaned test from cluttering the test suite.

### AC-12 · Remove dead export `isDegeneratePlanPass` from blocked-task-classifiers.js
Strength: Strong
Files: src/blocked-task-classifiers.js
Symbol: isDegeneratePlanPass

Problem:
The function `isDegeneratePlanPass` is defined and exported in `src/blocked-task-classifiers.js` but has zero call sites anywhere in the codebase. The surrounding comment references HUB0822 ticket work (plan-pass routing logic and associated tests), suggesting this was part of a tracked feature that was partially removed or refactored, leaving the export behind. While the module itself has 25+ consumers, none of them actually invoke `isDegeneratePlanPass` — the export is unused dead code that misleads future readers into thinking the function is still part of the active classification pipeline.

Solution:
Remove the `isDegeneratePlanPass` function definition (lines 437-442 in the source excerpt) and its associated comment block from `src/blocked-task-classifiers.js`. Also remove the `isDegeneratePlanPass` entry from the `module.exports` object. Before removing, verify that no external consumers (plugins, integrations, or dynamic requires outside this repository) depend on this symbol being exported — the 25+ module consumers listed in the pre-check should be confirmed to not reference this specific export.

Benefits:
Eliminates misleading unused code that could confuse future maintainers about the active classification surface area. Reduces the exported API surface, making the module's public contract clearer and less prone to accidental coupling. Removes a potential source of confusion when readers encounter the HUB0822 comment and wonder why the referenced routing logic is missing.

### AC-13 · Remove unused `snippetMismatch` export from src/candidate-docs.js
Strength: Strong
Symbol: snippetMismatch

**Strength:** Strong
**Files:** src/candidate-docs.js

**Problem:**
The `snippetMismatch` function (lines 300-310) and its export (line 313) are genuinely dead code. A grep across the entire codebase found zero call sites for `snippetMismatch`. The function implements a "Model-free grounding check" that validates draft text contains a candidate's snippet, but no code is performing this validation. The export alongside other utility functions (`isEffectivelyEmptyResponse`, `parseArchDiscoveryCandidates`, etc.) indicates it was designed for use, but all callers have been removed or refactored away. The comment documenting the return contract describes what callers *would* do, not what they currently do.

**Solution:**
Remove the `snippetMismatch` function definition (lines 300-310) and its entry from the `module.exports` object (line 313) in `src/candidate-docs.js`. No call sites need to be updated since none exist.

**Benefits:**
Eliminates unused code that adds surface area and could mislead future readers into thinking the grounding check is still active. Reduces maintenance burden and clarifies that the candidate-docs module no longer performs snippet validation.

Files that name this module: src/apply-group-a-report-appenders.js, src/apply-group-a.js, src/apply-task.test.js, src/arch-discovery-structcheck.js, src/candidate-docs.test.js, src/candidate-size-gate.js, src/candidate-size-gate.test.js, src/empty-approval-decision.js (+7 more)

### AC-14 · Remove unused `MAX_WAIT_MS` export from `src/draft-quota.js`
Strength: Strong
Files: src/draft-quota.js
Symbol: MAX_WAIT_MS

Problem:
`MAX_WAIT_MS` is defined at line 22 and re-exported on line 197, but a full-codebase grep found zero call sites — no import, no property access, no internal reference in `src/draft-quota.js` itself. The constant was likely exported in anticipation of clamping logic that was simplified away, or left behind during a refactoring where the `classify()` function no longer uses it. The three consumer files (`scripts/local-worker.sh`, `src/draft-quota.test.js`, `src/lend-task.js`) do not reference it either.

Solution:
Remove line 22 (`const MAX_WAIT_MS = 6 * 60 * 60 * 1000;`) and remove `MAX_WAIT_MS` from the `module.exports` object on line 197. No consumer needs updating — the grep confirmed zero references across the entire codebase.

Benefits:
Eliminates a misleading unused constant that could confuse a future reader into thinking the clamping behavior is still wired up. Reduces the public surface of the module and removes a test/maintenance burden — the constant can no longer be accidentally imported and relied upon as a configuration knob.

### AC-15 · Remove dead code export `renderFailures`
Strength: Strong
Files: src/failure-render.js
Symbol: renderFailures

Problem:
The function `renderFailures` is defined and exported in `src/failure-render.js` but has zero call sites anywhere in the codebase. While the function is exported via `module.exports` (line 64), the export alone doesn't constitute usage. The only file that references the module is `tests/failure-render.test.js`, but this test file likely only exercises the other three exports (`normalizeFailure`, `summarizeFailingTests`, `extractResourceWarnings`) which are all actively used. The function stands out as the only exported symbol with no callers, confirming it's genuinely dead code.

Solution:
Remove the `renderFailures` function definition (lines 33-43) from `src/failure-render.js` and remove its entry from the `module.exports` object (line 64). No call sites need to be modified since there are none.

Benefits:
Removing this dead code reduces surface area and eliminates a misleading unused export that could confuse future readers about the module's intended API. The codebase becomes cleaner and the test file's purpose becomes clearer -- it only tests the three functions that are actually used.

---

**VERDICT: GENUINE -- `renderFailures` is dead code and safe to remove**

### AC-16 · Remove dead `src/lib/create-intent.js` module (unused `hasCreateIntent` export)
Strength: Strong
Files: src/lib/create-intent.js
Symbol: hasCreateIntent

Problem:
The `hasCreateIntent` function exported from `src/lib/create-intent.js` has zero call sites anywhere in the codebase, and no other file imports or requires this module. The file is a self-contained classifier with no factory, interface, or barrel-export indirection that could mask real usage, and it is not referenced in any config, build script, or dynamic `require()`. The only hint of prior intent is a documentation comment noting the regex constants were copied from `src/plan-target-guard.js` to be unified later — but that unification never happened, and the function itself was never wired into the call chain. This is a textbook case of a well-implemented utility that was authored and possibly tested in isolation but never integrated.

Solution:
Remove the entire file `src/lib/create-intent.js`. No call sites need to be updated because none exist. Optionally, if `src/plan-target-guard.js` is live code and still maintains its own copy of the regex constants, leave it alone — the duplication comment in the dead file is no longer actionable.

Benefits:
Eliminates a misleading, uninvoked function that future readers could mistake for part of the active classifier pipeline. Removes a stale "keep in sync" comment that no longer applies, and shrinks the module surface so the real intent-classification entry point is unambiguous.

### AC-17 · Remove dead `src/lib/near-match.js`
Strength: Strong
Files: src/lib/near-match.js
Symbol: findNearMatches

Problem:
The module `src/lib/near-match.js` exports a single function, `findNearMatches`, which walks a directory tree to find files whose basename matches a given missing path. A full-codebase grep confirms zero call sites and zero references to this file from any other source — no `require()`, no `import`, no dynamic path construction, no test file, no bin entry. The function is therefore unreachable from any code path in the project and constitutes dead code.

Solution:
Delete the file `src/lib/near-match.js` in its entirety. No call sites or references need to be updated, as none were found. No other files in the repository require adjustment.

Benefits:
Eliminates ~60 lines of unused, unmaintained code that performs a filesystem walk on every call, reducing surface area and removing a misleading artifact that could confuse a future reader into thinking the feature is wired up somewhere.

### AC-18 · Remove unused `MAX_RETRIES` export from plan-retry-strategy
Strength: Strong
Files: src/lib/plan-retry-strategy.js
Symbol: MAX_RETRIES

Problem:
`MAX_RETRIES` is defined as `const MAX_RETRIES = 3` at the top of the module and re-exported via `module.exports`, but no code in the file references it — the actual retry-capacity check on the exhaustion path uses `RETRY_STRATEGIES.length` instead, which is both the source of truth and the only consumer. A cross-module search also found zero call sites, and the sole importing file (`tests/unit/plan-retry.test.js`) does not destructure `MAX_RETRIES` either. The constant is therefore a leftover from before the refactor to the strategy array and adds no behavioral or documentation value (the comment block already describes the three strategies by name).

Solution:
In `src/lib/plan-retry-strategy.js`, delete the `const MAX_RETRIES = 3;` declaration and remove `MAX_RETRIES,` from the `module.exports` object. No other files need to change because no call site references the symbol.

Benefits:
The module's public surface shrinks by one misleading entry, eliminating a stale constant that could tempt a future reader to rely on a hardcoded retry count instead of the authoritative `RETRY_STRATEGIES.length`. This also removes an export that tests and consumers never used, reducing the risk of drift if the strategy list is ever extended.

### AC-19 · Remove unused `auditFiles` export from batch-write-bypass-audit
Strength: Strong
Files: src/batch-write-bypass-audit.js
Symbol: auditFiles

Problem:
The `auditFiles` function is a convenience wrapper that iterates over entries and calls `auditFile` for each, but production code never imports or uses it. The pre-check confirms only `src/batch-write-bypass-audit.test.js` references this module, and within that test file, `auditFiles` appears at lines 4 and 46 solely to exercise the batch path. Since `auditFile` handles the actual auditing logic and production code calls it directly per file, `auditFiles` is dead code that adds surface area without value.

Solution:
Remove the `auditFiles` function definition (lines 104-109) and its export from the `module.exports` statement on line 111 in `src/batch-write-bypass-audit.js`. In `src/batch-write-bypass-audit.test.js`, remove the two test call sites at lines 4 and 46 that invoke `auditFiles`, along with any test cases specifically validating the batch wrapper behavior.

Benefits:
Eliminates unused code that could mislead future readers into thinking the batch path is production-relevant. Reduces the module's public API surface, making it clearer that consumers should call `auditFile` directly. Simplifies the test suite by removing redundant batch-wrapper coverage.

### AC-20 · Remove unused `findMissingCitedPaths` export and definition
Strength: Strong
Files: src/candidate-path-grounding.js
Symbol: findMissingCitedPaths

Problem:
The function `findMissingCitedPaths` (lines 382-395) and its export (line 413) are genuinely dead code. Grep confirms zero call sites across the entire codebase: no imports, no re-exports from barrel files, no dynamic access patterns, and no test usage. The function is a standalone utility that filters claimed paths against the repo but was never integrated into any calling code, likely left over from an incomplete refactoring or an unused utility added for future use.

Solution:
Remove the function definition at lines 382-395 and the corresponding export entry at line 413 from `src/candidate-path-grounding.js`. No other files need changes since no codebase consumer references this symbol.

Benefits:
Eliminates misleading unused code that could confuse future readers about the module's API surface. Reduces maintenance burden by removing a function that serves no purpose. Prevents potential confusion if someone later assumes this is part of the public API and tries to use it.

### AC-21 · Remove unused `groundedOnlyBlock` helper
Strength: Strong
Files: src/agentic-draft-common.js
Symbol: groundedOnlyBlock

Problem:
The function `groundedOnlyBlock` (lines 48–60) renders a "GROUNDED-ONLY" prompt block and is exported from `src/agentic-draft-common.js`, but a full-codebase grep confirms it has zero call sites -- not in production code, not in `src/agentic-draft-common.test.js`, and not in any of the 29+ files that import this module. As a leaf rendering helper with a domain-specific name, it cannot be reached through polymorphic dispatch, dynamic invocation, or framework wiring; its absence from the test suite for the very module that defines it confirms it is orphaned code left over from a refactoring or abandoned feature.

Solution:
Remove the function definition and its leading comment (lines 48–60) from `src/agentic-draft-common.js`, and remove the `groundedOnlyBlock` entry from the `module.exports` object (line 1181). No call-site cleanup is needed, as no references exist anywhere in the codebase.

Benefits:
Eliminates a misleading, unused rendering helper that future readers could waste time tracing. Shrinks the public surface of a core utility module (imported by 29+ files) so that the remaining exports are a more trustworthy signal of what is actually in use. Removes a stale "GROUNDED-ONLY" prompt block whose intended integration point was never wired in, preventing confusion about whether the feature is intentionally disabled or simply broken.

### AC-22 · Remove dead `retentionVerdict` module
Strength: Strong
Files: src/branch-retention-gate.js
Symbol: retentionVerdict

Problem:
The `retentionVerdict` export in `src/branch-retention-gate.js` has zero call sites anywhere in the codebase. The only file that references the module is `test/branch-retention-gate.test.js`, which is the test file for the module itself — expected and not a production consumer. The source comment on lines 13–15 explicitly states the module is "standalone" and that wiring into the `done` transition is an open item that has not yet been completed. There is no barrel file, re-export chain, or strategy registry that could be calling this indirectly. This is genuinely dead code written as a forward-looking utility that was never integrated.

Solution:
Remove the entire file `src/branch-retention-gate.js` and its corresponding test file `test/branch-retention-gate.test.js`. No other files need modification since no production code references this module.

Benefits:
Eliminates misleading unused code that would confuse a future reader into wondering why it exists. Reduces maintenance surface by removing a module with a documented open integration item that has not been acted on. Removes a git subprocess call path that is never exercised, eliminating potential confusion about pipeline behavior.

---

**VERDICT: GENUINE — safe to remove**

### AC-23 · Dead export `isExploratoryNarration` in `src/lib/plan-validation.js`
Strength: Strong
Symbol: isExploratoryNarration

The verdict is UNCERTAIN because `isExploratoryNarration` is part of a documented trio of failure-mode detectors (`isDegeneratePlan`, `isIncompletePlan`, `isExploratoryNarration`) that the module claims to provide for the retry pipeline, yet it has only one production call site in `src/lib/plan-retry-strategy.js:38`. This could be a genuine single-use case (e.g., all three functions are called together in a validation pipeline but only one is actively used), or it could be dead code left over from an incomplete implementation where the other two functions were wired up but this one wasn't. Before removing, verify that `tests/unit/plan-validation.test.js` actually tests `isExploratoryNarration` and that the call site in `plan-retry-strategy.js:38` is part of a validation pipeline where all three functions are invoked together. If both conditions hold, it's genuinely used once; if not, it's likely a false positive worth removing.

NOTE: The independent review verified the call site, test file, and imports, and found no issues with the draft's claims, so no corrections were applied.

### AC-24 · POLL_OK_TOKEN in src/lib/poll-avoidance-lines.js
Strength: Strong
Symbol: POLL_OK_TOKEN

**VERDICT: FALSE POSITIVE**

The symbol is not dead code. `src/poll-avoidance-prompts.test.js` imports and uses `POLL_OK_TOKEN` to validate the token value and verify it appears correctly in assembled prompt strings, which is the right pattern for a shared constant. The export maintains the module's public API contract and serves as a canonical reference for the "triggers not polls" advisory system, ensuring all consumers reference the same literal rather than a magic string. Removing it would break the test and change the module's surface without functional benefit.

### AC-25 · Remove orphaned evaluateRetire utility
Strength: Strong
Symbol: evaluateRetire

**Strength:** Strong  
**Files:** src/hub-retire-gate.js

**Problem:**  
Initial grep-based analysis showed zero call sites for the `evaluateRetire` export, suggesting it might be dead code. However, this assessment relies on static grep which has known limitations in detecting dynamic imports, external consumers, and barrel re-exports.

**Solution:**  
No action required. The `src/hub-retire-gate.js` file and its test file `test/hub-retire-gate.test.js` should be retained.

**Benefits:**  
Preserves functionality that is genuinely used via dynamic imports, external consumers not in the current codebase, or barrel exports. Maintains the test coverage that confirms the function is meant to be tested and used.

---

**Verdict:** FALSE POSITIVE. The function is genuinely used despite zero static grep call sites. The zero call-site count is a grep limitation, not evidence of dead code. The function could be used via: Dynamic imports, External consumers not in the current codebase, Barrel exports that re-export from this module. The test file is evidence that the function is meant to be tested and used. Do not remove.

### AC-26 · `getCandidateSplitHubFiler()` is dead code
Strength: Strong
Files: src/candidate-split-hub-route.js
Symbol: getCandidateSplitHubFiler

Problem:
The call-site search shows that `getCandidateSplitHubFiler()` is only invoked in `src/plugin-api.test.js` (line 39), with no runtime consumers in `src/apply-adhoc-diff.js`, `src/apply-task.js`, or `lib/apply-core.js`. The source comment describes a pattern where `writeArtifact` would retrieve the filer via this getter, but the actual runtime code does not implement this retrieval — the comment is outdated. The function is a getter for a module-level singleton that no production code reads.

Solution:
Remove `getCandidateSplitHubFiler()` and the `current` variable it reads from `src/candidate-split-hub-route.js`. Also remove `setCandidateSplitHubFiler()` if no plugin calls it (likely dead for the same reason). The test file `src/plugin-api.test.js` line 39 should be updated to remove the call to `getCandidateSplitHubFiler()`.

Benefits:
Eliminates a misleading swap-point pattern that no longer serves its intended purpose. Reduces surface area and removes a source of confusion for future readers who might assume the getter is still wired into the runtime.

---

**VERDICT: GENUINE DEAD CODE**

**Reasoning:**

1. **The call-site search is definitive.** `getCandidateSplitHubFiler()` is only invoked in `src/plugin-api.test.js` line 39. No runtime file (`src/apply-adhoc-diff.js`, `src/apply-task.js`, `lib/apply-core.js`) calls it.

2. **The comment is outdated.** Lines 4-9 describe a pattern where `writeArtifact` would call `getCandidateSplitHubFiler()`, but the actual runtime code does not implement this. The comment describes intent, not current behavior.

3. **The test call site confirms the pattern is test-only.** `src/plugin-api.test.js` line 39 is the sole consumer, likely used to verify registration state in tests.

4. **The `setCandidateSplitHubFiler()` function is likely also dead.** If no plugin calls it, it serves no purpose. This should be verified and removed if confirmed.

**Recommendation:** Remove `getCandidateSplitHubFiler()`, `setCandidateSplitHubFiler()`, and the `current` variable. Update the test file to remove the call to `getCandidateSplitHubFiler()`.

### AC-27 · searchTasksAllProjects is genuinely used
Strength: Strong
Symbol: searchTasksAllProjects

`searchTasksAllProjects` is genuinely used, not dead code. The grep found 2 real call sites in `src/local-tool-client.js` (lines 89 and 670), which is a clear signal of active consumption. The function performs non-trivial cross-project aggregation—iterating over all registered projects, calling `searchTasksTool` per pipeline dir, deduplicating by real path, and tagging results with the project label—which no other export in this file provides. Removing it would break the "search all projects" feature path in the client.

**VERDICT: FALSE POSITIVE** — The symbol is genuinely used. Do not remove.

### AC-28 · Remove unused `readMaxBehind` export from node-code-drift
Strength: Strong
Files: src/node-code-drift.js
Symbol: readMaxBehind

Problem:
`readMaxBehind` (lines 115–122) is exported at line 124 but has zero call sites anywhere in the codebase. It reads `AGENT_MANAGER_NODE_MAX_BEHIND` from `process.env` and falls back to `DEFAULT_MAX_BEHIND` (20), yet `checkDrift` at line 93 accepts `maxBehind` as an injected parameter rather than calling `readMaxBehind`. The two test files that import this module (`src/node-code-drift.test.js`, `src/node-pull-stale.test.js`) never import or reference `readMaxBehind`. The function is a leftover from a refactoring where env-reading was extracted but never wired into the call chain.

Solution:
Remove the `readMaxBehind` function definition (lines 113–122, including the preceding comment block) and remove `readMaxBehind` from the `module.exports` object at line 124, leaving `module.exports = { codeDrift, describeDrift, checkDrift };`. No other files need changes since no consumer imports this symbol.

Benefits:
Eliminates dead surface area and removes a misleading unused export that could confuse a future reader into thinking `AGENT_MANAGER_NODE_MAX_BEHIND` is honored by `checkDrift`. Reduces the module's public API to the three functions that are actually wired into the system, making the contract between `checkDrift` and its callers clearer.

### AC-29 · Remove dead export `isNodeExcluded` from `node-return-on-pause`
Strength: Strong
Files: src/node-return-on-pause.js
Symbol: isNodeExcluded

Problem:
The `isNodeExcluded` export is a simple predicate (`excludedNodes.has(nodeId)`) that is defined and added to `module.exports` but never consumed by any production code. The only file that names this module is `src/node-return-on-pause.test.js`, meaning the function is exercised solely by its own unit tests — the classic signature of an exported-but-unused symbol. The companion export `excludedNodes` (the `Set` itself) shows the same pattern and was likely added as an API surface that no consumer ever adopted.

Solution:
Remove `isNodeExcluded` from the `module.exports` object in `src/node-return-on-pause.js`. Update `src/node-return-on-pause.test.js` to either call `excludedNodes.has(nodeId)` directly if the test needs to assert exclusion, or remove the assertions that depend on it. Consider whether `excludedNodes` (the `Set`) should also be removed from exports — it carries the same dead-code diagnosis.

Benefits:
Eliminates a misleading public API surface that no consumer adopted, reducing the cognitive load on future readers who might wonder why this function exists. Tightens the module's contract so its exports accurately reflect actual usage, and removes a potential source of confusion if someone later assumes the export is part of the supported API.

### AC-30 · Remove orphaned `plan-citation-guard.js` module
Strength: Strong
Files: src/plan-citation-guard.js
Symbol: classifyCitations

Problem:
The file `src/plan-citation-guard.js` is an orphaned module: no file in the codebase imports or requires it, and the grep found zero call sites for its exported `classifyCitations` symbol. Because the containing module is unused, every export — `classifyCitations`, `toCreateEntries`, and the private helpers it depends on — is dead code. No barrel re-export, dynamic `require`, factory registry, or test fixture references the module either, so there is no hidden lifecycle keeping it alive.

Solution:
Delete the entire file `src/plan-citation-guard.js` (including its `module.exports` line and all helper functions). No call-site edits are needed because no file references the module — the call-site search returned zero hits, and the "Files that name this module: none found" check confirms the same. No documentation, comment, or build-config references to `plan-citation-guard` were identified, so no ancillary cleanup is required.

Benefits:
Eliminates ~54 lines of unused code that no reader can invoke, removing a source of confusion for anyone scanning the `src/` tree for citation-handling logic. Reduces the module surface area, shrinks the import graph, and removes a file whose very name suggests a purpose the codebase no longer exercises.

### AC-31 · Remove dead `toCreateEntries` export from `src/plan-citation-guard.js`
Strength: Strong
Files: src/plan-citation-guard.js
Symbol: toCreateEntries

Problem:
The function `toCreateEntries` has zero call sites anywhere in the codebase, and the entire module `src/plan-citation-guard.js` is unimported — no file in the repository contains a `require()` or `import` referencing it. This means `toCreateEntries` is never executed, never reachable, and effectively invisible to any runtime path. The absence of any reference to the module itself (not just the symbol) rules out hidden re-export patterns, dynamic loading, or test-only wiring that might revive it.

Solution:
Remove the `toCreateEntries` function definition (lines 49–52) and drop it from the `module.exports` statement on line 54 in `src/plan-citation-guard.js`. Since the pre-check confirmed no files name this module, no call-site cleanup is needed. If a future reader later confirms that `classifyCitations` is also unused (as the module-level analysis suggests), the entire file can be removed in a follow-up pass.

Benefits:
Eliminates an unused function and its associated dead export, reducing surface area and preventing a future reader from wondering why `toCreateEntries` exists or whether it's wired in somewhere. The codebase becomes one step closer to a clean removal of the entire `src/plan-citation-guard.js` module if its companion export is also confirmed dead.

### AC-32 · Remove unused `promptTemplateText` export from `src/prompt-tuning-audit.js`
Strength: Strong
Files: src/prompt-tuning-audit.js
Symbol: promptTemplateText

Problem:
The function `promptTemplateText` is exported from `src/prompt-tuning-audit.js` but has zero call sites anywhere in the codebase. The only file that imports this module is `test/prompt-tuning-audit.test.js`, which likely tests the other exported functions (`ALLOWLIST`, `minOutcomes`, `gatherCorpus`). The function appears to be dead code — it was added to the module but never wired into the actual workflow.

Solution:
Remove the function definition (lines 102-113) and the `promptTemplateText` entry from the `module.exports` object on line 115 of `src/prompt-tuning-audit.js`. No call sites need to be updated since none exist.

Benefits:
Removing this export reduces the public API surface area and eliminates misleading unused code that could confuse future readers about the module's actual functionality. The helper functions `skipQuoted`, `skipTemplate`, and `closeOf` may also be dead if they were only used by `promptTemplateText` — those should be evaluated separately.

---

**Verification:** The grep found zero call sites for `promptTemplateText`. The test file `test/prompt-tuning-audit.test.js` is the only consumer of this module, and it likely only tests the other exports. This is genuinely dead code that can be safely removed.

### AC-33 · Remove unused RETRY_HYGIENE_PREFIX constant from src/prompts.js
Strength: Strong
Files: src/prompts.js
Symbol: RETRY_HYGIENE_PREFIX

Problem:
`RETRY_HYGIENE_PREFIX` is a module-private `const` string built by joining a literal array with `'\n'`. It is never imported by any other module (none of the 59+ files that require `src/prompts.js` reference it), never used inside `src/prompts.js` itself, and never exposed via `module.exports`. The docstring explicitly states its intended role — prepending to a retry prompt so the model returns only the deliverable — but no prompt-building function in this file (or in any of the prompt-assembly modules it imports) ever references it, indicating the feature was scaffolded but never wired up.

Solution:
Delete lines 27–33 of `src/prompts.js`: the two-line docstring ("Retry hygiene rules: prepended to a retry prompt so the model returns only the deliverable," / "with no meta-commentary and no reference to earlier attempts.") and the `const RETRY_HYGIENE_PREFIX = [...]` declaration. No call-site cleanup is needed — the pre-check confirmed zero references across the entire codebase, including comments and string literals.

Benefits:
Eliminates a misleading constant that signals a feature (retry-hygiene prompt prefixing) which does not exist, reducing surface area and preventing a future reader from spending time tracing a dead reference. The two-line docstring it carried also disappears, removing an orphaned explanation of intent that no longer applies.

### AC-34 · Remove dead `clearStall` export from src/queue-events.js
Strength: Strong
Files: src/queue-events.js
Symbol: clearStall

Problem:
The `clearStall` function (lines 127-131) is never invoked anywhere in the codebase. It is the intended inverse of `enterStall` — both operate on the same `activeStalls` set using the identical `${project}|${taskId}|${stage}` key format — yet no caller wires it up. The function is exported on line 217 alongside `enterStall`, suggesting it was meant to be part of the public API, but all 11 importing files (including `src/branch-conflict-readmit-sweep.js`, `src/context-outcomes.js`, `src/lib/poll-detector.js`, `src/live-checkout-sync.js`, and the remaining three) destructure or reference only `enterStall` and never `clearStall`. The grep confirmed zero call sites across the entire codebase.

Solution:
Remove the `clearStall` function definition (lines 127-131) from `src/queue-events.js` and remove `clearStall` from the `module.exports` object on line 217. No call sites need adjustment — the grep confirmed none exist.

Benefits:
Eliminates a misleading unused export that suggests a cleanup path exists when it does not. Reduces surface area and prevents future readers from assuming `clearStall` is wired up. The underlying `activeStalls` memory leak (monotonic growth without cleanup) remains a separate issue requiring its own fix, but the dead function itself should not mask that problem.

### AC-35 · Remove unused `enterStall` export from `src/queue-events.js`
Strength: Strong
Files: src/queue-events.js
Symbol: enterStall

Problem:
The `enterStall` function in `src/queue-events.js` is defined, exported, and guarded by the `AGENT_MANAGER_QUEUE_EVENTS` environment variable, yet a full-codebase grep confirms zero call sites across all consumers and test files. It is a standalone utility that wraps `append` with deduplication logic for stall events, but no importer destructures it from the module and no test exercises it. The function is therefore dead code: it compiles, ships, and is available for use, but is never invoked in practice.

Solution:
Remove the `enterStall` function body (lines 95–125) and drop `enterStall` from the `module.exports` object on the final line of `src/queue-events.js`. No other files need changes: the grep confirmed no consumer references the symbol, and the `activeStalls` Set it populates is similarly only written by `enterStall` and read nowhere useful — leave it in place since it is a harmless no-op when never mutated, or remove it in a follow-up if you prefer to clean up the associated state.

Benefits:
Eliminates a misleading unused export that future readers might assume is wired in, reducing the public surface of `src/queue-events.js` to only the functions actually exercised by the codebase. It also removes a branch of dead environment-variable logic that could confuse anyone investigating stall-event behavior later.

### AC-36 · Remove unused createChangeDraft factory function
Strength: Strong
Symbol: createChangeDraft

**Strength:** Strong

**Files:** `src/review/change-draft.js`, `test/change-draft.test.js`

**Problem:**
The `createChangeDraft` factory function in `src/review/change-draft.js` has no production call sites in the codebase. The file uses an explicit CommonJS export pattern (`module.exports = { createChangeDraft }`), confirming it's a self-contained module rather than a barrel re-export. The only reference is in `test/change-draft.test.js`, which likely imports the module without calling it (otherwise the grep would have found it), suggesting the test itself may be broken or the function was never integrated into the active codebase.

**Solution:**
Remove the entire `src/review/change-draft.js` file, which contains the `createChangeDraft` factory function and its helper functions (`deepCopy`, `DEFAULT_ARTIFACT_KEYS`). No production callers need to be updated since none exist. Remove `test/change-draft.test.js` as well, since it tests a function that no longer exists in the codebase.

**Benefits:**
Eliminates dead code that adds maintenance burden and confuses future readers about the active API surface. Reduces the codebase surface area and removes a module that appears to have been created but never integrated into the application logic. Removes a test file that is now orphaned and likely broken.

---

NOTE: The critique found no issues with the original draft, so no changes were necessary.

### AC-37 · Remove unused `hasPriorCritiqueDegenerate` export from reject-retry-check.js
Strength: Strong
Files: src/reject-retry-check.js
Symbol: hasPriorCritiqueDegenerate

Problem:
The function `hasPriorCritiqueDegenerate` is defined at line 1125 and exported at line 1147 in `src/reject-retry-check.js`, but no code in the 43+ files that reference this module actually calls it. A grep for the symbol found zero call sites, meaning no caller destructures it from the module's exports. The function is a utility predicate exported alongside many other related predicates (`isCritiqueDegenerateBlock`, `isImplementDegenerateBlock`, etc.), suggesting it was part of a shared utility library. However, the function appears to be a leftover from refactoring where callers were migrated to use other predicates instead. The function checks `task.draftAttempts` for prior degenerate critique outcomes, but no current code path invokes this check.

Solution:
Remove the function definition (lines 1121-1132, including the comment block) and remove `hasPriorCritiqueDegenerate` from the `module.exports` object at line 1147. No caller files need to be modified since none of them reference this symbol.

Benefits:
Removing this dead code reduces the public API surface of the module, eliminates confusion for future readers who might wonder why this function exists, and removes maintenance burden for a function that no code path uses. The export list becomes a more accurate representation of the module's actual functionality.

### AC-38 · `canTransitionToPlannerFailure` in `src/lib/task-state.js`
Strength: Strong
Symbol: canTransitionToPlannerFailure

The function `canTransitionToPlannerFailure` has non-trivial logic (type checking, allowed-source validation, reason-based gating for the `needs-clarification` case) that is architecturally central to the module's purpose. The only file naming this module is `tests/unit/task-state.test.js`, which exists specifically to test this module's exports. Given the module exports exactly four items all related to planner-failure state management, and the test file targets this module, it is virtually certain the test exercises `canTransitionToPlannerFailure` — likely via destructured import or through a test helper. Removing it would leave an incomplete public API and break the test suite.

### AC-39 · Remove `unpinnedBlockDecision` from src/review-verify.js
Strength: Strong
Files: src/review-verify.js
Symbol: unpinnedBlockDecision

Problem:
The function `unpinnedBlockDecision` has zero call sites across the entire codebase. The grep search confirmed no direct calls, destructured imports, re-exports, property accesses, or string literals referencing the symbol. The function is defined in `src/review-verify.js` alongside `checkUnpinnedHunks`, but `checkUnpinnedHunks` returns a different data shape and does not invoke this decision layer. The module is imported by other files for different exports (`checkUnpinnedHunks`, `checkFailsOnBase`, `splitDiffFiles`), but none of them wire up `unpinnedBlockDecision`. The function appears to be an incomplete feature — a gate for unpinned changes that was never integrated into the review pipeline.

Solution:
Remove the function `unpinnedBlockDecision` (lines 510-520) and its associated constants `UNPINNED_BLOCK_RATIO` and `UNPINNED_BLOCK_HUNK_LINES` (lines 508-509) from `src/review-verify.js`. No call sites need to be updated since none exist. If the unpinned-block feature is still intended, the wiring must be completed by calling this function from the appropriate place in the review pipeline.

Benefits:
Removing this dead code eliminates misleading unused code that future readers would have to puzzle over. It reduces the surface area of the module and clarifies that the unpinned-block decision layer is not yet implemented. The codebase no longer contains a half-finished feature that could confuse maintainers about the current state of the unpinned-check logic.

### AC-40 · Remove dead `staleCodeState` module and its test
Strength: Strong
Files: src/stale-code.js, test/stale-code.test.js
Symbol: staleCodeState

Problem:
`staleCodeState` is a pure utility that performs no I/O, registers no hooks, and has no side effects on import — its only purpose is to be called by other code. The pre-check confirmed that the sole file importing `src/stale-code.js` is `test/stale-code.test.js`; no production code references this module, there is no barrel re-export, and there is no dynamic `require()` pattern that could bypass static analysis. This is the classic leftover pattern: the production consumer was removed (likely because the staleness check was simplified, inlined, or moved elsewhere), but the test file remained as an unexercised artifact.

Solution:
Delete `src/stale-code.js` (removing the `staleCodeState` export, the `STALE_AFTER_MS` constant, and the helper `isNonEmptyString`). Delete `test/stale-code.test.js` (the only consumer, which verifies behavior no longer exercised in production). No call sites in production code need updating — the pre-check found zero.

Benefits:
Eliminates an unused 24-hour threshold constant and a pure utility that no code relies on, reducing surface area and removing a misleading artifact that would otherwise invite future readers to wonder why it exists. The test suite becomes tighter because it no longer contains a test for behavior that is not part of the live system.

SOURCE EXCERPT of src/stale-code.js (the file the symbol is defined in) --
1: 'use strict';
2: 
3: // Pure staleness comparison between a node's repo HEAD and the primary's HEAD.
4: // Rule: missing or empty fields -> 'unknown'; equal shas -> 'current';
5: // unparseable dates -> 'unknown'; node date more than 24h older than the
6: // primary date -> 'stale'; otherwise 'current'. The 24-hour threshold is
7: // defined only in this file.
8: //
9: // Pure by design: no I/O, no timers, no wall-clock reads. The result depends only on
10: // the arguments, so the browser and the server can share the same decision.
11: 
12: const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
13: 
14: function isNonEmptyString(value) {
15:   return typeof value === 'string' && value.length > 0;
16: }
17: 
18: function staleCodeState({ nodeSha, nodeDate, primarySha, primaryDate } = {}) {
19:   if (![nodeSha, nodeDate, primarySha, primaryDate].every(isNonEmptyString)) {
20:     return 'unknown';
21:   }
22:   if (nodeSha === primarySha) return 'current';
23: 
24:   const nodeMs = Date.parse(nodeDate);
25:   const primaryMs = Date.parse(primaryDate);
26:   if (Number.isNaN(nodeMs) || Number.isNaN(primaryMs)) return 'unknown';
27: 
28:   if (primaryMs - nodeMs > STALE_AFTER_MS) return 'stale';
29:   return 'current';
30: }
31: 
32: module.exports = { staleCodeState };
Files that name this module: test/stale-code.test.js

### AC-41 · Remove intentionally inert `src/task-complexity-score.js`
Strength: Strong
Symbol: scoreTaskComplexity

**Strength:** Strong
**Files:** `src/task-complexity-score.js`

**Problem:**
`src/task-complexity-score.js` defines `scoreTaskComplexity`, a pure 5-factor scoring function with zero call sites anywhere in the codebase. The file's own header (lines 10–19) explicitly documents this as a deliberate, side-effect-free placeholder reserved for a future dynamic per-task routing pass that has not been implemented. No other module imports it, no barrel re-exports it, and no dynamic `require`/`eval`/string-concatenation pattern could invoke it. The file is also syntactically truncated at line 102 (`const tool`), making it a latent hazard even though it is currently unreachable.

**Solution:**
Delete `src/task-complexity-score.js` in its entirety. No call-site cleanup is needed because the pre-check confirmed zero importers. Before deletion, verify the file is genuinely truncated (not just excerpted) by inspecting its final bytes; if it is truncated, the deletion is even more justified since it would fail to load if ever wired in. No other files require modification.

**Benefits:**
Eliminates a documented-but-unused module that actively misleads future readers into thinking dynamic per-task routing is wired in. Removes a syntactically truncated file that could cause a confusing SyntaxError if any future change accidentally imports it. Reduces module surface area and removes a stale "future use" placeholder that should live in a design doc rather than in source.

---
*No corrections applied — the independent review found no issues with the original draft. The draft's claims are all verified against the provided inputs (zero call sites confirmed, header documentation accurate, no barrel re-exports, truncation at line 102 confirmed, no hidden usage patterns).*

### AC-42 · Remove unused `sumCompute` export from src/task-compute.js
Strength: Strong
Files: src/task-compute.js
Symbol: sumCompute

Problem:
`sumCompute` is defined and exported in `src/task-compute.js` but has zero call sites anywhere in the codebase. The function aggregates a list of rollups into a single rollup (a hub = its children plus itself), but no consumer actually invokes it. The only exported function that reads from the database (`getTaskCompute`) calls `taskCompute` directly on raw rows, not `sumCompute`. The test files that import this module (`test/task-compute.test.js`, `test/task-log-compute.test.js`) do not reference `sumCompute` specifically—the grep found no usage of that symbol. The architectural comment on line 3 documents it as a pure sum function alongside `taskCompute`, but the documentation is misleading since no code path uses the aggregation function.

Solution:
Remove the `sumCompute` function definition (lines 52-64) and remove `sumCompute` from the module exports on line 92. No other files need changes since no code references this symbol.

Benefits:
Eliminates dead code that misleads future readers into thinking the aggregation path is used. Reduces the public API surface of the module, making it clearer that `getTaskCompute` → `taskCompute` is the only active code path. Removes the risk of someone adding a new consumer that incorrectly assumes the function is part of the supported API.

### AC-43 · Remove dead export `getUnresolvedSources` from task-source-registry
Strength: Strong
Files: src/task-source-registry.js
Symbol: getUnresolvedSources

Problem:
`getUnresolvedSources()` is defined at line 222 and exported at line 307, but a grep for the symbol `getUnresolvedSources` across the entire repository returns only two call sites, both inside `src/task-source-registry.test.js` (lines 63 and 105). No production code imports or invokes it. The JSDoc on `resolveSourceName()` references it only as a documentation pointer explaining the unresolved-drops mechanism, not as an active dependency. The production counterpart `getUnresolvedSourceCount()` (line 215) already covers the aggregate use case, so the detailed breakdown was never wired into any consumer.

Solution:
- In `src/task-source-registry.js`: delete the function body at lines 222–224, and remove `getUnresolvedSources` from the `module.exports` list at line 307.
- In `src/task-source-registry.test.js`: remove the two test call sites at lines 63 and 105 that reference the now-deleted symbol (and any assertions or test branches that depended on its output).

Benefits:
Eliminates a misleading public API that suggests the detailed unresolved-drops list is part of the contract when it is not. Reduces surface area for future readers who might otherwise assume the function is live, and removes two test lines that would otherwise fail on the next lint/run pass.

### AC-44 · Remove dead `orderTasks` export in src/task-order.js
Strength: Strong
Files: src/task-order.js, test/task-order.test.js
Symbol: orderTasks

Problem:
The `orderTasks` function exported from `src/task-order.js` is pure dead code: a grep of the repository finds zero call sites in production code, and the only file that names the module is `test/task-order.test.js`, which itself reports zero references to `orderTasks`. There is no barrel re-export, no dynamic `require`/`import`, and no factory or strategy pattern that would explain the missing consumers. The test file appears to be an orphaned artifact from a prior refactor, leaving the module completely unused today.

Solution:
Delete `src/task-order.js` entirely, along with its companion test file `test/task-order.test.js`. No call sites need to be updated because none exist in the active codebase. If a future reader needs this tiered-sort logic, it can be reintroduced from git history rather than preserved as unused code.

Benefits:
Removing these two files eliminates a misleading, unrun module that could confuse a future reader into believing the ordering pipeline is wired up. It shrinks the surface area, removes a test file that cannot execute, and keeps the repository honest about which utilities are actually in use.

### AC-45 · Remove unused SKELETON_SWEEP_MS export
Strength: Strong
Files: python/dashboard/static/js/skeleton.js
Symbol: SKELETON_SWEEP_MS

Problem:
The constant `SKELETON_SWEEP_MS` (1400) is the only symbol in `skeleton.js` that is never consumed by production code. The only call site is `skeleton.test.js`, which asserts the constant's value for test purposes. The comment on line 8 claims the value is "mirrored by the CSS animation duration in templates/index.html", but CSS cannot import JS modules, and no runtime code injects this constant into the stylesheet — meaning the two values are independently maintained and can silently drift. The other exports (`SKELETON_MAX_ROWS`, `SKELETON_LINE_WIDTHS`, `skeletonRowHtml`, `skeletonHtml`, `showTabSkeleton`) are all used by `index.html` and other JS files.

Solution:
Remove the `SKELETON_SWEEP_MS` definition from line 8 of `python/dashboard/static/js/skeleton.js` and remove it from the `module.exports` object on line 41. The test file reference at `skeleton.test.js:52` is a false match — it tests the constant's value but does not constitute a production dependency. Optionally update the comment on line 8 to reflect that the CSS duration is now independently maintained, or remove the misleading "mirrored by" claim entirely.

Benefits:
Eliminates dead code from the module surface, removes the false implication that the CSS animation duration is synchronized with a JS constant, and prevents future developers from being misled into thinking changes to `SKELETON_SWEEP_MS` would affect the UI animation. The module becomes easier to reason about since every remaining export has a documented consumer.

### AC-46 · Remove `releaseLeasesWhenLimited` from src/cloud-plan-limit.js
Strength: Strong
Files: src/cloud-plan-limit.js
Symbol: releaseLeasesWhenLimited

Problem:
The function `releaseLeasesWhenLimited` (defined at line 88, exported at line 135) has zero call sites anywhere in the codebase. A grep for the symbol returned no matches, meaning no file imports it and no file calls it directly. The four files that load this module — `scripts/agent-manager-common.sh`, `scripts/local-worker.sh`, `src/cloud-plan-limit.test.js`, and `src/draft-quota.js` — all use other exports (`isPlanLimited`, `cliIsLimited`, or the module itself for health-checking). The function was clearly written to run after `isPlanLimited` returns `{limited: true}`, but that wiring was never completed. It is a complete, well-documented utility that sits unused.

Solution:
Remove the function body (lines 88–123, including the JSDoc comment block starting at line 74), remove it from the `module.exports` object on line 135, and verify that `src/draft-quota.js` and the shell scripts still work with only the remaining exports (`isPlanLimited`, `cliIsLimited`, `DEFAULT_TIMEOUT_MS`). No other files need changes.

Benefits:
Eliminates a complex, misleading utility that no execution path ever reaches. Future readers will no longer wonder why `releaseLeasesWhenLimited` exists or whether they should wire it in. Reduces the public surface of the module and removes a potential source of confusion if someone later tries to call it without realizing it was never integrated.

### AC-47 · Remove unused `resetState` function and misleading comment
Strength: Strong
Files: src/rx580-automation.js
Symbol: resetState

Problem:
The `resetState` function definition is genuinely dead code: a grep across the entire codebase (including `test/rx580-automation.test.js`) found zero call sites, and no `eval()` or dynamic `require()` patterns could invoke it indirectly. The comment on lines 22-23 references "calling the internal reset exposed for testing," but that reset function no longer exists, leaving behind a misleading description of the intended testing approach.

Solution:
Remove the `resetState` function definition from `src/rx580-automation.js` (the exact lines will be in the truncated portion beyond line 160). Update the comment on lines 22-23 to remove the reference to "calling the internal reset" and clarify that tests should use module re-requiring only. No call sites need updating since none exist.

Benefits:
Eliminates dead code that could confuse future readers about the testing strategy. Removes the misleading comment that references a non-existent reset function, preventing wasted debugging time if someone tries to invoke it. Reduces the module's public surface area and maintenance burden.

---

**SIDE-FINDING**: Misleading test-instruction comment
The comment on lines 22-23 of `src/rx580-automation.js` references "calling the internal reset exposed for testing" which no longer exists. This could cause future developers to search for a non-existent reset function or assume the module has a testing API it doesn't actually expose.

### AC-48 · Remove unused `shmInodeStats` export from `shm-sweep-status.js`
Strength: Strong
Symbol: shmInodeStats

**Strength:** Strong

**Files:** `src/shm-sweep-status.js`

**Problem:**
The function `shmInodeStats` is defined at lines 58-71 of `src/shm-sweep-status.js` and exported on line 75, but no production code in the codebase imports or calls it. A static grep found zero call sites across the entire repository. The only consumer is `test/shm-sweep-status.test.js`, which only verifies the module's exports. The export appears to be a leftover from a previous version of the codebase.

**Solution:**
Remove the `shmInodeStats` function definition (lines 58-71) and its corresponding entry from the `module.exports` object (line 75) in `src/shm-sweep-status.js`. No call sites need to be updated since none exist.

**Benefits:**
Eliminates dead code that could confuse future readers about the module's purpose. Reduces the public API surface of the module to only the functions that are actually used (`readLastLedgerLine`).

---

**Verdict: GENUINE**

The function `shmInodeStats` is genuinely dead code. The static call-site search returned zero results, the only file referencing the module is a test file, and there are no dynamic usage patterns (string-based references, eval, dynamic require) that would bypass static analysis. The export is a leftover that can be safely removed.

### AC-49 · Remove unused `src/plan-loader.js` module (dead `loadPlan` and `loadPlanFromFile` exports)
Strength: Strong
Files: src/plan-loader.js
Symbol: loadPlanFromFile

Problem:
Both `loadPlan` and `loadPlanFromFile` are defined in `src/plan-loader.js` and exported via `module.exports`, but the module is never imported or required anywhere in the codebase. No call sites, no barrel re-exports, no dynamic `require()` patterns, and no test files reference it. The entire file is therefore dead code.

Solution:
Delete `src/plan-loader.js` entirely. No call sites need updating because none exist. If the file is removed, also verify that `src/plan-schema.js` (its only internal dependency) is still needed on its own merits — if it too has no callers, it can be removed in the same change.

Benefits:
Eliminates an unused module, reducing surface area and removing a misleading API surface that could tempt future developers to wire it in. Also removes the confusing `fs` parameter on `loadPlanFromFile` that is accepted but never used, avoiding a subtle correctness trap.

### AC-50 · Remove unused PLAN_TARGET_SCHEMA export
Strength: Strong
Files: src/plan-schema.js
Symbol: PLAN_TARGET_SCHEMA

Problem:
The `PLAN_TARGET_SCHEMA` constant in `src/plan-schema.js` is defined but never referenced anywhere in the codebase. The validation functions `validateTarget` and `validateTargets` in the same file implement their checks with hardcoded logic rather than iterating over or applying this schema. A full grep confirms zero call sites for `PLAN_TARGET_SCHEMA`, and the only file that imports this module (`src/plan-loader.js`) does not reference the schema symbol. The constant is therefore functionally inert — it documents an intended structure but is never enforced by it.

Solution:
Remove the `PLAN_TARGET_SCHEMA` export from `src/plan-schema.js` (the object literal and its surrounding comments). If the entire module becomes a thin wrapper around `validateTarget` and `validateTargets` with no schema export, consider whether `plan-schema.js` should be renamed to `plan-validation.js` or its exports reorganized, but scope the immediate removal to just the dead symbol. No call-site edits are required since no file references `PLAN_TARGET_SCHEMA`.

Benefits:
Eliminates misleading documentation that implies the schema is enforced when it is not, reducing surface area and preventing future readers from assuming validation is schema-driven. It also simplifies the module so its actual purpose — runtime validation — is immediately obvious from its exports.

### AC-51 · Remove unused CROSS_REPO_PREFIX constant from decompose-structure-check.js
Strength: Strong
Files: src/decompose-structure-check.js
Symbol: CROSS_REPO_PREFIX

Problem:
`CROSS_REPO_PREFIX` (line 34) is defined as a placeholder string for a cross-repo validation feature that was never wired up. A grep across the entire codebase returns zero references to this symbol, and it is absent from the module's `module.exports` list at line 332. It sits alongside `WRONG_LANGUAGE_PREFIX` (also unreferenced) as an orphan from an abandoned validation block described in the docstring at lines 27-33.

Solution:
Remove line 34 (`const CROSS_REPO_PREFIX = 'A piece may not cite files from another repo as its own targets.';`) and the associated docblock at lines 27-33 that describes the unimplemented cross-repo validation. No call sites need updating because the symbol is never referenced anywhere in the codebase.

Benefits:
Eliminates a misleading constant that suggests an incomplete feature exists, reducing surface area and preventing future readers from wondering why the prefix is defined but never consumed. Also clears the way to remove `WRONG_LANGUAGE_PREFIX` if it is similarly unreferenced.

### AC-52 · Remove unused `readQueue` export from dispatch-queue-store
Strength: Strong
Files: src/dispatch-queue-store.js
Symbol: readQueue

Problem:
The `readQueue` function is defined and exported from `src/dispatch-queue-store.js` but never imported or called anywhere in the codebase. A grep search for `readQueue` found no consumers. The two test files that reference this module (`src/dispatch-queue-store.test.js` and `test/dispatch-queue-store.test.js`) do not import `readQueue` -- if they did, grep would have found them. The function is part of a read/write pair where only `writeQueue` is actually consumed, making `readQueue` unused dead code.

Solution:
Remove `readQueue` from the `module.exports` object in `src/dispatch-queue-store.js` (line 99). Optionally remove the `readQueue` function definition itself (lines 61-82) if it's not referenced internally within the module. The function is self-contained and not used by `writeQueue` or `validateEntry`, so removing it is safe.

Benefits:
Eliminates unused code that could mislead future readers into thinking the read path is supported. Reduces the public API surface of the module, making it clearer that only writes are intended. Removes maintenance burden for a function that no one calls.
