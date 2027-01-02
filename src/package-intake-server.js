'use strict';

// Package intake (multi-node plan, piece 4e): the endpoint on wok where a node posts the review package of a task it finished (src/review-package.js).
// Separate from the dashboard on purpose, like src/node-registry-server.js: a node holds only its own token, and this endpoint can only store a package.
//
//   POST /package   Authorization: Bearer <that node's token>, JSON = a review package (version 1, taskId, nodeId, branch, sha, record, builtAt)
//                   -> 200 {ok: true, taskId}
//                   A version 2 package (the drafted record, no branch) also REPLACES the leased original in queue/pending or queue/adhoc: the node's record
//                   (leasedTo removed, fromNode set, status needs-review) is written to queue/review/ under the original file name and the original is deleted.
//                   A version 2 STOP record (isStopRecord in src/review-package.js: the node stopped on an open question, no diff) goes to queue/needs-clarification/
//                   instead, without a needs-review status, with a node-stop-received history entry; the lease is returned and then marked with the event 'blocked'.
//   400 bad or oversized (over 4 MB) body, a package that validatePackage refuses, or a task id that is not /^[A-Za-z0-9._-]{1,200}$/;
//   401 missing or wrong token (the node id comes from the package; unknown and wrong give the same answer);
//   403 the request does not come from the address the node was registered with; 404 any other path; 405 any other method on /package;
//   409 the task has no lease, or its lease belongs to another node, or (version 2) there is no original record to replace (nothing is stored then).
//
//   GET /code/latest  Authorization: Bearer <that node's token>, X-Node-Id: <the node id> (a GET has no body to carry it)
//                   -> 200 the JSON array in latest.json of the code publish directory (AGENT_MANAGER_CODE_PUBLISH_DIR, default <pipeline dir>/code-publish);
//                   503 {error: 'nothing published'} when the file is missing, unparsable or not an array. Read-only, no timer: a node asks, wok never pushes.
//                   401 missing or wrong token or node id (unknown and wrong give the same answer); 403 wrong address (as for POST /package);
//                   405 any other method on /code/latest.
//
//   GET /code/<name>.bundle  the same two headers and the same 401 and 403 checks. Streams the bundle file named <name>.bundle from the code publish directory
//                   (Content-Type application/octet-stream, Content-Length from fs.stat) only when that exact name is the `bundle` of an entry in the current
//                   latest.json; 404 for any other name, a name outside letters, digits, dot, underscore and dash (1 to 200 characters, ending in .bundle),
//                   an unlisted or missing file, and any traversal; 405 for another method on such a name; 500 when the file cannot be read before the headers go out.
//                   Every other path is 404.
//
// The package is written atomically to <AGENT_MANAGER_PIPELINE_DIR>/queue/node-packages/<taskId>.json (a resend replaces it), the lease is ended with
// returnLease() (src/lease-ledger.js) and one summary-level notification (src/notify.js, key node-package:<taskId>) is sent; the notice is best effort.
// Settings: AGENT_MANAGER_PIPELINE_DIR, AGENT_MANAGER_PACKAGE_BIND (default 127.0.0.1), AGENT_MANAGER_PACKAGE_PORT (default 7473),
// AGENT_MANAGER_NODES_DIR (the registry, as in docs/agents/nodes.md). Run: node src/package-intake-server.js

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { verifyToken, loadNodes, reviewCapableMode } = require('./node-registry.js');
const { validatePackage, RECORD_PACKAGE_VERSION, isStopRecord, isRecordedResult, scrub } = require('./review-package.js');
const { findRecordFile } = require('./lend-task.js');
const { leaseFor, returnLease, recordEvent } = require('./lease-ledger.js');
const { hasLiveDispatchClaim } = require('./dispatch-hold.js');
const { removeTaskFromQueue } = require('../scripts/dispatch-cleanup.js');
const { writeJsonAtomicSync } = require('./atomic-write.js');
const { notify } = require('./notify.js');
const { normalizeIp, bearer, TASK_ID_RE } = require('./node-intake-server.js');
const { resolveNodePipelineDirs } = require('./node-pipeline-dirs.js');
const { storeNodeReview } = require('./node-review-ledger.js');
const { duplicateGate } = require('./local-tool-task-tools.js');
const { queueAdhocTask } = require('./queue-adhoc-task.js');
const { mergeNodeWorkLog } = require('./work-log.js');
const { adoptUndeliverable, validateNotice } = require('./draft-adoption.js');

