# agent-manager: src/outbox/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## outbox

- `src/outbox/outbox.js` -- A small single-writer event outbox in JavaScript that buffers events with offsets, replays them to subscribers from a cursor, and delivers live appends in order.
- `src/outbox/outbox.test.js` -- Unit tests for an Outbox event log, covering cursor-based replay, live delivery, closing, gap detection, and cursor parsing.
<!-- wiki-index:end -->
