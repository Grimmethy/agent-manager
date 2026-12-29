# agent-manager: src/search/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## feature

- `src/search/feature-search.js` -- A Node.js module that implements the feature_search task, which searches for, labels, and records prior-art for a Feature Forge feature into its features/<slug>/prior-art.md file.
- `src/search/feature-search.test.js` -- A JavaScript test file for a feature_search task that stubs gh, fetch, the model, sleep, and the clock, and tests writing a prior-art.md file in a fixed format.

## prior

- `src/search/prior-art-core.js` -- Shared pacing and retry logic for prior-art source adapters, retrying rate-limited or transport-failed searches with backoff.
- `src/search/prior-art-overflow.js` -- It's a prior-art search overflow module that sends requests to a cloud-provider gateway (Haiku) only when the local GPU is busy.
- `src/search/prior-art-overflow.test.js` -- Tests that the prior-art search falls back to the Haiku overflow model when the local GPU is busy, using stubbed dependencies.
- `src/search/prior-art-runner.js` -- Orchestrates all seven prior-art source adapters, runs each through the core runner, and writes the aggregated results to disk.
- `src/search/prior-art-writer.js` -- Writes a prior-art.md summary of search results, with a status line, queries block, and one row per result, under a feature's directory.

## query

- `src/search/query-relax.js` -- Pure, I/O-free helper that tokenizes a search query and produces a shortened "distinctive terms" variant alongside the original for prior-art search relaxation.
- `src/search/query-relax.test.js` -- Tests for the 'relaxQuery' function, checking that it generates shorter, stopword-filtered fallback search queries from an original query.

## searxng

- `src/search/searxng-client.js` -- Client module that safely queries a local-only SearXNG search instance at 127.0.0.1, with localhost-only host enforcement and tagged error codes.
- `src/search/searxng-client.test.js` -- This is a Node.js test file that uses stubbed HTTP requests to verify the error handling, success parsing, and local-host checks of the SearXNG search client.
<!-- wiki-index:end -->
