# agent-manager: src/fixtures/split-check/app/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `src/fixtures/split-check/app/cli.js` -- It is a small CLI entry point that imports 'sharedRun' from 'helper.js' and prints its result for the value 1.
- `src/fixtures/split-check/app/consumer.js` -- Imports a legacy helper from a local module and logs its result to the console, as a fixture for testing split-check behavior.
- `src/fixtures/split-check/app/helper.js` -- Exports two legacy and shared helper functions, 'legacyHelper' and 'sharedRun', for use by other app code.
<!-- wiki-index:end -->
