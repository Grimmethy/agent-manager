# agent-manager: src/browser-service/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## job

- `src/browser-service/job-log.js` -- Appends validated per-job JSONL event records to '<logDir>/<jobId>/commands.jsonl' for the browser service, throwing on errors rather than swallowing them.
- `src/browser-service/job-queue.js` -- In-memory FIFO job queue with a single lease slot that validates browser-service jobs and grants them one at a time.
- `src/browser-service/job-queue.test.js` -- Tests for the job queue module, checking job submission validation, duplicate ID rejection, lease acquisition and release ordering, and event firing.

## service

- `src/browser-service/service.js` -- The file is JavaScript that starts an HTTP browser job service on 127.0.0.1, validates navigate and press steps against allowlists, queues jobs in FIFO order, and links to a browser extension.
- `src/browser-service/service.test.js` -- A Node.js test file that uses node:test and assert to check that a browser service refuses jobs with URL credentials, disallowed origins, disallowed press kinds, and invalid or missing navigate URLs, and accepts valid ones.

## other

- `src/browser-service/extension-link.js` -- Provides a localhost-only, newline-delimited JSON link that lets a Node service send commands to and receive replies from one connected browser extension.
<!-- wiki-index:end -->
