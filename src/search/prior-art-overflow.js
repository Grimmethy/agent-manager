'use strict';

// prior-art-overflow.js: design D4 of the prior-art search runner (Feature Forge entry "prior-art search runner", FF-3).
//
// Owner rule: the local model first, Haiku only as overflow, never as a fallback for a failure. So the ONLY trigger is "the local GPU was
// busy and the model never ran": the GPU arbiter's wait timed out or was cancelled, or the single-flight GPU lock was held by another lane
// for the whole wait (feature-search.js isArbiterWait, passed in as isBusy). Any other local error (bad output, an HTTP 500, connection
// refused) is thrown unchanged and is NOT sent to Haiku.
//
// Where the overflow goes: a cloud-providers gateway. The gateways speak the Ollama API; a lane with `cloud: true` in lanes.json carries
// its gateway URL in env.OLLAMA_URL (src/lanes.js getLanes). PRIOR_ART_OVERFLOW_URL wins when set (not probed). Else every cloud lane's
// gateway is probed once (lane-endpoint-health.js, GET /api/tags, no inference) and the first that answers is used, switched-on lanes
// first, then switched-off ones, each group in registry order. The lane switches are only read, never written: choosing a gateway turns
// no lane on. The probe happens only inside an overflow call, so a run that needs no overflow asks nothing.
// The request is a plain HTTP POST to that gateway, NOT through ollama-http.js postJson: postJson takes a GPU arbiter lease whenever
// AGENT_MANAGER_PIPELINE_DIR is set, which would put the overflow back in the same busy queue it is escaping.
//
// When the overflow call itself fails, the ORIGINAL busy error is thrown again (with the overflow error attached as overflowError), so
// feature-search.js keeps its busy handling: labels pending, or a failed search the overseer re-runs.

const http = require('node:http');
const https = require('node:https');

const OVERFLOW_MODEL = 'claude-haiku-5-5';
// 5 minutes: the repo's formal ceiling for one model call (src/ollama-http.js header, "FORMALIZED CEILING").
const OVERFLOW_TIMEOUT_MS = 300000;

const trimUrl = (u) => String(u || '').trim().replace(/\/+$/, '');

function laneIsOff(id, env) {
  return require('../worker-switch.js').isSwitchedOff(id, env);
}

// The cloud lanes' gateway URLs in the order to try them: switched-on lanes first, then switched-off ones.
function gatewayCandidates({ env = process.env, getLanes, isOff = laneIsOff } = {}) {
  const lanesFn = getLanes || require('../lanes.js').getLanes;
  let lanes = [];
  try { lanes = lanesFn(env) || []; } catch { lanes = []; }
  const on = [];
  const off = [];
  for (const l of lanes) {
    if (!(l && l.cloud && l.env && l.env.OLLAMA_URL)) continue;
    (isOff(l.id, env) ? off : on).push(trimUrl(l.env.OLLAMA_URL));
  }
  return [...new Set([...on, ...off])];
}

// The gateway for one overflow call: null when none is configured; throws, naming them, when none of the configured ones answers.
async function pickGatewayUrl({ env = process.env, getLanes, isOff, probe } = {}) {
  const forced = String(env.PRIOR_ART_OVERFLOW_URL || '').trim();
  if (forced) return trimUrl(forced);
  const candidates = gatewayCandidates({ env, getLanes, isOff });
  if (!candidates.length) return null;
  const answers = await (probe || liveProbe())(candidates);
  const up = candidates.find((url) => answers.some((a) => a.endpoint === url && a.reachable));
  if (!up) throw new Error(`no cloud lane gateway answered for the overflow: ${candidates.join(', ')}`);
  return up;
}

// The real network is never reached from a test run: a test injects its own probe and post.
function refuseUnderTest(what) {
  if (process.env.NODE_TEST_CONTEXT) throw new Error(`prior-art overflow: the live ${what} is not available under node --test; inject a stub`);
}

function liveProbe() {
  refuseUnderTest('gateway probe');
  return require('../lane-endpoint-health.js').checkLaneEndpoints;
}

function livePost(...args) {
  refuseUnderTest('gateway post');
  return postGateway(...args);
}

function postGateway(urlString, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlString);
    const lib = u.protocol === 'https:' ? https : http;
    const data = JSON.stringify(body);
    const req = lib.request(u, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`overflow gateway ${u.host} answered HTTP ${res.statusCode}: ${text.slice(0, 200)}`));
        try { resolve(JSON.parse(text)); } catch { reject(new Error(`overflow gateway ${u.host} sent a non-JSON answer`)); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`overflow gateway ${u.host} did not answer in ${Math.round(timeoutMs / 1000)}s`)));
    req.on('error', reject);
    req.end(data);
  });
}

// One overflow call: the same prompt to the gateway's generate route. Returns { response, thinking } like local-client.js call().
function makeOverflowCall({ env = process.env, getLanes, isOff, probe, post = livePost, timeoutMs = OVERFLOW_TIMEOUT_MS } = {}) {
  return async (opts) => {
    const base = await pickGatewayUrl({ env, getLanes, isOff, probe });
    if (!base) throw new Error('no cloud lane gateway is configured for the overflow');
    const out = await post(`${base}/api/generate`, { model: OVERFLOW_MODEL, prompt: opts.prompt, stream: false }, timeoutMs);
    return { response: String((out && out.response) || ''), thinking: '' };
  };
}

// Wraps the local call: local first; only a busy-GPU error (isBusy) goes to the overflow call. onOverflow(opts) is told each time the
// overflow answered, onOverflowError(err, opts) each time it failed.
function withOverflow(localCall, overflowCall, { isBusy, onOverflow = () => {}, onOverflowError = () => {} }) {
  return async (opts) => {
    try {
      return await localCall(opts);
    } catch (err) {
      if (!overflowCall || !isBusy(err)) throw err;
      try {
        const res = await overflowCall(opts);
        onOverflow(opts);
        return res;
      } catch (overflowErr) {
        err.overflowError = overflowErr;
        onOverflowError(overflowErr, opts);
        throw err;
      }
    }
  };
}

module.exports = { gatewayCandidates, pickGatewayUrl, makeOverflowCall, withOverflow, postGateway, OVERFLOW_MODEL };
