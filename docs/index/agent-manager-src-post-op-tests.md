# agent-manager: src/post-op/__tests__/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## completion

- `src/post-op/__tests__/completion-events.test.js` -- Tests that a completion transition helper and feature-completed event subscribe, emit, and unsubscribe behave as expected, including checking that no timers start and that listener state resets between tests.
- `src/post-op/__tests__/completion.test.js` -- A Node test file with three tests for onFeatureCompleted, covering record building, role dispatch, timers, and escalation on failure.

## other

- `src/post-op/__tests__/dispatch.test.js` -- The file contains Node.js tests for a post-op dispatch function, checking per-role call results, empty and failed answers, escalation handling, and error re-throwing when the escalation sink fails.
- `src/post-op/__tests__/escalation.test.js` -- A JavaScript test file using Node's built-in test runner that checks an escalate function records cases with their error objects, re-throws when its sink fails, and escalates record-builder failures.
- `src/post-op/__tests__/feature-status.test.js` -- This test file checks that a feature-status run announces a feature's completion to subscribed listeners only once per completion, using a temporary feature folder and state folder.
- `src/post-op/__tests__/hook-wiring.test.js` -- A JavaScript test file that checks how a post-op handler is wired into the branch-merge hook, covering feature completion, the agent-manager pipeline folder, error logging, and friction task filing.
<!-- wiki-index:end -->
