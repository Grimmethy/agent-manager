# agent-manager: test/search/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## prior

- `test/search/prior-art-core.test.js` -- Tests that verify the retry and backoff behavior of a prior-art search runner, covering success, rate-limit retries, exhaustion, and non-retryable errors.
- `test/search/prior-art-runner.test.js` -- Test file for the prior-art search runner, checking that it aggregates results from seven sources, sets the correct done, failed, or nothing-found status, honors featuresRoot, and builds the adapters.
- `test/search/prior-art-writer.test.js` -- Tests that verify the status calculation, queries listing, and row formatting of the prior-art writer, which records search results for a feature.

## other

- `test/search/npm-adapter.test.js` -- A JavaScript test file that stubs fetch and checks that the npm search adapter's parser fills in fields like downloads, lastCommit, and repository, normalizes repository URLs to https, and returns null for missing or invalid values.
<!-- wiki-index:end -->