const MAX_BODY_BYTES = 4 * 1024 * 1024;

const BUNDLE_NAME_RE = /^[A-Za-z0-9._-]{1,200}$/;

function publishDir(env, pipelineDir) {
  return String(env.AGENT_MANAGER_CODE_PUBLISH_DIR || '').trim() || path.join(pipelineDir, 'code-publish');
}

// The list published for the nodes: latest.json in the code publish directory, or null when there is none to serve.
function readPublished(env, pipelineDir) {
  const dir = publishDir(env, pipelineDir);
  try {
    const list = JSON.parse(fs.readFileSync(path.join(dir, 'latest.json'), 'utf8'));
    return Array.isArray(list) ? list : null;
  } catch (e) {
    return null;
  }
}

// Streams one listed bundle: a missing or non-regular file is a 404, a read error before the headers go out is a 500, one after them ends the connection.
function streamBundle(res, file) {
  let size;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return send(res, 404, { ok: false, error: 'not found' });
    size = stat.size;
  } catch (e) {
    return send(res, 404, { ok: false, error: 'not found' });
  }
  const stream = fs.createReadStream(file);
  stream.once('open', () => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': size });
    stream.pipe(res);
  });
  stream.once('error', () => {
    if (res.headersSent) return res.destroy();
    return send(res, 500, { ok: false, error: 'could not read the bundle' });
  });
  return undefined;
}

function send(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...extraHeaders });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      if (tooLarge) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) { tooLarge = true; reject(Object.assign(new Error('body too large'), { status: 400 })); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// Why a package is refused before auth-independent storage, or '' when it is fine (shape and a task id that is safe as a file name).
function refusal(pkg) {
  const v = validatePackage(pkg);
  if (!v.ok) return v.reason;
  if (!TASK_ID_RE.test(pkg.taskId)) return 'task id is not valid';
  return '';
}

function storePackage(pipelineDir, pkg) {
  const dir = path.join(pipelineDir, 'queue', 'node-packages');
  fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomicSync(path.join(dir, `${pkg.taskId}.json`), pkg);
}

// The leased original on wok (queue/pending or queue/adhoc, the file named after the task id), or null when it is missing or is not that task's record.
// extraDirs are the other pipelines the registry hands tasks out of (nodePipelineDirs, the shared resolver): the original may sit in any of them, the draft always lands in pipelineDir's queue/review.
function findOriginal(pipelineDir, taskId, extraDirs = []) {
  for (const dir of [pipelineDir, ...extraDirs]) {
    const file = findRecordFile(dir, taskId);
    if (!file) continue;
    try {
      if (JSON.parse(fs.readFileSync(file, 'utf8')).id === taskId) return file;
    } catch (e) { /* an unreadable record is not the original: try the next pipeline */ }
  }
  return null;
}

// The original of an undeliverable notice can sit in any queue folder, and its folder, not record.status, says where it stands (a parked record often still says
// "pending"). Live folders are read first; drafting/ holds one folder per worker. queue/done/_archived/<month>/ counts as done; the other done/ subfolders
// (denied or superseded work) keep their own name, so nothing is adopted from them.
const ADOPTION_QUEUES = ['pending', 'adhoc', 'drafting', 'review', 'approved', 'awaiting-confirm', 'coordinating', 'research', 'needs-clarification', 'blocked', 'done'];

function subDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (e) {
    return [];
  }
}

function adoptionFolders(queueDir) {
  const folders = [];
  for (const name of ADOPTION_QUEUES) {
    const dir = path.join(queueDir, name);
    folders.push([name, dir]);
    if (name === 'drafting') for (const sub of subDirs(dir)) folders.push([name, path.join(dir, sub)]);
    if (name !== 'done') continue;
    for (const sub of subDirs(dir)) {
      if (sub !== '_archived') folders.push([sub, path.join(dir, sub)]);
      else for (const month of subDirs(path.join(dir, sub))) folders.push(['done', path.join(dir, sub, month)]);
    }
  }
  return folders;
}

