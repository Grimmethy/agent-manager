'use strict';

// FF-49: the dev manager's five actions, each carried out through the dashboard route that already owns it.
// takeAction (src/manager-action.js) calls these. A route that refuses or fails returns { ok: false, reason }, which takeAction records.
// Nothing here calls /api/instances/<lane>/assign-task: that stops whatever the lane is running.

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { find: ownerFind, update: ownerUpdate } = require('./queue-owner');

// FF-47: the dedupe gate is a sibling repo's CLI. `check <json>` answers sighted (match, sighting already written) or file (no match); `filed <json>` records a filing.
const DEDUPE_TIMEOUT_MS = 20000;
function dedupeBin(env = process.env) {
  return env.DEDUPE_GATE_BIN || path.resolve(__dirname, '..', '..', 'agent-manager-pipeline-ops', 'bin', 'dedupe-gate.js');
}

// One `node <bin> <cmd> <json>` call; returns the parsed last stdout line. Throws on timeout, non-zero exit or unreadable output.
function defaultGate(bin, cmd, json) {
  if (process.env.NODE_TEST_CONTEXT) throw new Error('no dedupe-gate calls in a test run: pass gate');
  const out = execFileSync(process.execPath, [bin, cmd, json], { encoding: 'utf8', timeout: DEDUPE_TIMEOUT_MS });
  return JSON.parse(String(out).trim().split('\n').pop());
}

function defaultFileTask(input, opts) {
  return require('./queue-adhoc-task.js').queueAdhocTask(input, opts);
}

// The draft must carry every field the filing text needs. Returns a refusal reason, or null.
const FIX_TEXT_FIELDS = ['seen', 'cost', 'wanted', 'check', 'repo', 'title'];
function fixProblem(fix) {
  if (!fix || typeof fix !== 'object') return 'no fix draft (do.fix) given';
  const missing = FIX_TEXT_FIELDS.find((k) => typeof fix[k] !== 'string' || !fix[k].trim());
  if (missing) return `fix.${missing} is required`;
  if (!Array.isArray(fix.keys) || fix.keys.length < 2 || !fix.keys.every((k) => typeof k === 'string' && k.trim())) return 'fix.keys needs two or more phrases';
  return null;
}

// True when the draft's repo is the registered project's repo (same full path or same folder name).
function sameRepo(repo, projectRoot) {
  if (!projectRoot) return false;
  return path.resolve(repo) === path.resolve(projectRoot) || path.basename(repo) === path.basename(projectRoot);
}

// blocked: the critical task behind the fault, or null for a fault that holds nothing up.
function fixRawText(fix, blockedId) {
  const where = fix.where ? `WHERE: ${fix.where}\n` : '';
  return `Repo: ${fix.repo}.\nSEEN: ${fix.seen}\nCOST: ${fix.cost}\nWANTED: ${fix.wanted}\nCHECK: ${fix.check}\n${where}`
    + (blockedId ? `BLOCKS: ${blockedId}, a critical task stalled behind this fault.` : 'BLOCKS: nothing.');
}

function defaultProjects() {
  // active {}: every project, also the one this lane runs in. By default that one is left out, and a fix for it was refused as 'no registered queue owns repo' (2026-12-28).
  return require('./pool-projects.js').registeredProjects({ active: {} });
}

// FF-47: the queue that owns fix.repo. The stalled task's own repo uses its own pipeline; any other repo uses the registered project whose label, repoRoot or folder name is fix.repo. Null when nobody owns it. Looked up before any search.
function ownerQueueFor(repo, { project, pipelineDir, projects }) {
  if (pipelineDir && sameRepo(repo, project)) return { pipelineDir, domainsPath: path.join(pipelineDir, 'task-domains.json') };
  let list;
  try { list = projects() || []; } catch { return null; }
  const hit = list.find((e) => e && e.pipelineDir && e.domainsPath && (e.label === repo || e.repoRoot === repo || (e.repoRoot && path.basename(e.repoRoot) === repo)));
  return hit ? { pipelineDir: hit.pipelineDir, domainsPath: hit.domainsPath } : null;
}

