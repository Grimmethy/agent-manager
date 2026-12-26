# agent-manager: src/sdk/lib/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## candidate

- `src/sdk/lib/candidate-doc-parsing.js` -- Helper module that reads files and extracts quoted symbols, code snippets, and whitespace-normalized offsets for parsing candidate documentation.
- `src/sdk/lib/candidate-lifecycle.js` -- Module that moves candidate-fulfillment sections from the candidates doc into task queues, archiving stale candidates whose referenced signatures no longer have live clarification tasks.

## fuzzy

- `src/sdk/lib/fuzzy-matching.js` -- Finds where a stale code snippet sits in a source file by fuzzy matching its text, locating it even after small edits.
- `src/sdk/lib/fuzzy-matching.test.js` -- Unit tests for the fuzzy-matching module, checking that snippets drifted by comments or edits are still located in a file and that ambiguous or unrelated snippets are rejected.

## other

- `src/sdk/lib/file-grounding.js` -- This module helps the SDK locate the code a candidate's document cites in a source file by matching snippets, quoted symbols, and line references, then builds a bounded, confidence-labeled file window for grounding.
<!-- wiki-index:end -->
