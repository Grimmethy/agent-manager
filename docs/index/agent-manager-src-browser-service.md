# agent-manager: src/browser-service/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## job

- `src/browser-service/job-log.js` -- Appends validated per-job JSONL event records to '<logDir>/<jobId>/commands.jsonl' for the browser service, throwing on errors rather than swallowing them.
- `src/browser-service/job-queue.js` -- In-memory FIFO job queue with a single lease slot that validates browser-service jobs and grants them one at a time.
- `src/browser-service/job-queue.test.js` -- Tests for the job queue module, checking job submission validation, duplicate ID rejection, lease acquisition and release ordering, and event firing.

## other

- `src/browser-service/extension-link.js` -- Provides a localhost-only, newline-delimited JSON link that lets a Node service send commands to and receive replies from one connected browser extension.
- `src/browser-service/service.js` -- Starts an HTTP job API that validates browser automation jobs against allowlists, queues them FIFO, and runs them through a browser extension.
<!-- wiki-index:end -->
