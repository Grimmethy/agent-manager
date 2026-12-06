// Shared result shape for worker invocations in the pipeline.
// Each worker (draft, review, apply) returns one of these so that
// failures are recorded as first-class results rather than silent drops.
//
// The pattern comes from anomalyco-opencode's ErrorBoundary: a failed
// unit becomes a recorded failure instead of taking down its siblings.

/**
 * @typedef {"ok" | "error"} WorkerResultStatus
 */

/**
 * @typedef {object} WorkerResult
 * @property {WorkerResultStatus} status - "ok" or "error"
 * @property {string} itemId - The task id this worker processed
 * @property {string} lane - The queue lane (drafting, review, apply, etc.)
 * @property {string} [error] - Error message if status is "error"
 * @property {*} [data] - The actual result payload (only when status is "ok")
 */

/**
 * Create a successful worker result.
 * @param {string} itemId
 * @param {string} lane
 * @param {*} data
 * @returns {WorkerResult}
 */
function ok(itemId, lane, data) {
  return { status: "ok", itemId, lane, data };
}

/**
 * Create a failed worker result (wraps the error).
 * @param {string} itemId
 * @param {string} lane
 * @param {Error|string} err
 * @returns {WorkerResult}
 */
function fail(itemId, lane, err) {
  const message = err instanceof Error ? err.message : String(err);
  return { status: "error", itemId, lane, error: message };
}

/**
 * Check if a worker result is successful.
 * @param {WorkerResult} result
 * @returns {result is WorkerResult & {status: "ok"}}
 */
function isSuccess(result) {
  return result.status === "ok";
}

/**
 * Check if a worker result is a failure.
 * @param {WorkerResult} result
 * @returns {result is WorkerResult & {status: "error"}}
 */
function isFailure(result) {
  return result.status === "error";
}

module.exports = {
  ok,
  fail,
  isSuccess,
  isFailure,
};
