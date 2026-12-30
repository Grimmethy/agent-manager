# agent-manager: src/sdk/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## candidate

- `src/sdk/candidate-fulfillment.js` -- The file is a JavaScript SDK module that turns "### AC-NNN" candidate docs into grounded fulfillment tasks by parsing them, selecting the oldest actionable Strong candidate, and windowing referenced file content.
- `src/sdk/candidate-fulfillment.test.js` -- Unit tests for confidence-tiered anchoring in windowFetchedFileContent, covering bare-identifier anchoring, Snippet fuzzy matching, weak fallbacks for over-common symbols, and flat truncation when no anchors exist.

## path

- `src/sdk/path-predicate.js` -- Decides whether a repo-relative file path should be skipped as test or fixture code, recording each skip through a callback.
- `src/sdk/path-predicate.test.js` -- Unit tests for a path-predicate module that decides which source files to scan, skipping test, spec, fixture, and mock paths while keeping lookalike names.

## size

- `src/sdk/size-limits-literals.test.js` -- Tests that verify the JavaScript function-span finder correctly handles template literals, regex literals, and division so that braces and quotes inside them don't mis-set where functions end.
- `src/sdk/size-limits.js` -- Shared helpers for detecting source files and functions that exceed configurable line limits, used by the size-ratchet regen script and hard-fail gate.
- `src/sdk/size-limits.test.js` -- Unit tests for the size-limits module, checking line counting, JS and Python function detection, and tokenization using inline fixtures.

## other

- `src/sdk/js-literals.js` -- Provides shared helper that reads quoted strings, template literals, and regex literals so the size-limit tokenizer treats their contents as text rather than code.
- `src/sdk/prefiling-gate-wiring.test.js` -- Wiring test that checks the pre-filing citation gate is actually used by 'nextCandidateFulfillmentTask', archiving candidates with missing Snippets, re-pointing moved ones, and filing valid ones.
<!-- wiki-index:end -->
