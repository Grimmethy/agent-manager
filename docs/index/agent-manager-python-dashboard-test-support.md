# agent-manager: python/dashboard/test_support/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `python/dashboard/test_support/__init__.py` -- Importing this package runs a guard that blocks dashboard tests from executing against a live agent-manager checkout.
- `python/dashboard/test_support/live_guard.py` -- Refuses to run dashboard tests from a live agent-manager checkout when a pipeline is running, unless an escape-hatch environment variable is set.
- `python/dashboard/test_support/test_live_guard.py` -- Unit tests verify that the live-checkout guard refuses to run from an active pipeline checkout and permits it from a worktree or fresh clone.
<!-- wiki-index:end -->