const DASHBOARD_HOST = 'localhost';
const REQUEST_TIMEOUT_MS = 60000;

function dashboardPort(env = process.env) {
  return Number(env.AGENT_MANAGER_DASHBOARD_PORT) || 7420;
}

// Same transport as httpRequest in src/chat-branch-verdict.js (not exported there). Resolves { status, json }; rejects on connection error or timeout.
function httpRequest(method, pathAndQuery, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: DASHBOARD_HOST,
      port: dashboardPort(),
      path: pathAndQuery,
      method,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
      timeout: REQUEST_TIMEOUT_MS,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`timed out after ${REQUEST_TIMEOUT_MS / 1000}s`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// The default transport. In a test run it throws, so a test that does not pass request fails loudly.
function defaultRequest(method, pathAndQuery, body) {
  if (process.env.NODE_TEST_CONTEXT) throw new Error('no dashboard calls in a test run: pass request');
  return httpRequest(method, pathAndQuery, body);
}

// One dashboard call -> { ok: true } or { ok: false, reason }. Never throws.
async function call(request, method, pathAndQuery, payload) {
  let res;
  try {
    res = await request(method, pathAndQuery, payload);
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  const json = res && res.json && typeof res.json === 'object' ? res.json : null;
  if (res && res.status === 200 && !(json && json.ok === false)) return { ok: true };
  const reason = (json && (json.error || json.description)) || `HTTP ${res && res.status}`;
  return { ok: false, reason: String(reason) };
}

function actionRoutes({ text, project, pipelineDir, request = defaultRequest, find: findRecord = ownerFind, update: updateRecord = ownerUpdate, fix, gate = defaultGate, fileTask = defaultFileTask, ownerQueue, projects = defaultProjects } = {}) {
  const enc = encodeURIComponent;
  const hasText = typeof text === 'string' && text.trim() !== '';
  const noText = { ok: false, reason: 'no text to send' };
  const pin = (task, { reason } = {}) => call(request, 'POST', '/api/work-queue/pin', { id: task.id, number: 1, note: reason });
  // The record's folder at the moment of acting; null when the record is not found.
  const folderOf = (taskId) => {
    const loc = findRecord(taskId, { pipelineDir });
    return loc ? loc.state : null;
  };
  // The task moved on: send nothing and return the unsent text with the folder it is now in.
  const movedOn = (folder) => ({ ok: false, movedOn: true, folder, reason: `the task is now in ${folder}`, text });
  const sendAnswer = (task) => call(request, 'POST', `/api/task/needs-clarification/${enc(task.id)}/answer`, { project, answer: text });
  const sendRequeue = (task, reason) => call(request, 'POST', `/api/task/blocked/${enc(task.id)}/requeue`, { project, feedback: text, causeFixed: reason });

  // FF-47: files one premium, red friction task for a fault behind the stalled task. The gate searches first: a match gets a sighting and no second filing.
  // A search that does not answer (or no owning queue) files nothing and returns the draft, so the question goes up with it. Never throws.
  // blocking false: the fault holds nothing up, so the task is filed without premium, red or a blocks link.
  const fileFix = async (task, { by, blocking = true } = {}) => {
    const problem = fixProblem(fix);
    if (problem) return { ok: false, reason: problem, draft: fix || null };
    // The owner is looked up BEFORE the search, so a repo nobody owns leaves no sighting.
    const queue = ownerQueue || ownerQueueFor(fix.repo, { project, pipelineDir, projects });
    if (!queue || !queue.domainsPath || !fs.existsSync(queue.domainsPath)) {
      return { ok: false, reason: `no registered queue owns repo ${fix.repo}; nothing filed`, draft: fix };
    }
    const bin = dedupeBin();
    const payload = { kind: 'workaround', where: fix.where || '', repo: fix.repo, keys: fix.keys, title: fix.title, whatSeen: fix.seen, by, blocksWork: blocking };
    const noAnswer = (why) => ({ ok: false, reason: `dedupe search did not answer (${why}); nothing filed`, draft: fix });
    let answer;
    try {
      answer = gate(bin, 'check', JSON.stringify(payload));
    } catch (err) {
      return noAnswer(err.message);
    }
    if (!answer || typeof answer !== 'object' || answer.error) return noAnswer((answer && answer.error) || 'unreadable output');
    if (answer.action === 'sighted' && answer.taskId) return { ok: true, sighted: answer.taskId };
    if (answer.action !== 'file' || typeof answer.fingerprint !== 'string') return noAnswer(`unexpected answer ${JSON.stringify(answer.action)}`);

    let record;
    try {
      ({ record } = fileTask({
        title: fix.title,
        promptContext: { rawText: fixRawText(fix, blocking ? task.id : null) },
        domain: 'adhoc',
        kind: 'friction',
        ...(blocking ? { blocks: [task.id], severity: 'red', premiumPriority: true, premiumSetBy: 'source' } : {}),
      }, queue));
    } catch (err) {
      return { ok: false, reason: `not filed: ${err.message}`, draft: fix };
    }
    try {
      gate(bin, 'filed', JSON.stringify({ ...payload, fingerprint: answer.fingerprint, taskId: record.id }));
    } catch (err) {
      return { ok: true, taskId: record.id, recordNote: `dedupe-gate did not record the filing: ${err.message}` };
    }
    return { ok: true, taskId: record.id };
  };

  return {
    answer: async (task) => {
      if (!hasText) return noText;
      const folder = folderOf(task.id);
      if (folder !== null && folder !== 'needs-clarification') return movedOn(folder);
      return sendAnswer(task);
    },
    correction: async (task, { reason } = {}) => {
      if (!hasText) return noText;
      const folder = folderOf(task.id);
      if (folder === 'needs-clarification') return sendAnswer(task);
      if (folder !== null && folder !== 'blocked') return movedOn(folder);
      return sendRequeue(task, reason);
    },
    pin,
    'give-to-idle-lane': pin,
    'file-fix': fileFix,
    premium: async (task) => call(request, 'POST', `/api/task-anywhere/${enc(task.id)}/premium-priority`, { project, premium: true }),
    // Rewrites the task's text and acceptance list through the dashboard amend route. The route refuses a new acceptance list without acceptanceReason, so the reason goes in both fields; the dropped list is never sent.
    rewrite: async (task, { reason, rawText, acceptanceCriteria } = {}) => {
      const folder = folderOf(task.id);
      if (folder === null) return { ok: false, reason: `no record for ${task.id}` };
      return call(request, 'POST', `/api/task/${folder}/${enc(task.id)}/amend`, { project, reason, rawText, acceptanceCriteria, acceptanceReason: reason, causeFixed: reason });
    },
    // Adds one entry to the record's history and keeps the old ones. false when the record is gone or cannot be written. Never throws.
    appendHistory(taskId, event, fields = {}) {
      try {
        const loc = findRecord(taskId, { pipelineDir });
        if (!loc) return false;
        const { by, action, reason, refusal, error, old } = fields;
        let detail = `${by}: ${action}: ${reason}`;
        const why = refusal || error;
        if (why) detail += `; ${why}`;
        if (old !== undefined) detail += `; old: ${JSON.stringify(old)}`;
        const entry = { stage: event, at: new Date().toISOString(), detail };
        const history = (Array.isArray(loc.data.history) ? loc.data.history : []).concat(entry);
        const out = updateRecord(taskId, { history }, { pipelineDir });
        return Boolean(out && out.updated);
      } catch {
        return false;
      }
    },
  };
}

module.exports = { actionRoutes };
