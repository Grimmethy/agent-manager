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
function buildRecordPackage({ record, nodeId, now = Date.now(), workLog }) {
  const copy = scrub(record && typeof record === 'object' ? record : {});
  for (const key of RECORD_PACKAGE_STRIP) delete copy[key];
  const pkg = { version: RECORD_PACKAGE_VERSION, kind: 'record', taskId: record ? record.id : undefined, nodeId, record: copy, builtAt: new Date(now).toISOString() };
  const handlerDetail = lastHandlerDetail(record);
  if (handlerDetail !== undefined) pkg.handlerDetail = handlerDetail;
  if (workLog !== undefined) attachWorkLog(pkg, record, workLog);
  return pkg;
}

// The time of the record's latest 'draft-started' history event (epoch ms), or null when there is none.
function draftStartedMs(record) {
  const history = record && Array.isArray(record.history) ? record.history : [];
  let latest = null;
  for (const h of history) {
    if (!h || typeof h !== 'object' || h.stage !== 'draft-started' || typeof h.at !== 'string') continue;
    const t = Date.parse(h.at);
    if (!Number.isNaN(t) && (latest === null || t > latest)) latest = t;
  }
  return latest;
}

// Adds pkg.workLog: the tiers at or after the latest draft-started (compared as parsed times), scrubbed, then size-fitted. Tiers left out are listed in
// pkg.workLogSkipped, a non-enumerable property so the package's JSON and shape are unchanged. The input workLog is never modified.
function attachWorkLog(pkg, record, workLog) {
  const log = workLog && typeof workLog === 'object' ? workLog : {};
  const tiers = Array.isArray(log.tiers) ? log.tiers : [];
  const cutoff = draftStartedMs(record);
  const skipped = [];
  const kept = [];
  for (const tier of tiers) {
    if (!tier || typeof tier !== 'object') { skipped.push({ at: undefined, reason: 'not a tier' }); continue; }
    if (!Array.isArray(tier.calls)) { skipped.push({ at: tier.at, reason: 'calls not a list' }); continue; }
    const t = typeof tier.at === 'string' ? Date.parse(tier.at) : NaN;
    if (Number.isNaN(t)) { skipped.push({ at: tier.at, reason: 'bad at' }); continue; }
    if (cutoff !== null && t < cutoff) { skipped.push({ at: tier.at, reason: 'older attempt' }); continue; }
    kept.push(tier);
  }
  Object.defineProperty(pkg, 'workLogSkipped', { value: skipped, enumerable: false });
  pkg.workLog = { taskId: log.taskId, tiers: scrub(kept).map((tier) => ({ ...tier, calls: tier.calls.map((c) => redactCallPreview(c)) })) };
  fitWorkLogToLimit(pkg, bodyLimit());
}

// Value-level redaction for the free text a tool result carries (resultPreview is a string, so key-based scrub() cannot see a secret in it): a
// 'token: value' / 'password=value' style pair keeps its key and loses its value, and a Bearer credential is replaced whole.
const SECRET_PAIR_RE = /((?:token|secret|password|passwd|api[_-]?key|authorization)["']?\s*[:=]\s*["']?)(?!Bearer\s)[^\s"',;}]+/gi;
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi;

function redactSecretText(text) {
  return text.replace(BEARER_RE, 'Bearer [redacted]').replace(SECRET_PAIR_RE, '$1[redacted]');
}

function redactCallPreview(call) {
  if (!call || typeof call !== 'object' || typeof call.resultPreview !== 'string') return call;
  return { ...call, resultPreview: redactSecretText(call.resultPreview) };
}

// MAX_BODY_BYTES lives in package-intake-server.js, which requires this module at load time, so it is read on use rather than at require.
function bodyLimit() {
  return require('./package-intake-server.js').MAX_BODY_BYTES;
}

// Size fit: while the package is over limit, drop the oldest call (by its tier's at, then its position) from the package copy. Each drop is listed in
// pkg.workLogSkipped with reason 'size'. pkg.workLog is removed only when no calls remain. The record itself is never shortened.
function fitWorkLogToLimit(pkg, limit) {
  if (!pkg || !pkg.workLog) return pkg;
  const size = () => Buffer.byteLength(JSON.stringify(pkg));
  if (size() <= limit) return pkg;
  const order = [];
  pkg.workLog.tiers.forEach((tier, ti) => {
    tier.calls.forEach((call, ci) => order.push({ tier, call, at: Date.parse(tier.at), ti, ci }));
  });
  order.sort((a, b) => a.at - b.at || a.ti - b.ti || a.ci - b.ci);
  let next = 0;
  while (size() > limit && next < order.length) {
    const { tier, call } = order[next];
    next += 1;
    tier.calls.splice(tier.calls.indexOf(call), 1);
    if (Array.isArray(pkg.workLogSkipped)) pkg.workLogSkipped.push({ at: tier.at, reason: 'size' });
  }
  if (pkg.workLog.tiers.every((t) => t.calls.length === 0)) delete pkg.workLog;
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
    if (!hasDraft(pkg.record)) return { ok: false, reason: 'record has no draft' };
    const rawDiff = pkg.record.rawDiff;
    const stopOk = isStopRecord(pkg.record) && (rawDiff === undefined || rawDiff === '');
    const noChanges = pkg.record.adhocResolution === 'no-changes-needed' && (rawDiff === undefined || rawDiff === '');
    const recorded = isRecordedResult(pkg.record);
    if (!stopOk && !noChanges && !recorded && (typeof rawDiff !== 'string' || (rawDiff === '' && !isDecomposeParent(pkg.record)))) return { ok: false, reason: 'record.rawDiff must be a non-empty string' };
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

module.exports = { PACKAGE_VERSION, RECORD_PACKAGE_VERSION, PACKAGE_STRIP, RECORD_PACKAGE_STRIP, SECRET_KEY_RE, SEND_TIMEOUT_MS, scrub, buildPackage, buildRecordPackage, fitWorkLogToLimit, isStopRecord, isRecordedResult, hasDraft, validatePackage, sendPackage, httpPost };