function findAdoptionOriginal(pipelineDir, taskId, extraDirs = []) {
  for (const root of [pipelineDir, ...extraDirs]) {
    for (const [status, dir] of adoptionFolders(path.join(root, 'queue'))) {
      const file = path.join(dir, `${taskId}.json`);
      try {
        if (JSON.parse(fs.readFileSync(file, 'utf8')).id === taskId) return { file, status, pipelineDir: root };
      } catch (e) { /* not in this folder, or unreadable: not the original */ }
    }
  }
  return null;
}

// The pipeline an original record sits in: <pipeline>/queue/<sub>/<name>.json. The draft is filed in THAT pipeline, so a task of another project (grillbot, cloud-providers, pipeline-ops) is reviewed and
// applied where it belongs, not in the intake server's own pipeline. Falls back to the given pipeline when the path does not have that shape.
function pipelineOfOriginal(originalFile, fallback) {
  const queueDir = path.dirname(path.dirname(originalFile));
  return path.basename(queueDir) === 'queue' ? path.dirname(queueDir) : fallback;
}

// The pipelines the original record may sit in: the same resolver the claim side lends from (src/node-pipeline-dirs.js), so an unset list means every
// registered project, the word all means every registered project, and a receive can never refuse a task the claim could lend.
function nodePipelineDirs(env) {
  return resolveNodePipelineDirs({ env, registryPath: String(env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH || '').trim() || undefined });
}

// Files the node's drafted record in wok's queue/review/ under the original's file name, then removes the original (write first, so a crash never loses the task).
// A STOP record (isStopRecord: the node stopped on an open question, no diff) is filed in queue/needs-clarification/ instead, keeps its needsClarification and
// adhocResolution, gets no needs-review status and a node-stop-received history entry naming the node and the reason.
function replaceWithDraft(pipelineDir, originalFile, pkg, atMs) {
  if (isRecordedResult(pkg.record)) {
    // A recorded result (terminalDisposition 'recorded', no diff): nothing to review, so it closes in queue/done/ with the handler's detail as its history line.
    const closed = { ...pkg.record, fromNode: pkg.nodeId };
    delete closed.leasedTo;
    const detail = typeof pkg.handlerDetail === 'string' ? pkg.handlerDetail : `recorded on ${pkg.nodeId}`;
    closed.history = [...(Array.isArray(closed.history) ? closed.history : []), { stage: 'node-result-recorded', at: new Date(atMs).toISOString(), detail }];
    const doneDir = path.join(pipelineDir, 'queue', 'done');
    fs.mkdirSync(doneDir, { recursive: true });
    writeJsonAtomicSync(path.join(doneDir, path.basename(originalFile)), closed);
    fs.unlinkSync(originalFile);
    return;
  }
  const stop = isStopRecord(pkg.record);
  const draft = stop ? { ...pkg.record, fromNode: pkg.nodeId } : { ...pkg.record, fromNode: pkg.nodeId, status: 'needs-review' };
  delete draft.leasedTo;
  const at = new Date(atMs).toISOString();
  // A draft's work log is merged BEFORE the review write, so the reviewer never sees a draft without its log. A failure leaves the draft stored and says why in its history line.
  const logFailure = !stop && pkg.workLog !== undefined ? storeDraftWorkLog(pipelineDir, pkg, at) : '';
  const entry = stop
    ? { stage: 'node-stop-received', at, detail: `stopped on ${pkg.nodeId}: ${pkg.record.needsClarification.reason}` }
    : { stage: 'node-draft-received', at, detail: `drafted on ${pkg.nodeId}${logFailure ? `; work log not stored: ${logFailure}` : ''}` };
  draft.history = [...(Array.isArray(draft.history) ? draft.history : []), entry];
  const dir = path.join(pipelineDir, 'queue', stop ? 'needs-clarification' : 'review');
  fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomicSync(path.join(dir, path.basename(originalFile)), draft);
  fs.unlinkSync(originalFile);
}

