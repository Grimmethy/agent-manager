'use strict';

// Node code sync, step 1 (FF-6 / 6b): decide whether wok has published code this node does not have yet. It reads AGENT_MANAGER_CODE_PULL (off, dry-run, on; pullMode of
// src/node-code-pull.js), HEAD of the node checkout, and asks the package intake for GET /code/latest. Nothing is downloaded or applied here (step 6c does that), no unit is
// restarted, no git write command runs (only rev-parse), and there are no timers: the caller (the heartbeat, step 6d) is the trigger.
// decideSync resolves { mode, result, sha8, reason, entry }. result is one of:
//   off          the mode is off: returned before any network, token read or git
//   unconfigured AGENT_MANAGER_CODE_URL, AGENT_MANAGER_NODE_ID or AGENT_MANAGER_NODE_TOKEN_FILE is not set
//   cooldown     a network or HTTP failure was seen less than 5 minutes ago (instances/code-sync-state.json retryAfter)
//   network      this call failed (connection, HTTP status other than 2xx/401/403, unreadable answer): retryAfter is set 5 minutes ahead
//   refused-auth wok answered 401 or 403: audited, never thrown, retryAfter is set like a network failure
//   no-entry     latest.json has no usable entry for the repo
//   current      the published sha is HEAD
//   skipped      the same sha was refused as dirty-or-diverged before (state.refusedSha, written by step 6c); a new sha is tried again
//   dry-run      the mode is dry-run: one audit line 'would pull SHA8', nothing else
//   moved        the mode is on and wok has a newer sha: entry is {sha, bundle, branch} for step 6c
//   error        anything else threw: audited, not thrown
// Every call that gets past 'off' appends one line to instances/code-sync.log under the pipeline dir: time, old sha, wanted sha, mode, result, reason.

const http = require('http');
const https = require('https');
const nodeFs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { pullMode } = require('./node-code-pull');
const { readToken } = require('./node-heartbeat');

const STATE_FILE = 'code-sync-state.json';
const LOG_FILE = 'code-sync.log';
const NETWORK_COOLDOWN_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15000;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const DEFAULT_REPO = 'agent-manager';

// Default run: stdout of a command, no shell.
function defaultRun(cmd, args) {
  return childProcess.execFileSync(cmd, args, { encoding: 'utf8' });
}

// Default fetchJson(url, headers): resolves { status, text } for any HTTP answer; rejects on a connection error or a timeout.
function defaultFetchJson(url, headers) {
  return new Promise((resolve, reject) => {
    const mod = String(url).startsWith('https:') ? https : http;
    const req = mod.get(url, { headers, timeout: FETCH_TIMEOUT_MS }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function stateDir(pipelineDir) { return path.join(pipelineDir, 'instances'); }

function readState(fs, pipelineDir) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(stateDir(pipelineDir), STATE_FILE), 'utf8'));
    return state && typeof state === 'object' && !Array.isArray(state) ? state : {};
  } catch (e) {
    return {};
  }
}

function writeState(fs, pipelineDir, state) {
  const dir = stateDir(pipelineDir);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `${STATE_FILE}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`);
  fs.renameSync(tmp, path.join(dir, STATE_FILE));
}

function auditLine(fs, pipelineDir, nowMs, line) {
  try {
    const dir = stateDir(pipelineDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, LOG_FILE), `${new Date(nowMs).toISOString()} ${line}\n`);
  } catch (e) {
    // an audit that cannot be written must not stop the node
  }
}

// The entry for `repo` from the parsed latest.json: a list is searched by repo, the old single object is the default repo's. null when there is none or it is malformed.
function pickEntry(latest, repo) {
  let entry = latest;
  if (Array.isArray(latest)) entry = latest.find((item) => item && typeof item === 'object' && item.repo === repo);
  else if (repo !== DEFAULT_REPO) entry = null;
  if (!entry || typeof entry !== 'object') return null;
  const { sha, bundle, branch } = entry;
  if (typeof sha !== 'string' || !SHA_PATTERN.test(sha)) return null;
  if (typeof bundle !== 'string' || !bundle || bundle.includes('/') || bundle.includes('..')) return null;
  return { sha, bundle, branch };
}

