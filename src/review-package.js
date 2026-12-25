'use strict';

// Review package (multi-node plan, piece 4d): what a node sends back to wok when it has finished a lent task: {version:1, taskId, nodeId, branch, sha,
// record, builtAt}. Version 2 (the record package, piece 7a) is {version:2, kind:'record', taskId, nodeId, record, builtAt}: the node stopped after the
// draft and ships the drafted record itself, which carries the diff (rawDiff), so there is no branch or sha; wok files it in its own queue/review/. The record is copied WITHOUT the votes and history (they belong to the pipeline that produced them) and without any key that looks
// like a secret, at any depth, so a package never carries a token or a password. A package never contains live client data: the record is the task, and
// the work is the branch the relay (piece 4f) moves.
//
// buildPackage and validatePackage are pure; sendPackage POSTs to wok's package intake (piece 4e) with the node's token read from a file.

const fs = require('fs');
const http = require('http');
const https = require('https');

const PACKAGE_VERSION = 1;
const RECORD_PACKAGE_VERSION = 2;
const PACKAGE_STRIP = ['localVotes', 'history'];
const RECORD_PACKAGE_STRIP = [...PACKAGE_STRIP, 'leasedTo'];
const SECRET_KEY_RE = /token|secret|password/i;
const SEND_TIMEOUT_MS = 15000;
const SHA_RE = /^[0-9a-f]{40}$/;
const REPLY_CAP = 300;

// A decompose parent (the node split the task): no diff of its own, its work is the sub-task proposals, each with a title and a rawText.
function isDecomposeParent(record) {
  const subs = record.subTaskProposals;
  return record.adhocResolution === 'decompose' && Array.isArray(subs) && subs.length > 0 &&
    subs.every((p) => !!p && typeof p === 'object' && typeof p.title === 'string' && !!p.title && typeof p.rawText === 'string' && !!p.rawText);
}

// A stop record (the node stopped on an open question): needsClarification is a plain object with a non-empty string reason. It carries no diff.
function isStopRecord(record) {
  if (!record || typeof record !== 'object') return false;
  const nc = record.needsClarification;
  return !!nc && typeof nc === 'object' && !Array.isArray(nc) && typeof nc.reason === 'string' && nc.reason !== '';
}

// A question-only stop (the node stopped before any draft, with an open question):
// needsClarification is an object with a non-blank reason and at least one non-blank question.
// Carries no draft, no rawDiff. Accepts openQuestions as a string, an array of strings, or an
// array of objects with a .question field; also accepts a bare nc.question string.
function isQuestionOnlyStop(record) {
  if (!record || typeof record !== 'object') return false;
  const nc = record.needsClarification;
  if (!nc || typeof nc !== 'object' || Array.isArray(nc)) return false;
  if (typeof nc.reason !== 'string' || nc.reason.trim() === '') return false;
  const questions = nc.openQuestions || nc.question || [];
  const list = Array.isArray(questions) ? questions : [questions];
  return list.some((q) => {
    if (!q) return false;
    const text = typeof q.question === 'string' ? q.question : (typeof q === 'string' ? q : null);
    return !!text && text.trim().length > 0;
  });
}

// A recorded result: terminalDisposition 'recorded' and no rawDiff (no diff to review, the outcome was recorded).
function isRecordedResult(record) {
  if (!record || typeof record !== 'object') return false;
  return record.terminalDisposition === 'recorded' && (record.rawDiff === undefined || record.rawDiff === null || record.rawDiff === '');
}

// True when the record carries a draft: an implementResponse, a non-empty rawDiff, an adhocResolution, or it is a stop record or decompose parent.
function hasDraft(record) {
  if (!record || typeof record !== 'object') return false;
  return !!record.implementResponse || (typeof record.rawDiff === 'string' && record.rawDiff !== '') || !!record.adhocResolution ||
    isStopRecord(record) || isDecomposeParent(record) || isRecordedResult(record);
}

// Deep copy of value without the secret-looking keys (at every depth, inside arrays too).
function scrub(value) {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (!SECRET_KEY_RE.test(k)) out[k] = scrub(v);
    }
    return out;
  }
  return value;
}

function buildPackage({ record, nodeId, branch, sha, now = Date.now() }) {
  const copy = scrub(record && typeof record === 'object' ? record : {});
  for (const key of PACKAGE_STRIP) delete copy[key];
  return { version: PACKAGE_VERSION, taskId: record ? record.id : undefined, nodeId, branch, sha, record: copy, builtAt: new Date(now).toISOString() };
}