// Merges a draft's work log into the pipeline under the task's id, tagged with the node and the draft's receive time (so it counts as the current attempt).
// Returns '' when it is stored, or the reason it is not: a log for another task, a refusal from mergeNodeWorkLog, or a throw.
function storeDraftWorkLog(pipelineDir, pkg, at) {
  const log = pkg.workLog;
  if (log && typeof log === 'object' && log.taskId !== undefined && log.taskId !== pkg.taskId) return 'it is for another task';
  try {
    const result = mergeNodeWorkLog(pkg.taskId, scrub(log), pkg.nodeId, at, pipelineDir);
    return result && result.ok === true ? '' : String((result && result.reason) || 'not merged');
  } catch (e) {
    return String((e && e.message) || e);
  }
}

// Compute sha256 of a string or buffer, returning the hex digest.
function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

// Parse `+++ b/<path>` lines from a unified diff to find touched files.
function parseTouchedFiles(rawDiff) {
  if (typeof rawDiff !== 'string') return [];
  const seen = new Set();
  const out = [];
  for (const line of rawDiff.split('\n')) {
    const m = /^\+\+\+ b\/([^\s]+)/.exec(line);
    if (m && !seen.has(m[1])) { seen.add(m[1]); out.push(m[1]); }
  }
  return out;
}

// Validate the shape of a node review payload: taskId (string), diffSha (hex 64), claims (object), and derivedFacts (object).
function validateNodeReview(nodeReview) {
  if (!nodeReview || typeof nodeReview !== 'object') return 'nodeReview is not an object';
  if (typeof nodeReview.taskId !== 'string' || nodeReview.taskId.length === 0) return 'nodeReview.taskId must be a non-empty string';
  if (typeof nodeReview.diffSha !== 'string' || !/^[0-9a-f]{64}$/.test(nodeReview.diffSha)) return 'nodeReview.diffSha must be a 64-char hex string';
  if (!nodeReview.claims || typeof nodeReview.claims !== 'object') return 'nodeReview.claims must be an object';
  if (!['approved', 'rejected'].includes(nodeReview.claims.verdict)) return 'nodeReview.claims.verdict must be approved or rejected';
  if (!nodeReview.derivedFacts || typeof nodeReview.derivedFacts !== 'object') return 'nodeReview.derivedFacts must be an object';
  return '';
}

// Build the review prompt string from derived facts. The prompt is what a reviewer reads; it must contain no votes, no reasons, and no verification text (blindness).
function buildReviewPrompt(taskId, touchedFiles, hasTests, codeSha, baseSha, diffSha) {
  const parts = [`Task ${taskId}`];
  if (touchedFiles && touchedFiles.length) parts.push(`touched: ${touchedFiles.join(', ')}`);
  if (hasTests) parts.push('covering tests present');
  else parts.push('no covering tests detected');
  if (codeSha) parts.push(`code sha: ${codeSha}`);
  if (baseSha) parts.push(`base sha: ${baseSha}`);
  parts.push(`diff sha: ${diffSha}`);
  return parts.join('; ') + '.';
}