// deps: env, fetchJson, now, run, fs, nodeRepoDir, pipelineDir, repo. See the header for the result values.
async function decideSync(deps = {}) {
  const env = deps.env || process.env;
  const mode = pullMode(env);
  if (mode === 'off') return { mode, result: 'off', sha8: null, reason: 'off' };
  const fs = deps.fs || nodeFs;
  const now = deps.now || Date.now;
  const run = deps.run || defaultRun;
  const fetchJson = deps.fetchJson || defaultFetchJson;
  const repo = typeof deps.repo === 'string' && deps.repo ? deps.repo : DEFAULT_REPO;
  const { nodeRepoDir, pipelineDir } = deps;
  const nowMs = now();
  let head = null;
  let wanted = null;
  const finish = (result, reason, extra = {}) => {
    auditLine(fs, pipelineDir, nowMs, `old=${head ? head.slice(0, 8) : '-'} wanted=${wanted ? wanted.slice(0, 8) : '-'} mode=${mode} result=${result} reason=${reason}`);
    return { mode, result, sha8: wanted ? wanted.slice(0, 8) : null, reason, ...extra };
  };
  try {
    if (!pipelineDir || !nodeRepoDir) return finish('unconfigured', 'no pipeline dir or checkout dir');
    const base = String(env.AGENT_MANAGER_CODE_URL || '').trim().replace(/\/+$/, '');
    const nodeId = String(env.AGENT_MANAGER_NODE_ID || '').trim();
    const tokenFile = String(env.AGENT_MANAGER_NODE_TOKEN_FILE || '').trim();
    if (!base || !nodeId || !tokenFile) return finish('unconfigured', 'AGENT_MANAGER_CODE_URL, AGENT_MANAGER_NODE_ID or AGENT_MANAGER_NODE_TOKEN_FILE is not set');
    const state = readState(fs, pipelineDir);
    if (Number.isFinite(state.retryAfter) && nowMs < state.retryAfter) return finish('cooldown', `retry after ${new Date(state.retryAfter).toISOString()}`);
    head = run('git', ['-C', nodeRepoDir, 'rev-parse', 'HEAD']).trim();
    const failLater = (result, reason) => {
      writeState(fs, pipelineDir, { ...state, retryAfter: nowMs + NETWORK_COOLDOWN_MS });
      return finish(result, reason);
    };
    let answer;
    try {
      answer = await fetchJson(`${base}/code/latest`, { Authorization: `Bearer ${readToken(tokenFile)}`, 'X-Node-Id': nodeId });
    } catch (e) {
      return failLater('network', `could not reach the package intake: ${String((e && e.message) || e).slice(0, 120)}`);
    }
    if (answer.status === 401 || answer.status === 403) return failLater('refused-auth', `the package intake answered HTTP ${answer.status}`);
    if (answer.status < 200 || answer.status >= 300) return failLater('network', `the package intake answered HTTP ${answer.status}`);
    let latest;
    try {
      latest = JSON.parse(answer.text);
    } catch (e) {
      return failLater('network', 'the answer was not JSON');
    }
    if (state.retryAfter !== undefined) {
      const rest = { ...state };
      delete rest.retryAfter;
      writeState(fs, pipelineDir, rest);
    }
    const entry = pickEntry(latest, repo);
    if (!entry) return finish('no-entry', `no usable entry for ${repo} in /code/latest`);
    wanted = entry.sha;
    if (entry.sha === head) return finish('current', 'the published sha is HEAD');
    if (state.refusedSha === entry.sha) return finish('skipped', 'dirty-or-diverged was reported for this sha; waiting for a new one');
    if (mode === 'dry-run') return finish('dry-run', `would pull ${entry.sha.slice(0, 8)}`);
    return finish('moved', `wok published ${entry.sha.slice(0, 8)}`, { entry });
  } catch (e) {
    return finish('error', String((e && e.message) || e).slice(0, 160));
  }
}

module.exports = { decideSync, pickEntry, readState, writeState, auditLine, STATE_FILE, LOG_FILE, NETWORK_COOLDOWN_MS };
