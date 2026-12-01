'use strict';

// A multi-turn tool loop (src/local-tool-client.js runPlanWithTools) that THROWS used to leave no model_calls row, although every turn before the failure
// was paid for (measured 2026-11-30 on a cloud lane: 245 multi-turn gateway calls against 161 recorded turns). The loop now writes its running sums into
// a `usageSink` object the caller passes in; these two helpers turn that sink into the row a caller records when the loop fails. Pure, no I/O.

// -> the result-shaped object model-stats-client.recordCall reads ({ turnsUsed, prompt_eval_count, eval_count, eval_duration }), or null when the loop
// had not completed a single model call (nothing was paid for, so nothing is recorded).
function partialResult(sink) {
  if (!sink || typeof sink !== 'object' || !(Number(sink.calls) > 0)) return null;
  return {
    turnsUsed: Number(sink.calls),
    prompt_eval_count: Number(sink.prompt_eval_count) || 0,
    eval_count: Number(sink.eval_count) || 0,
    eval_duration: Number(sink.eval_duration) || 0,
  };
}

// Awaits `promise`. If it rejects, calls record(partialResult) once when there is something to record, then rejects with the SAME error. A record()
// that throws is ignored: telemetry must never change what the caller sees.
async function recordIfThrows(promise, sink, record) {
  try {
    return await promise;
  } catch (err) {
    const partial = partialResult(sink);
    if (partial && typeof record === 'function') {
      try { record(partial); } catch (_) { /* never mask the real error */ }
    }
    throw err;
  }
}

module.exports = { partialResult, recordIfThrows };