// Version 2: the drafted record as the package. Same scrubbing as buildPackage, and the lease stamp goes too (the record leaves the node's lease behind).
function buildRecordPackage({ record, nodeId, now = Date.now() }) {
  const copy = scrub(record && typeof record === 'object' ? record : {});
  for (const key of RECORD_PACKAGE_STRIP) delete copy[key];
  const pkg = { version: RECORD_PACKAGE_VERSION, kind: 'record', taskId: record ? record.id : undefined, nodeId, record: copy, builtAt: new Date(now).toISOString() };
  const handlerDetail = lastHandlerDetail(record);
  if (handlerDetail !== undefined) pkg.handlerDetail = handlerDetail;
  return pkg;
}

// The handler's last history detail (a string), read before the history is stripped; undefined when there is none.
function lastHandlerDetail(record) {
  const history = record && Array.isArray(record.history) ? record.history : [];
  const last = history[history.length - 1];
  return last && typeof last === 'object' && typeof last.detail === 'string' ? scrub(last.detail) : undefined;
}

function validatePackage(pkg) {
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return { ok: false, reason: 'package must be an object' };
  if (pkg.version !== PACKAGE_VERSION && pkg.version !== RECORD_PACKAGE_VERSION) return { ok: false, reason: 'unsupported version' };
  if (!pkg.record || typeof pkg.record !== 'object' || Array.isArray(pkg.record)) return { ok: false, reason: 'record must be an object' };
  if (typeof pkg.taskId !== 'string' || !pkg.taskId || pkg.taskId !== pkg.record.id) return { ok: false, reason: 'taskId must equal record.id' };
  if (typeof pkg.nodeId !== 'string' || !pkg.nodeId) return { ok: false, reason: 'nodeId is missing' };
  if (pkg.version === RECORD_PACKAGE_VERSION) {
    if (pkg.kind !== 'record') return { ok: false, reason: "kind must be 'record'" };
    if (!hasDraft(pkg.record) && !isQuestionOnlyStop(pkg.record)) return { ok: false, reason: 'no-draft-no-question' };
    const rawDiff = pkg.record.rawDiff;
    const stopOk = isStopRecord(pkg.record) && (rawDiff === undefined || rawDiff === '');
    const questionStopOk = isQuestionOnlyStop(pkg.record) && (rawDiff === undefined || rawDiff === '');
    const noChanges = pkg.record.adhocResolution === 'no-changes-needed' && (rawDiff === undefined || rawDiff === '');
    const recorded = isRecordedResult(pkg.record);
    if (!stopOk && !questionStopOk && !noChanges && !recorded && (typeof rawDiff !== 'string' || (rawDiff === '' && !isDecomposeParent(pkg.record)))) return { ok: false, reason: 'record.rawDiff must be a non-empty string' };
    return { ok: true, reason: '' };
  }
  if (typeof pkg.sha !== 'string' || !SHA_RE.test(pkg.sha)) return { ok: false, reason: 'sha must be 40 hex characters' };
  if (typeof pkg.branch !== 'string' || !pkg.branch.startsWith('agent/')) return { ok: false, reason: 'branch must start with agent/' };
  return { ok: true, reason: '' };
}

// Default transport: one POST, resolves {status}; rejects on a network error or a timeout.
function httpPost(url, headers, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const lib = target.protocol === 'https:' ? https : http;
    const req = lib.request(target, { method: 'POST', headers: { ...headers, 'Content-Length': Buffer.byteLength(body) }, timeout: timeoutMs }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (text.length < REPLY_CAP) text = (text + chunk).slice(0, REPLY_CAP); });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

// POSTs the package with the node's token (read from tokenFile). Never throws: {ok, status} where status is 0 when nothing was sent or answered.
async function sendPackage(pkg, { url, tokenFile, post = httpPost } = {}) {
  let token = '';
  try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch (e) { token = ''; }
  if (!token) return { ok: false, status: 0, body: '' };
  try {
    const res = await post(url, { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, JSON.stringify(pkg), SEND_TIMEOUT_MS);
    const status = Number(res && res.status) || 0;
    const body = res && typeof res.body === 'string' ? res.body.slice(0, REPLY_CAP) : '';
    return { ok: status >= 200 && status < 300, status, body };
  } catch (e) {
    return { ok: false, status: 0, body: '' };
  }
}

module.exports = { PACKAGE_VERSION, RECORD_PACKAGE_VERSION, PACKAGE_STRIP, RECORD_PACKAGE_STRIP, SECRET_KEY_RE, SEND_TIMEOUT_MS, scrub, buildPackage, buildRecordPackage, isStopRecord, isRecordedResult, hasDraft, validatePackage, sendPackage, httpPost };
