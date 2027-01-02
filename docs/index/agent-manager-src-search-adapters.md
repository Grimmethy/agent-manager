# agent-manager: src/search/adapters/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## github

- `src/search/adapters/github-code.js` -- The file is a GitHub code-search adapter that runs 'gh search code', maps each hit to a row, and enriches rows with stars and license data.
- `src/search/adapters/github-repos.js` -- Adapter module that runs 'gh search repos' with an injected executor and maps its JSON output to normalized repository rows, with retry-aware error handling.

## npm

- `src/search/adapters/npm.js` -- The file is a JavaScript adapter that queries the npm registry search API, maps results to a prior-art row format, and exports search, parseNpmSearchOutput, and isRetryable.
- `src/search/adapters/npm.test.js` -- This test file contains Node.js fixture-based tests for the npm search adapter's parseNpmSearchOutput function, checking repository URL normalization, download counts, and lastCommit handling.

## other

- `src/search/adapters/huggingface.js` -- Adapter that queries the Hugging Face models API and maps its results to the prior-art row format, with injectable fetch and retry-aware error handling.
- `src/search/adapters/own-repos.js` -- Scans subdirectories of a local repos folder to build prior-art rows, pulling each repo's license (via LICENSE regex) and last commit date through git.
- `src/search/adapters/pypi.js` -- It is an adapter that queries the PyPI JSON API for candidate package names from a search query and maps any match to a prior-art row.
- `src/search/adapters/scouted-leads.js` -- Adapter that reads a JSON leads file, validates each entry's name and url fields, and returns a status-tagged result.
<!-- wiki-index:end -->
