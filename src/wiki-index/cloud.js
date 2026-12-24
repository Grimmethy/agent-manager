'use strict';

// Descriptions by a cloud Haiku model, for repos this machine's own config states are public. Everything else stays on the local model.
//
// The config is local and never committed: ~/.config/agent-manager/wiki-index.json (or WIKI_INDEX_CONFIG)
//   { "publicRepos": ["/absolute/repo/folder"] }
// No file, an unreadable file or a folder that is not listed = not public = local. Removing the entry turns the cloud off again.
//
// Even for a listed repo only content that the remote default branch already holds is sent, read from git by blob id: a changed, staged
// or unpushed file is described locally. The call goes to the gateway of a Haiku cloud lane in the lanes registry (src/lanes.js), the
// same Ollama-compatible endpoint the pipeline's cloud lanes use, with the same transport (src/ollama-http.js).

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const state = require('./state.js');

const HAIKU = /haiku/i;
// The gateway runs one turn at a time, so a call can wait behind a cloud lane's turn; the pipeline's per-call ceiling is 5 minutes.
const CALL_TIMEOUT_MS = 300_000; // source: src/ollama-http.js, the formalized 5 minute ceiling
const HEALTH_TIMEOUT_MS = 5000;  // source: scripts/agent-manager-common.sh probes a local endpoint in a few seconds

const configPath = (env = process.env) => env.WIKI_INDEX_CONFIG || path.join(os.homedir(), '.config', 'agent-manager', 'wiki-index.json');

// -> true only when the config names this very folder.
function statedPublic(repoRoot, env = process.env) {
  let listed;
  try {
    listed = JSON.parse(fs.readFileSync(configPath(env), 'utf8')).publicRepos;
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`wiki-index: ${configPath(env)} cannot be read, so every repo stays local: ${e.message}`);
    return false;
  }
  if (!Array.isArray(listed)) return false;
  const real = state.realOf(repoRoot);
  return listed.some((p) => typeof p === 'string' && path.isAbsolute(p) && state.realOf(p) === real);
}

const git = (repoRoot, args) => spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

// -> Set of `blob id\tpath` in the remote default branch; empty when there is none.
function publishedBlobs(repoRoot) {
  const { baseRef } = require('./generate.js');
  const ref = baseRef(repoRoot);
  const out = new Set();
  if (!ref.startsWith('refs/remotes/')) return out;
  const listed = git(repoRoot, ['ls-tree', '-r', '-z', ref]);
  if (listed.status !== 0) return out;
  for (const record of listed.stdout.split('\0')) {
    const m = /^\d+ blob ([0-9a-f]+)\t([\s\S]+)$/.exec(record);
    if (m) out.add(`${m[1]}\t${m[2]}`);
  }
  return out;
}

function blobText(repoRoot, sha) {
  const shown = git(repoRoot, ['cat-file', 'blob', sha]);
  if (shown.status !== 0) throw new Error(`git cannot read the blob of the file: ${String(shown.stderr).trim().slice(0, 200)}`);
  return shown.stdout;
}

function getJson(url, timeoutMs = HEALTH_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs, agent: false }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { reject(e); } });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
  });
}

// The first Haiku cloud lane whose gateway answers as a Haiku model with no plan limit. -> { url, model } | { reason }
async function findGateway(env = process.env, get = getJson) {
  const { getLanes } = require('../lanes.js');
  const lanes = getLanes(env).filter((l) => l.cloud && HAIKU.test(l.model));
  if (!lanes.length) return { reason: 'the lanes registry has no Haiku cloud lane' };
  for (const lane of lanes) {
    const url = lane.env.OLLAMA_URL.replace(/\/+$/, '');
    try {
      const health = await get(`${url}/health`);
      if (health && health.ok && HAIKU.test(String(health.model)) && !health.planLimit) return { url, model: lane.model };
    } catch { /* io-ok: a gateway that is down is passed over; none left is reported below */ }
  }
  return { reason: 'no Haiku cloud gateway answers' };
}

// -> the same shape as local-client.js call(). The gateway picks the model itself, so the answer's model is checked too.
async function callGateway(gateway, { prompt }, post) {
  const send = post || require('../ollama-http.js').postJson;
  const body = { model: gateway.model, prompt, think: false, stream: false };
  // The model name keys the arbiter ticket, so a cloud call never waits for, or holds up, a local model.
  const result = await send(`${gateway.url}/api/generate`, body, CALL_TIMEOUT_MS, undefined, { model: `cloud-${gateway.model}`, cls: 'direct' });
  if (result && result.model && !HAIKU.test(result.model)) throw new Error(`the gateway answered with ${result.model}, not Haiku`);
  return result;
}

module.exports = { statedPublic, publishedBlobs, blobText, findGateway, callGateway, configPath };
