'use strict';

// FF-49: the dev manager's five actions, each carried out through the dashboard route that already owns it.
// takeAction (src/manager-action.js) calls these. A route that refuses or fails returns { ok: false, reason }, which takeAction records.
// Nothing here calls /api/instances/<lane>/assign-task: that stops whatever the lane is running.

const http = require('http');
const { find: ownerFind, update: ownerUpdate } = require('./queue-owner');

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

function actionRoutes({ text, project, pipelineDir, request = defaultRequest, find: findRecord = ownerFind, update: updateRecord = ownerUpdate } = {}) {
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
    premium: async (task) => call(request, 'POST', `/api/task-anywhere/${enc(task.id)}/premium-priority`, { project, premium: true }),
    // Adds one entry to the record's history and keeps the old ones. false when the record is gone or cannot be written. Never throws.
    appendHistory(taskId, event, fields = {}) {
      try {
        const loc = findRecord(taskId, { pipelineDir });
        if (!loc) return false;
        const { by, action, reason, refusal, error } = fields;
        let detail = `${by}: ${action}: ${reason}`;
        const why = refusal || error;
        if (why) detail += `; ${why}`;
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
