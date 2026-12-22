# agent-manager: tests/unit/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## plan

- `tests/unit/plan-retry.test.js` -- Tests for the plan retry strategy module, checking that failed or degenerate planner outputs advance through retry strategies up to a maximum of three attempts.
- `tests/unit/plan-validation.test.js` -- Unit tests for the plan-validation module, checking whether a plan is degenerate, incomplete, or exploratory narration.

## other

- `tests/unit/task-state.test.js` -- Unit tests for the task-state module's enum and planner-failure transition rules, run in isolated temp HOME with node:test.
<!-- wiki-index:end -->
