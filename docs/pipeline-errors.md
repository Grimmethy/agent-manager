# Pipeline error taxonomy

`src/pipeline-errors.js` defines a closed set of tagged errors. The idea is adapted from anomalyco-opencode `packages/protocol/src/errors.ts`. Each kind has a fixed retry decision, which plays the role that an HTTP status plays in that file.

| kind | class | context | decision |
|---|---|---|---|
| `not-found` | `NotFoundError` | `resource` | fail |
| `conflict` | `ConflictError` | `resource` | fail |
| `invalid-request` | `InvalidRequestError` | `requestID` | fail |
| `service-unavailable` | `ServiceUnavailableError` | `service`, `sessionID` | requeue |

`retryDecision(err)` returns `'requeue'` or `'fail'`. The result depends only on `err.kind`. A caller-supplied `retryable` field is ignored, and an unknown kind returns `'fail'`.

`fromLocalModelFailure(err, context)` classifies a raw local-model failure:

- HTTP 400/422 maps to `invalid-request`.
- HTTP 404 maps to `not-found`.
- HTTP 409 maps to `conflict`.
- Everything else maps to `service-unavailable`. This covers 429, 5xx, timeouts, refused connections, and unexplained throws.

With this split, a local-model outage or rate limit is requeued instead of being counted as a content rejection. That miscount is the confusion behind the "draft call failed 5 times" history.
