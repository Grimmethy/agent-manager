'use strict';

// prior-art-overflow.js: design D4 of the prior-art search runner (Feature Forge entry "prior-art search runner", FF-3).
//
// Owner rule: the local model first, Haiku only as overflow, never as a fallback for a failure. So the ONLY trigger is "the local GPU was
// busy and the model never ran": the GPU arbiter's wait timed out or was cancelled, or the single-flight GPU lock was held by another lane
// for the whole wait (feature-search.js isArbiterWait, passed in as isBusy). Any other local error (bad output, an HTTP 500, connection
// refused) is thrown unchanged and is NOT sent to Haiku.
//
// Where the overflow goes: a cloud-providers gateway. The gateways speak the Ollama API; a lane with `cloud: true` in lanes.json carries
// its gateway URL in env.OLLAMA_URL (src/lanes.js getLanes). The first cloud lane's gateway is used, or PRIOR_ART_OVERFLOW_URL when set.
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

function pickGatewayUrl({ env = process.env, getLanes } = {}) {
  const forced = String(env.PRIOR_ART_OVERFLOW_URL || '').trim();
  if (forced) return forced.replace(/\/+$/, '');
  const lanesFn = getLanes || require('../lanes.js').getLanes;
  let lanes = [];
  try { lanes = lanesFn(env) || []; } catch { lanes = []; }
  const cloud = lanes.find((l) => l && l.cloud && l.env && l.env.OLLAMA_URL);
  return cloud ? String(cloud.env.OLLAMA_URL).trim().replace(/\/+$/, '') : null;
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
function makeOverflowCall({ env = process.env, getLanes, post = postGateway, timeoutMs = OVERFLOW_TIMEOUT_MS } = {}) {
  return async (opts) => {
    const base = pickGatewayUrl({ env, getLanes });
    if (!base) throw new Error('no cloud lane gateway is configured for the overflow');
    const out = await post(`${base}/api/generate`, { model: OVERFLOW_MODEL, prompt: opts.prompt, stream: false }, timeoutMs);
    return { response: String((out && out.response) || ''), thinking: '' };
  };
}

// Wraps the local call: local first; only a busy-GPU error (isBusy) goes to the overflow call. onOverflow(opts) is told each time.
function withOverflow(localCall, overflowCall, { isBusy, onOverflow = () => {} }) {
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
        throw err;
      }
    }
  };
}

module.exports = { pickGatewayUrl, makeOverflowCall, withOverflow, postGateway, OVERFLOW_MODEL };
