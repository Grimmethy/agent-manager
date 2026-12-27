# agent-manager: vendor/tokenfold/core/tokenfold/core/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `vendor/tokenfold/core/tokenfold/core/__init__.py` -- an empty file
- `vendor/tokenfold/core/tokenfold/core/config.py` -- Loads, clamps, and saves TokenFold's configuration, which tunes token-saving behavior and can be overridden per request.
- `vendor/tokenfold/core/tokenfold/core/decoder.py` -- Decodes model output back into human-readable text, expanding compact K/P/E codes and [ref:]/[code:] markers, including incrementally for streaming responses.
- `vendor/tokenfold/core/tokenfold/core/dictionary.py` -- Defines a scoped, generation-based alias dictionary that maps recurring phrases to short codes (K, P, E) for token savings, with JSON persistence and learning logic.
- `vendor/tokenfold/core/tokenfold/core/encoder.py` -- Tokenfold's encoder compresses OpenAI-style chat messages into cheaper equivalents, verifying each candidate and falling back to the original on any failure.
- `vendor/tokenfold/core/tokenfold/core/folding.py` -- Extracts key lines and code references from old conversation turns and runs background Ollama summaries to shrink session history while keeping content recoverable.
- `vendor/tokenfold/core/tokenfold/core/metrics.py` -- Stores token-compression metrics in SQLite and caches encoded text, recording only counts, timings, and hashes rather than message content.
- `vendor/tokenfold/core/tokenfold/core/phrases.py` -- Deterministic phrase compression module that shortens verbose English into terse equivalents by deleting filler, rewriting wordy phrases, and normalizing whitespace while preserving negations.
- `vendor/tokenfold/core/tokenfold/core/protected.py` -- Lifts code, paths, URLs, keys, and other must-preserve text out of prompts before compression, then restores it byte-for-byte.
- `vendor/tokenfold/core/tokenfold/core/seed.py` -- Defines a seed dictionary of standard agent-instruction aliases (K1–K15 and the P1 bundle), with regex surface forms and bundle-collapsing patterns, installed as generation 1 of a dictionary.
- `vendor/tokenfold/core/tokenfold/core/session.py` -- Session state for a tokenfold proxy: it tracks entities, deduplicated content hashes, and folded history, persisting them to disk.
- `vendor/tokenfold/core/tokenfold/core/verifier.py` -- Verifies that compressed text preserves its original meaning by comparing deterministic invariants (negations, numbers, comparators, modal verbs) between the original and the decoded candidate.
<!-- wiki-index:end -->
