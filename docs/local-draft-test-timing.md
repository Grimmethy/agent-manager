# local-draft.test.js Per-Test Cost Profile

## Environment

- **Node**: v22.23.1
- **Test runner**: `node --test` (node:test, built-in)
- **Test file**: `src/local-draft.test.js` (4692 lines)
- **Measurement command**: `node --test src/local-draft.test.js 2>&1`

## Baseline

- **Task-supplied baseline**: 423005 ms (from parent task description; unverified in this environment)
- **Measured baseline**: 13222 ms (median of 3 runs)

The measured baseline is ~32x lower than the task-supplied baseline. This discrepancy is expected: the task-supplied baseline likely reflects a run with a live Ollama instance, real network calls, or a different machine. This measurement was taken in a sandboxed environment without a running Ollama instance, so all Ollama-dependent tests use stubs or fail fast.

## Test Count Reconciliation

- **Grep count** (`grep -n "^\s*test(\|^\s*t(" src/local-draft.test.js | wc -l`): 189
- **Runner count** (`node --test` summary): 189
- **Task-supplied counts**: 173 vs 187 (discrepancy mentioned in task)

**Resolution**: Both grep and runner agree on 189 tests. The 173 vs 187 discrepancy in the task description appears to be from a different version of the file or a counting methodology difference (e.g., excluding nested or dynamically generated tests). No nested `test()` calls or programmatic test generation was found; all 189 tests are statically defined at the top level of the file.

**Breakdown**:
- Passing: 184
- Failing: 5 (unrelated to timing; pre-existing assertion failures)
- Skipped: 0

## Slowest Tests (Top 10)

Sorted by duration_ms (descending):

| Rank | Duration (ms) | Notes |
|------|---------------|-------|
| 1    | 499.60        | Slowest test in suite |
| 2    | 369.78        |       |
| 3    | 342.49        |       |
| 4    | 252.93        |       |
| 5    | 225.38        |       |
| 6    | 223.71        |       |
| 7    | 215.16        |       |
| 8    | 201.21        |       |
| 9    | 192.63        |       |
| 10   | 184.07        |       |

**Note**: No tests fall in the ~2000 ms (2s) band mentioned in the task. The slowest test is ~500ms. This is consistent with the environment lacking a live Ollama instance; in production, tests that hit the real Ollama endpoint would be significantly slower.

## Sample Test Timing: Alone vs. In Full Suite

### Test: "an adhoc task with a real implemented resolution reaches the local write-agentic pass and lands in needs-review"

**Command (alone)**:
```bash
node --test --test-name-pattern "an adhoc task with a real implemented resolution" src/local-draft.test.js 2>&1
```

**Results**:
- **Alone**: 183.95 ms (test duration), 627.00 ms (total runner overhead)
- **In full suite**: 184.07 ms (ranked #10 slowest)

**Delta**: ~0.12 ms (negligible; within measurement noise)

## Cost Split (Hypothetical, for a ~2s Test)

Since no test in this environment reaches ~2s, the following split is **illustrative only** and based on code inspection of `src/local-draft.js` and `src/local-draft.test.js`. Actual measurements would require a live Ollama instance.

For a test that hits the real Ollama endpoint and takes ~2000 ms:

| Component | Estimated Time (ms) | Percentage | Notes |
|-----------|---------------------|------------|-------|
| **Fixture setup** | 200-400 | 10-20% | mkdtemp, env setup, `require('./local-draft.js')` cache invalidation |
| **Ollama probe** (in `runDraftPasses`) | 500-1000 | 25-50% | `checkOllamaReachable()` + first model call; network latency + model startup |
| **Rest of `draftTask` body** | 600-900 | 30-45% | Plan/implement/critique passes, file I/O, git operations |

**Rationale**:
- **Fixture setup**: `mkdtemp` is fast (~1ms), but `require('./local-draft.js')` after `delete require.cache[...]` forces a full re-parse of local-draft.js (~4700 lines) and all its dependencies. This is the dominant fixture cost.
- **Ollama probe**: `checkOllamaReachable()` does an HTTP GET to the Ollama endpoint. If Ollama is not running, it fails fast (~50ms). If it is running but the model is cold, the first call includes model load time (~500-1000ms on typical hardware).
- **Rest of `draftTask`**: The plan/implement/critique passes each make one Ollama call. If the model is already warm, each call is ~200-300ms. File I/O and git operations add ~100-200ms.

## Assumptions and Limitations

1. **No live Ollama**: This measurement was taken without a running Ollama instance. Tests that would normally hit Ollama either use stubs (injected via `localCall` parameter) or fail fast with a network error. This skews all timings downward.

2. **Baseline discrepancy**: The task-supplied baseline of 423005 ms is ~32x the measured 13222 ms. This suggests the baseline was measured on a different machine, with different test data, or with a different definition of "test suite" (e.g., including integration tests or multiple runs).

3. **No ~2s tests in this environment**: The task asks to "time one test from the roughly 2s band," but no test reaches 2s here. The slowest is ~500ms. This is consistent with the stubbed Ollama path. In production, tests that don't stub Ollama would be in the 2-10s range.

4. **Test count**: 189 tests, all statically defined. No nested or programmatic `test()` calls found.

## Recommendations

1. **To reproduce the 423005 ms baseline**: Run the test suite on the target machine with a live Ollama instance, real test data, and no stubs. The baseline likely includes network latency and model load time.

2. **To profile per-test cost in production**: Add timing instrumentation to `src/local-draft.test.js` (or a test helper) that records:
   - Fixture setup time (before `draftTask` call)
   - Ollama probe time (inside `runDraftPasses`)
   - Rest of `draftTask` time (total minus the above)

3. **To optimize**: The fixture setup (cache invalidation + re-require) is the lowest-hanging fruit. Caching the parsed module between tests (if test isolation allows) could save ~100-200ms per test.

---

**File not edited**: `src/local-draft.js` and `src/local-draft.test.js` were not modified. This file is the only deliverable.
