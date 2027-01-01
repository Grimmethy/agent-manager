# agent-manager: test/search/adapters/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## github

- `test/search/adapters/github-code.test.js` -- Unit tests for the GitHub code search adapter, checking result mapping, optional repo-metadata enrichment, retry classification, and error handling.
- `test/search/adapters/github-repos.test.js` -- Tests the GitHub repository search adapter by checking its result mapping, error retry classification, and output parsing against canned fixtures and a stubbed 'gh' call.

## other

- `test/search/adapters/huggingface.test.js` -- Unit tests for the Hugging Face search adapter, checking result mapping, license extraction, error handling, and retry classification with stubbed fetch.
- `test/search/adapters/npm.test.js` -- This test file checks an npm search adapter's response parsing, fetch handling, error handling, and retry logic using stubbed fetch responses and canned JSON fixtures.
- `test/search/adapters/own-repos.test.js` -- Test file for the own-repos search adapter, checking SPDX license extraction, repo listing, and last-commit-date reading.
- `test/search/adapters/pypi.test.js` -- Unit tests for the PyPI search adapter, checking candidate-name derivation, 404 fallback, rate-limit and network error handling, and response parsing.
- `test/search/adapters/scouted-leads.test.js` -- Unit tests for the scoutedLeads adapter, checking that it loads and validates lead files correctly and handles missing, malformed, or empty input.
<!-- wiki-index:end -->
