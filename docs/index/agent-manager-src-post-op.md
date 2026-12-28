# agent-manager: src/post-op/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## completion

- `src/post-op/completion-events.js` -- Defines an in-process event emitter for feature-completed notifications, with functions to subscribe, emit, check for listeners, and detect a transition to complete.
- `src/post-op/completion.js` -- Handles feature-completion events by building a post-op record, dispatching it to each role, escalating record-build failures, and appending one JSON row with every role's answer.

## record

- `src/post-op/record-builder.js` -- Builds a post-op record for a finished feature by calling five injected getter functions, throwing an error if any getter is missing or returns no data.
- `src/post-op/record-builder.test.js` -- A Node.js test file that checks buildPostOpRecord assembles a record from five data-source getters, covering missing, null, empty, and zero values.

## sources

- `src/post-op/sources.js` -- Defines a JavaScript function that reads done task records and a pipeline history log to compute post-op getters for one finished feature.
- `src/post-op/sources.test.js` -- This file is a Node.js test suite with tests for a 'postOpSources' function, covering task try counts, stalls, token totals per model, and handling of broken records and missing folders.

## other

- `src/post-op/dispatch.js` -- The file contains a JavaScript module that sends a post-op record to each role through an injected client, escalates any failed role, and exports 'dispatchPostOp'.
- `src/post-op/escalation.js` -- The file defines an 'escalate' function that records post-op cases with their attached error objects to a pipeline log through a replaceable sink, re-throwing if recording fails.
- `src/post-op/roles.js` -- It defines a frozen constant array ROLES containing 'dev-manager' and 'ceo', exported as a module, with a comment about post-op recipients.
<!-- wiki-index:end -->