// Check whether a git object exists via `git cat-file -e`. Returns true only on success (exit 0).
function gitObjectExists(gitDir, sha) {
  if (!sha || typeof sha !== 'string') return false;
  try {
    const { execFileSync } = require('child_process');
    execFileSync('git', ['cat-file', '-e', sha], { cwd: gitDir, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// Take a shadow node review: strip it from the package, validate, compute derived facts, and store on the ledger.
// Returns { ok: true, prompt } on success or { ok: false, reason } on failure.
function takeShadowReview(pipelineDir, pkg) {
  const record = pkg && pkg.record;
  const rawDiff = record && typeof record.rawDiff === 'string' ? record.rawDiff : '';
  const diffSha = sha256Hex(rawDiff);
  const nodeReview = pkg.nodeReview;
  const shapeErr = validateNodeReview(nodeReview);
  if (shapeErr) {
    console.error(`package-intake: node review shape invalid: ${shapeErr}`);
    return { ok: false, reason: shapeErr };
  }
  if (nodeReview.diffSha !== diffSha) {
    console.error(`package-intake: node review diffSha mismatch (got ${nodeReview.diffSha}, expected ${diffSha})`);
    return { ok: false, reason: 'diffSha mismatch' };
  }
  // Strip nodeReview from the package so it never lands in the stored record.
  delete pkg.nodeReview;
  // Compute derived facts.
  const touchedFiles = parseTouchedFiles(rawDiff);
  const codeSha = record && typeof record.codeSha === 'string' ? record.codeSha : null;
  const baseSha = record && typeof record.baseSha === 'string' ? record.baseSha : null;
  const hasTests = Array.isArray(touchedFiles) && touchedFiles.some((f) => /(^|\/)test[^/]*\.test\.(js|ts|py|mjs)$/.test(f));
  const claims = nodeReview.claims || {};
  const derivedFacts = { touchedFiles, hasTests, codeSha, baseSha };
  const stored = storeNodeReview(pipelineDir, pkg.taskId, { verdict: claims.verdict, claims, derivedFacts, diffSha, submittedAt: new Date().toISOString() });
  if (!stored) return { ok: false, reason: 'storeNodeReview failed' };
  const prompt = buildReviewPrompt(pkg.taskId, touchedFiles, hasTests, codeSha, baseSha, diffSha);
  return { ok: true, prompt };
}

// A filing (kind 'filing', POST /package): a node asks the primary to queue a task it found. It needs a non-empty title (400). A duplicate of an existing task
// (duplicateGate on the primary's own pipeline) answers 200 with the matched id and queues nothing. Otherwise queueAdhocTask writes the task (premium priority
// inherited from the record's premiumSetBy, when set) and answers 200 with its id. A filing never touches the lease, the node-packages store or the review queue.
// The id of a live task (queue/adhoc or queue/pending) whose title equals this filing's title, ignoring case and surrounding space, or null.
// duplicateGate scores the title and the id, so a same-title filing can score under its threshold; this exact-title check closes that gap.
function sameTitleTask(pipelineDir, title) {
  const wanted = title.trim().toLowerCase();
  for (const sub of ['adhoc', 'pending']) {
    const dir = path.join(pipelineDir, 'queue', sub);
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        if (typeof data.title === 'string' && typeof data.id === 'string' && data.title.trim().toLowerCase() === wanted) return data.id;
      } catch { /* an unreadable file is not a match */ }
    }
  }
  return null;
}

function fileFiling(res, pkg, pipelineDir, env) {
  const title = typeof pkg.title === 'string' ? pkg.title.trim() : '';
  if (!title) return send(res, 400, { ok: false, error: 'a filing needs a non-empty title' });
  const description = typeof pkg.description === 'string' ? pkg.description : '';
  const premiumSetBy = pkg.record && typeof pkg.record.premiumSetBy === 'string' ? pkg.record.premiumSetBy : undefined;
  let dismissed = null;
  const sameTitle = sameTitleTask(pipelineDir, title);
  if (sameTitle) dismissed = { dismissedAsDuplicateOf: sameTitle };
  else try { dismissed = duplicateGate(pipelineDir, title, description); } catch (e) { console.warn(`package-intake: duplicate gate failed, queueing anyway: ${e.message}`); }
  if (dismissed) return send(res, 200, { ok: true, taskId: dismissed.dismissedAsDuplicateOf, dismissedAsDuplicateOf: dismissed.dismissedAsDuplicateOf });
  try {
    const { record } = queueAdhocTask(
      { title, promptContext: { rawText: description, raisedFrom: `node:${pkg.nodeId}` }, premiumPriority: Boolean(premiumSetBy), premiumSetBy },
      { pipelineDir, domainsPath: String(env.AGENT_MANAGER_DOMAINS_PATH || '').trim() || path.join(pipelineDir, 'task-domains.json') },
    );
    return send(res, 200, { ok: true, taskId: record.id });
  } catch (e) {
    return send(res, 500, { ok: false, error: `failed to queue filing: ${e.message}` });
  }
}

// The filing path for an adopted draft: a new reviewable task in the pipeline the original sits in (queueAdhocTask, as fileFiling does).
function undeliverableFileTask(originalPipeline, env) {
  return ({ title, description }) => {
    const { record } = queueAdhocTask(
      { title, promptContext: { rawText: description, raisedFrom: 'undeliverable-draft' } },
      { pipelineDir: originalPipeline, domainsPath: String(env.AGENT_MANAGER_DOMAINS_PATH || '').trim() || path.join(originalPipeline, 'task-domains.json') },
    );
    return { taskId: record.id };
  };
}

function createServer({ env = process.env, now = () => Date.now(), send: sendNotice = notify } = {}) {
  const pipelineDir = String(env.AGENT_MANAGER_PIPELINE_DIR || '').trim();
  if (!pipelineDir) throw new Error('AGENT_MANAGER_PIPELINE_DIR must be set');
  return http.createServer(async (req, res) => {
    try {
      const url = String(req.url || '').split('?')[0];
      const codeMatch = /^\/code\/([^/]+)$/.exec(url);
      const bundleName = codeMatch ? codeMatch[1] : null;
      const isBundle = bundleName !== null && bundleName.endsWith('.bundle') && BUNDLE_NAME_RE.test(bundleName);
      if (url === '/code/latest' || isBundle) {
        if (req.method !== 'GET') return send(res, 405, { ok: false, error: 'GET only' });
        const askId = String(req.headers['x-node-id'] || '').trim();
        if (!verifyToken(askId, bearer(req.headers.authorization), env)) return send(res, 401, { ok: false, error: 'bad or missing token' });
        const known = loadNodes(env)[askId];
        if (known && known.address && normalizeIp(req.socket.remoteAddress) !== known.address) {
          return send(res, 403, { ok: false, error: 'request does not come from the registered address' });
        }
        const published = readPublished(env, pipelineDir);
        if (url === '/code/latest') {
          if (!published) return send(res, 503, { ok: false, error: 'nothing published' });
          return send(res, 200, published);
        }
        const listed = (published || []).some((entry) => entry && typeof entry === 'object' && entry.bundle === bundleName);
        if (!listed) return send(res, 404, { ok: false, error: 'not found' });
        return streamBundle(res, path.join(publishDir(env, pipelineDir), bundleName));
      }
      // POST /undeliverable: a node could not deliver a finished draft (its original moved on). Adopted by src/draft-adoption.js; a repeat files nothing new.
      if (url === '/undeliverable') {
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'POST only' });
        let notice;
        try {
          notice = JSON.parse(await readBody(req));
        } catch (e) {
          if (e.status) res.once('finish', () => req.destroy());
          return send(res, 400, { ok: false, error: e.status ? e.message : 'body must be JSON' }, e.status ? { Connection: 'close' } : {});
        }
        const why = validateNotice(notice);
        if (why) return send(res, 400, { ok: false, error: why });
        if (!verifyToken(notice.nodeId, bearer(req.headers.authorization), env)) return send(res, 401, { ok: false, error: 'bad or missing token' });
        const registeredNode = loadNodes(env)[notice.nodeId];
        if (registeredNode && registeredNode.address && normalizeIp(req.socket.remoteAddress) !== registeredNode.address) {
          return send(res, 403, { ok: false, error: 'request does not come from the registered address' });
        }
        const original = findAdoptionOriginal(pipelineDir, notice.taskId, nodePipelineDirs(env));
        const result = adoptUndeliverable(notice, {
          pipelineDir,
          originalStatus: original ? original.status : null,
          originalFile: original ? original.file : null,
          fileTask: undeliverableFileTask(original ? original.pipelineDir : pipelineDir, env),
          now,
        });
        return send(res, 200, { ok: true, ...result });
      }
      if (url !== '/package') return send(res, 404, { ok: false, error: 'not found' });
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'POST only' });
      let pkg;
      try {
        pkg = JSON.parse(await readBody(req));
      } catch (e) {
        if (e.status) res.once('finish', () => req.destroy());
        return send(res, 400, { ok: false, error: e.status ? e.message : 'body must be JSON' }, e.status ? { Connection: 'close' } : {});
      }
      const nodeId = pkg && typeof pkg === 'object' ? pkg.nodeId : undefined;
      if (!verifyToken(nodeId, bearer(req.headers.authorization), env)) return send(res, 401, { ok: false, error: 'bad or missing token' });
      const registered = loadNodes(env)[nodeId];
      if (registered && registered.address && normalizeIp(req.socket.remoteAddress) !== registered.address) {
        return send(res, 403, { ok: false, error: 'request does not come from the registered address' });
      }
      if (pkg.kind === 'filing') return fileFiling(res, pkg, pipelineDir, env);
      const why = refusal(pkg);
      if (why) return send(res, 400, { ok: false, error: why });
      const lease = leaseFor(pkg.taskId, env);
      // A node holds its task through a lent lease, or through a LIVE dispatch-queue claim (no lease row by design, src/dispatch-hold.js); anything else is refused.
      const holdsLease = Boolean(lease) && lease.nodeId === nodeId;
      if (!holdsLease && !hasLiveDispatchClaim(pkg.taskId, nodeId, { env, now: now() })) return send(res, 409, { ok: false, error: 'no lease for this task on this node' });

      const extraDirs = nodePipelineDirs(env);
      const original = pkg.version === RECORD_PACKAGE_VERSION ? findOriginal(pipelineDir, pkg.taskId, extraDirs) : null;
      if (pkg.version === RECORD_PACKAGE_VERSION && !original) return send(res, 409, { ok: false, error: 'no original record for this task', searched: [pipelineDir, ...extraDirs] });
      // Step 4 of 5: split nodeReview at intake. Mode off -> byte-identical to today. Mode shadow -> strip nodeReview, validate, compute derived facts, store on ledger.
      const registry = loadNodes(env);
      const nodeReviewMode = reviewCapableMode(registry, nodeId);
      if (nodeReviewMode === 'shadow' && pkg.nodeReview) {
        // Beside the queue the task's own reviewer works in: another project's review looks in its own pipeline folder.
        const result = takeShadowReview(original ? pipelineOfOriginal(original, pipelineDir) : pipelineDir, pkg);
        if (!result.ok) {
          // Failure is non-fatal: the draft is still accepted through storePackage below.
        }
      }
      storePackage(pipelineDir, pkg);
      if (original) {
        replaceWithDraft(pipelineOfOriginal(original, pipelineDir), original, pkg, now());
        // The task has left the draft lane: its dispatch-queue entry goes, as it does when a wok lane finishes (scripts/local-worker.sh). Never fails the intake.
        try { removeTaskFromQueue(pkg.taskId); } catch (e) { console.error(`package-intake: dispatch-queue cleanup failed for ${pkg.taskId}: ${e.message}`); }
      }
      returnLease(pkg.taskId, { now: now(), env });
      const stopped = pkg.version === RECORD_PACKAGE_VERSION && isStopRecord(pkg.record);
      if (stopped) recordEvent(pkg.taskId, 'blocked', { now: now(), env });
      try {
        const notice = stopped
          ? { level: 'summary', key: `node-package:${pkg.taskId}`, title: `Node ${nodeId}: task stopped with a question`, text: `Task ${pkg.taskId} stopped on ${nodeId} and needs a decision.` }
          : { level: 'summary', key: `node-package:${pkg.taskId}`, title: `Node ${nodeId}: review package arrived`, text: pkg.branch ? `Task ${pkg.taskId} came back from ${nodeId} on ${pkg.branch}.` : `Task ${pkg.taskId} was drafted on ${nodeId} and is waiting in review.` };
        await sendNotice(notice, { env, now });
      } catch (e) { /* the notice is best effort */ }
      return send(res, 200, { ok: true, taskId: pkg.taskId });
    } catch (e) {
      return send(res, 500, { ok: false, error: 'internal error' });
    }
  });
}

if (require.main === module) {
  const host = String(process.env.AGENT_MANAGER_PACKAGE_BIND || '').trim() || '127.0.0.1';
  const port = Number(process.env.AGENT_MANAGER_PACKAGE_PORT) || 7473;
  let server;
  try {
    server = createServer();
  } catch (e) {
    process.stderr.write(`package intake: ${e.message}\n`);
    process.exit(2);
  }
  server.listen(port, host, () => process.stdout.write(`package intake listening on ${host}:${port}\n`));
}

module.exports = { createServer, refusal, storePackage, findOriginal, nodePipelineDirs, pipelineOfOriginal, replaceWithDraft, MAX_BODY_BYTES, validateNodeReview, buildReviewPrompt, takeShadowReview };
