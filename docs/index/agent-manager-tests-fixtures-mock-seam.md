# agent-manager: tests/fixtures/mock-seam/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## fixture

- `tests/fixtures/mock-seam/fixture_flagged.diff` -- A diff that adds a 'processMessage' function to 'lib/engine.py' and a unit test file that exercises it, with both mocked and real-call tests.
- `tests/fixtures/mock-seam/fixture_not_flagged.diff` -- Adds a validateInput function to src/validator.js and tests for it, including sinon stubs of helpers.normalize.
- `tests/fixtures/mock-seam/fixture_partial.diff` -- A test fixture containing a partial diff that adds a 'calculateScore' function to 'lib/scoring.py' and mock-based tests for it in 'tests/test_scoring.py', used to exercise mock-seam testing.
<!-- wiki-index:end -->
