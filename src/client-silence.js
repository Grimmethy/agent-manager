'use strict';

// The silence time of a model client: how long a client waits with NO bytes from the model endpoint before it gives up. It is a setting, not a total:
// the HTTP clients (ollama-http.js postJson / postJsonStream) arm Node's socket timeout, which starts again on every byte that arrives, so a client whose
// endpoint keeps streaming is never cut off however long the whole turn runs, and one that goes silent is cut after this time.
//   AGENT_MANAGER_CLIENT_SILENCE_MS   the setting (milliseconds).
//   LOCAL_TIMEOUT_MS / ORNITH_TIMEOUT_MS   the older names for the same setting, still honoured when the new one is not set.
// Default 240000 (240 s): the value the clients ran with before this setting existed (local-tool-client.js REQUEST_TIMEOUT_MS, 240_000); a lane marked slow
// (lanes.js isSlowEndpoint) keeps its own default of 900000 (P40_REQUEST_TIMEOUT_MS). No new number was invented.
// Note: an endpoint that sends nothing until the turn is complete (the cloud-providers gateway answers stream:false only) is silent for the whole turn,
// so for such an endpoint the silence time still bounds the turn until the endpoint streams or sends a heartbeat.

const DEFAULT_SILENCE_MS = 240000;

function positiveNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Returns the silence time in ms; fallbackMs (the caller's own default, e.g. 900000 on a slow lane) replaces DEFAULT_SILENCE_MS when no setting is present.
function resolveSilenceMs(env = process.env, fallbackMs = DEFAULT_SILENCE_MS) {
  return positiveNumber(env.AGENT_MANAGER_CLIENT_SILENCE_MS) || positiveNumber(env.LOCAL_TIMEOUT_MS) || positiveNumber(env.ORNITH_TIMEOUT_MS) || fallbackMs;
}

// Same, but null when no setting is present (for a caller that computes its own default per call).
function silenceOverrideMs(env = process.env) {
  return positiveNumber(env.AGENT_MANAGER_CLIENT_SILENCE_MS) || positiveNumber(env.LOCAL_TIMEOUT_MS) || positiveNumber(env.ORNITH_TIMEOUT_MS) || null;
}

module.exports = { DEFAULT_SILENCE_MS, resolveSilenceMs, silenceOverrideMs };
