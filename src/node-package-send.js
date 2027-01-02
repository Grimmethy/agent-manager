'use strict';

// Send command of a node (multi-node plan, piece 7c): ships every drafted record waiting in the node's queue/node-outbox/ (filed there by scripts/local-worker.sh,
// see src/node-outbox.js) to wok's package intake (src/package-intake-server.js) as a version 2 record package (buildRecordPackage in src/review-package.js).
//
//   node src/node-package-send.js --url <wok package intake url> --token-file <file> --node-id <id> --outbox <queue/node-outbox dir>
//   node src/node-package-send.js --outbox <queue/node-outbox dir> --archive-no-draft [--apply]
//
// Each record in the outbox (*.json, sorted by name) is sent with the node's token read from the file (never from the environment, never printed or logged). A 2xx
// answer moves the record to node-sent/, a sibling of the outbox, and clears its backoff entry; any other answer, a send that cannot be made, a file that is not a JSON record with a string id,
// or a move that fails leaves the file where it is and counts as failed. HTTP 400 is the exception: the package can never be accepted as it stands, so the file
// is moved to node-refused/ (a sibling of node-sent/) with a <name>.reason.txt beside it reading `HTTP 400 at <ISO time>: <first 300 chars of the response body>` (or `(no body)` when the body is empty), and counts as refused, not failed.
// A permanent refusal (HTTP 409 whose body is one of PERMANENT_409, PERMANENT_AFTER answers in a row) is answered by moving the record to node-undeliverable/ (a sibling of the outbox)
// with a <name>.reason.txt reading `HTTP 409 at <ISO time>: <first 300 chars>`, appending a line to node-undeliverable/history.jsonl (task id, reason, time, draft sha, diff, noticeSent),
// and posting a notice (task id, draft sha, reason, diff) to the primary's undeliverable route (the package url with /undeliverable). The notice is what a person or the dev manager sees.
// A notice that cannot be delivered does not undo the move: its history line keeps noticeSent false and the next run posts it again without moving the record a second time. One stderr line per move.
// A record whose draft is empty (no implementResponse; see hasDraft in src/rereview-task.js) is skipped before it is built: it stays in the outbox, its file name and the reason are logged on stderr, and it counts as neither sent nor failed.
// --archive-no-draft lists the readable records with no draft; with --apply it moves them to node-archive/ (a sibling of the outbox) with a <name>.reason.txt. No record is ever deleted.
// A failed send logs one stderr line with the reason (`failed <name>: HTTP 503 <body>` or the stage that failed). A record that failed BACKOFF_AFTER times in a row (default 3,
// AGENT_MANAGER_NODE_SEND_BACKOFF_AFTER) is not tried again for AGENT_MANAGER_NODE_SEND_BACKOFF_MS (default 10 minutes): the state lives in node-send-backoff.json next to the
// outbox, the record stays in the outbox, and it is counted in `backedOff`, not in `failed`. Why the unit looped: am-node-send.path (PathChanged on the outbox) starts a run for every new
// drafted record, and each run re-posted every stuck record and exited 3, so one stuck record made every run fail and log nothing about why.
// Prints one JSON line {sent, failed, refused, remaining} plus undeliverable when some record was moved there, and backedOff when some record was skipped for its backoff. Exit 0 when nothing failed (refused, undeliverable and a backed-off record alone are 0), 3 when any failed, 2 for a missing argument, an
// unreadable or empty token file, or an outbox that is not a directory (usage on stderr).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { buildRecordPackage, sendPackage, httpPost, isStopRecord, isRecordedResult } = require('./review-package.js');
const { readWorkLog } = require('./work-log.js');

const USAGE = 'usage: node src/node-package-send.js --url <package intake url> --token-file <file> --node-id <id> --outbox <queue/node-outbox dir>\n';

// The value after a flag, or undefined when the flag is absent, last, or followed by another flag.
function flag(argv, name) {
  const i = argv.indexOf(name);
  const value = i >= 0 ? argv[i + 1] : undefined;
  return value === undefined || value.startsWith('--') ? undefined : value;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

function outboxFiles(dir) {
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
}

const BACKOFF_FILE = 'node-send-backoff.json';
const PERMANENT_409 = ['no original record for this task', 'no lease for this task on this node'];
const PERMANENT_AFTER = 5;
const UNDELIVERABLE_DIR = 'node-undeliverable';
const ARCHIVE_DIR = 'node-archive';
const HISTORY_FILE = 'history.jsonl';
const NOTICE_TIMEOUT_MS = 30000;
// The intake server answers {"ok":false,"error":"<text>"} (src/package-intake-server.js); a plain-text body is accepted too.
function isPermanent409(body) {
  const text = String(body == null ? '' : body).trim();
  if (PERMANENT_409.includes(text)) return true;
  try { const parsed = JSON.parse(text); return !!parsed && PERMANENT_409.includes(parsed.error); } catch { return false; }
}
const positive = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const iso = (t) => new Date(t).toISOString();

// -> { name: { fails, reason, nextTryAt } }; {} when the file is missing or unreadable. Writes are best effort: a lost state only costs an earlier retry.
function readBackoff(file) {
  const v = readJson(file);
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}
function writeBackoff(file, state) {
  try { fs.writeFileSync(file, JSON.stringify(state)); } catch (e) { /* best effort */ }
}

// What the log says about a failed send, for the stderr line.
function reasonOf(r) {
  if (!r) return 'send failed';
  if (!r.status) return 'no answer from wok (network error, timeout or unreadable token)';
  return `HTTP ${r.status}${r.body ? ' ' + String(r.body).replace(/\s+/g, ' ').slice(0, 200) : ''}`;
}

function moveToSent(file, sentDir) {
  try {
    fs.mkdirSync(sentDir, { recursive: true });
    fs.renameSync(file, path.join(sentDir, path.basename(file)));
    return true;
  } catch (e) {
    return false;
  }
}

function moveToRefused(file, refusedDir, line) {
  try {
    fs.mkdirSync(refusedDir, { recursive: true });
    fs.renameSync(file, path.join(refusedDir, path.basename(file)));
  } catch (e) {
    return false;
  }
  try { fs.writeFileSync(path.join(refusedDir, `${path.basename(file)}.reason.txt`), `${line}\n`); } catch (e) { /* the file is already out of the outbox */ }
  return true;
}

// sha of the drafted implementResponse, short form, for the notice.
function draftSha(record) {
  return crypto.createHash('sha256').update(String(record.implementResponse || '')).digest('hex').slice(0, 12);
}

// The primary's undeliverable route: the package url with /undeliverable in place of /package.
function noticeUrl(url) {
  return `${String(url).replace(/\/package\/?$/, '').replace(/\/+$/, '')}/undeliverable`;
}

// The history lines of node-undeliverable/history.jsonl; a missing file is an empty history.
function readHistory(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return []; }
  const entries = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { entries.push(JSON.parse(line)); } catch (e) { /* a line that is not JSON is kept out of the retry */ }
  }
  return entries;
}

// Posts one notice to the primary with the node token. Resolves {ok, why}; never throws.
async function postNotice(entry, ctx) {
  const body = JSON.stringify({ kind: 'undeliverable', nodeId: ctx.nodeId, taskId: entry.task, draftSha: entry.draftSha, reason: entry.reason, diff: entry.diff, at: entry.at });
  try {
    const res = await ctx.post(noticeUrl(ctx.url), { 'Content-Type': 'application/json', Authorization: `Bearer ${ctx.token}` }, body, NOTICE_TIMEOUT_MS);
    const status = Number(res && res.status) || 0;
    if (status >= 200 && status < 300) return { ok: true, why: '' };
    return { ok: false, why: status ? `HTTP ${status}` : 'no answer' };
  } catch (e) {
    return { ok: false, why: 'no answer (network error or timeout)' };
  }
}

// Posts again every notice whose history line says noticeSent false. Nothing is moved here.
async function deliverPendingNotices(file, ctx) {
  const entries = readHistory(file);
  let changed = false;
  for (const entry of entries) {
    if (entry.noticeSent !== false) continue;
    const notice = await postNotice(entry, ctx);
    if (notice.ok) { entry.noticeSent = true; changed = true; }
    else ctx.err(`notice for ${entry.task} not delivered (${notice.why}); it is posted again on the next run\n`);
  }
  if (changed) {
    try { fs.writeFileSync(file, entries.map((e) => `${JSON.stringify(e)}\n`).join('')); } catch (e) { ctx.err(`history ${file} not rewritten: ${e.message}\n`); }
  }
}

// Moves a permanently refused record to node-undeliverable/, writes its reason file, posts the notice and appends the history line.
// Returns false only when the move itself fails; a notice that cannot be delivered does not undo the move.
async function moveToUndeliverable(file, name, record, reason, ctx) {
  try {
    fs.mkdirSync(ctx.undeliverableDir, { recursive: true });
    fs.renameSync(file, path.join(ctx.undeliverableDir, name));
  } catch (e) {
    return false;
  }
  try { fs.writeFileSync(path.join(ctx.undeliverableDir, `${name}.reason.txt`), `${reason}\n`); } catch (e) { /* the record is already out of the outbox */ }
  const entry = { task: record.id, name, reason, at: iso(ctx.now()), draftSha: draftSha(record), diff: typeof record.rawDiff === 'string' ? record.rawDiff : '', noticeSent: false };
  const notice = await postNotice(entry, ctx);
  entry.noticeSent = notice.ok;
  ctx.err(`undeliverable ${name}: ${reason}\n`);
  if (!notice.ok) ctx.err(`notice for ${record.id} not delivered (${notice.why}); it is posted again on the next run\n`);
  try { fs.appendFileSync(path.join(ctx.undeliverableDir, HISTORY_FILE), `${JSON.stringify(entry)}\n`); } catch (e) { ctx.err(`history for ${name} not written: ${e.message}\n`); }
  return true;
}

// --archive-no-draft: lists the readable records with no draft; with apply moves them to node-archive/ with a reason file. Never deletes.
async function archiveNoDraft(outbox, apply, deps, out, err) {
  if (!fs.existsSync(outbox) || !fs.statSync(outbox).isDirectory()) { err('the outbox is not a directory\n'); return 2; }
  const { hasDraft } = require('./rereview-task.js');
  const now = deps.now || Date.now;
  const candidates = [];
  for (const name of outboxFiles(outbox)) {
    const record = readJson(path.join(outbox, name));
    if (record && typeof record === 'object' && !hasDraft(record) && !isRecordedResult(record)) candidates.push(name);
  }
  if (!apply) { out(JSON.stringify({ archiveNoDraft: { apply: false, candidates } })); return 0; }
  const archiveDir = path.join(path.dirname(outbox), ARCHIVE_DIR);
  let archived = 0;
  let failed = 0;
  for (const name of candidates) {
    try {
      fs.mkdirSync(archiveDir, { recursive: true });
      fs.renameSync(path.join(outbox, name), path.join(archiveDir, name));
    } catch (e) {
      failed += 1;
      err(`archive ${name} failed: ${e.message}\n`);
      continue;
    }
    try { fs.writeFileSync(path.join(archiveDir, `${name}.reason.txt`), `no draft (implementResponse is empty) at ${iso(now())}\n`); } catch (e) { /* the record is already out of the outbox */ }
    archived += 1;
  }
  out(JSON.stringify({ archiveNoDraft: { apply: true, archived, failed, candidates } }));
  return failed ? 3 : 0;
}

const NO_QUESTION_REASON = 'no-draft-no-question';

// A question the primary can read: a version 2 stop record (isStopRecord, the same test the review gate uses) with a non-blank openQuestions.
function isQuestionStop(record) {
  return isStopRecord(record) && typeof record.needsClarification.openQuestions === 'string' && record.needsClarification.openQuestions.trim() !== '';
}

// A record with neither a draft nor a usable question is not sent. Its one history line goes to node-undeliverable/history.jsonl with noticeSent false, so
// deliverPendingNotices tells the primary once; the outbox record gets reportedNoQuestion and stays where it is (nothing is moved or deleted). Returns true when reported now.
async function reportNoQuestion(name, file, record, ctx) {
  if (record.reportedNoQuestion) return false;
  const at = iso(ctx.now());
  const entry = { task: record.id, name, reason: NO_QUESTION_REASON, at, draftSha: draftSha(record), diff: '', noticeSent: false };
  const notice = await postNotice(entry, ctx);
  entry.noticeSent = notice.ok;
  if (!notice.ok) ctx.err(`notice for ${record.id} not delivered (${notice.why}); it is posted again on the next run\n`);
  try {
    fs.mkdirSync(ctx.undeliverableDir, { recursive: true });
    fs.appendFileSync(path.join(ctx.undeliverableDir, HISTORY_FILE), `${JSON.stringify(entry)}\n`);
  } catch (e) {
    ctx.err(`history for ${name} not written: ${e.message}\n`);
    return false;
  }
  try { fs.writeFileSync(file, JSON.stringify({ ...record, reportedNoQuestion: at })); } catch (e) { ctx.err(`marker for ${name} not written: ${e.message}; it is reported again on the next run\n`); }
  ctx.err(`no draft and no question ${name}: reported to the primary; it stays in the outbox\n`);
  return true;
}

// Sends every outbox record with kind 'filing' to the primary's package route (POST /package) before the draft gate.
// The record goes as stored. A 2xx answer moves it to node-sent/; a transport failure keeps it in the outbox and counts kept; any other answer keeps it in the outbox and counts failed.
// Returns {sent, failed, kept}. Nothing is deleted.
const FILING_KIND = 'filing';
const FILING_TIMEOUT_MS = 30000;
async function sendFilingRecords({ outbox, sentDir, url, token, post, err }) {
  const counts = { sent: 0, failed: 0, kept: 0 };
  for (const name of outboxFiles(outbox)) {
    const file = path.join(outbox, name);
    const record = readJson(file);
    if (!record || typeof record !== 'object' || record.kind !== FILING_KIND) continue;
    let res;
    try {
      res = await post(url, { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, JSON.stringify(record), FILING_TIMEOUT_MS);
    } catch (e) {
      counts.kept += 1;
      err(`filing kept ${name}: no answer from the primary (network error or timeout)\n`);
      continue;
    }
    const status = Number(res && res.status) || 0;
    if (status >= 200 && status < 300) {
      if (moveToSent(file, sentDir)) counts.sent += 1;
      else { counts.failed += 1; err(`filing ${name} accepted (HTTP ${status}) but could not be moved to node-sent\n`); }
    } else {
      counts.failed += 1;
      err(`failed ${name}: ${reasonOf(res)}\n`);
    }
  }
  return counts;
}

async function main(argv, env = process.env, deps = {}, out = (s) => process.stdout.write(`${s}\n`), err = (s) => process.stderr.write(s)) {
  const url = flag(argv, '--url');
  const tokenFile = flag(argv, '--token-file');
  const nodeId = flag(argv, '--node-id');
  const outbox = flag(argv, '--outbox');
  if (argv.includes('--archive-no-draft')) {
    if (!outbox) { err(USAGE); return 2; }
    return archiveNoDraft(outbox, argv.includes('--apply'), deps, out, err);
  }
  if (!url || !tokenFile || !nodeId || !outbox) { err(USAGE); return 2; }
  let token = '';
  try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch (e) { token = ''; }
  if (!token) { err('the token file is missing or empty\n'); return 2; }
  if (!fs.existsSync(outbox) || !fs.statSync(outbox).isDirectory()) { err('the outbox is not a directory\n'); return 2; }
  // Loaded here, not at the top: rereview-task.js pulls in modules that read the home directory, so the usage path must not load it.
  const { hasDraft } = require('./rereview-task.js');
  const parent = path.dirname(outbox);
  // The pipeline folder is the one the outbox sits in (<pipeline>/queue/node-outbox), so no config or environment is read here.
  const pipelineDir = path.dirname(path.dirname(path.resolve(outbox)));
  const sentDir = path.join(parent, 'node-sent');
  const refusedDir = path.join(parent, 'node-refused');
  const undeliverableDir = path.join(parent, UNDELIVERABLE_DIR);
  const now = deps.now || Date.now;
  const post = deps.post || httpPost;
  const ctx = { undeliverableDir, url, token, nodeId, post, now, err };
  let sent = 0;
  let failed = 0;
  let refused = 0;
  let skippedUndrafted = 0;
  let backedOff = 0;
  let undeliverable = 0;
  let reported = 0;
  const backoffFile = path.join(parent, BACKOFF_FILE);
  const backoff = readBackoff(backoffFile);
  const backoffAfter = positive(env.AGENT_MANAGER_NODE_SEND_BACKOFF_AFTER, 3);
  const backoffMs = positive(env.AGENT_MANAGER_NODE_SEND_BACKOFF_MS, 10 * 60 * 1000);
  const fail = (name, reason) => {
    failed += 1;
    const prev = backoff[name] || { fails: 0 };
    const fails = (Number(prev.fails) || 0) + 1;
    backoff[name] = { ...prev, fails, reason, nextTryAt: fails >= backoffAfter ? now() + backoffMs : 0 };
    err(`failed ${name}: ${reason}${fails >= backoffAfter ? ` (${fails} in a row; not tried again for ${Math.round(backoffMs / 60000)} min)` : ''}\n`);
  };
  const park = async (name, file, record, reason) => {
    if (await moveToUndeliverable(file, name, record, reason, ctx)) { undeliverable += 1; delete backoff[name]; return; }
    failed += 1;
    err(`undeliverable ${name}: the move into node-undeliverable failed\n`);
  };
  // Notices left undelivered by earlier runs are posted again first; the records they describe are not moved again.
  await deliverPendingNotices(path.join(undeliverableDir, HISTORY_FILE), ctx);
  // Filing records go to the primary before the draft gate; the loop below never sends them again.
  const filing = await sendFilingRecords({ outbox, sentDir, url, token, post, err });
  sent += filing.sent;
  failed += filing.failed;
  for (const name of outboxFiles(outbox)) {
    const file = path.join(outbox, name);
    if (backoff[name] && Number(backoff[name].nextTryAt) > now()) { backedOff += 1; continue; }
    const record = readJson(file);
    if (record && record.kind === FILING_KIND) continue;
    if (!record || typeof record.id !== 'string' || !record.id) { fail(name, 'not a JSON record with a string id'); continue; }
    // A recorded result (terminalDisposition 'recorded', no diff) is the node's final answer: the primary's intake closes its original and gives the claim back, so it is
    // sent like a draft. Kept here it would count as held for ever. An earlier run may already have marked it reportedNoQuestion; that does not stop the send.
    if (!hasDraft(record) && !isQuestionStop(record) && !isRecordedResult(record)) {
      skippedUndrafted += 1;
      if (await reportNoQuestion(name, file, record, ctx)) reported += 1;
      continue;
    }
    if (backoff[name] && Number(backoff[name].permFails) >= PERMANENT_AFTER) {
      await park(name, file, record, `HTTP 409 at ${iso(now())}: ${String(backoff[name].reason || '(permanent)').slice(0, 300)}`);
      continue;
    }
    // The work log of this record's task, read from <pipeline>/queue/worklogs. A read that throws is reported once and the record goes without a log.
    let workLog;
    try {
      const log = (deps.readWorkLog || readWorkLog)(record.id, pipelineDir);
      if (log !== null && log !== undefined) workLog = log;
    } catch (e) {
      err(`work log not sent ${record.id}: ${String((e && e.message) || e)}\n`);
    }
    const pkg = buildRecordPackage({ record, nodeId, now: now(), workLog });
    // A node review (src/node-review-run.js) travels as pkg.nodeReview and never on pkg.record: the primary's reviewer must not see it.
    if (record.nodeReview !== undefined) {
      pkg.nodeReview = record.nodeReview;
      pkg.record = { ...pkg.record };
      delete pkg.record.nodeReview;
    }
    // buildRecordPackage already fits the log to the body limit; report it when it had to shorten or remove calls.
    if (workLog !== undefined && Array.isArray(pkg.workLogSkipped) && pkg.workLogSkipped.some((s) => s.reason === 'size')) {
      err(`work log not sent ${record.id}: ${pkg.workLog ? 'shortened' : 'removed'} to fit the body limit\n`);
    }
    const r = await (deps.sendPackage || sendPackage)(pkg, { url, tokenFile, post: deps.post });
    if (r.ok) {
      if (moveToSent(file, sentDir)) { sent += 1; delete backoff[name]; }
      else fail(name, `accepted (HTTP ${r.status}) but could not be moved to node-sent`);
    } else if (r.status === 400) {
      const body = r.body ? String(r.body).slice(0, 300) : '(no body)';
      if (moveToRefused(file, refusedDir, `HTTP 400 at ${iso(now())}: ${body}`)) refused += 1;
      else fail(name, 'HTTP 400 and the refile into node-refused failed');
    } else {
      if (r.status === 409 && isPermanent409(r.body)) {
        const entry = backoff[name] || { fails: 0, reason: '', nextTryAt: 0 };
        entry.permFails = (entry.permFails || 0) + 1;
        backoff[name] = entry;
        if (entry.permFails >= PERMANENT_AFTER) {
          const body = r.body ? String(r.body).slice(0, 300) : '(no body)';
          await park(name, file, record, `HTTP 409 at ${iso(now())}: ${body}`);
          continue;
        }
      }
      fail(name, reasonOf(r));
    }
  }
  // Reports of this run are posted once by reportNoQuestion and moveToUndeliverable; a notice that failed is posted again by the next run's deliverPendingNotices.
  for (const name of Object.keys(backoff)) if (!fs.existsSync(path.join(outbox, name))) delete backoff[name];
  writeBackoff(backoffFile, backoff);
  // The node-send log line: every record parked in node-undeliverable/ with its task id, reason and since when (read from history.jsonl; nothing is moved here).
  try {
    const card = require('./node-undeliverable-card.js');
    const line = card.logLine(card.readUndeliverable(undeliverableDir));
    if (line) err(line);
  } catch (e) { /* the log line is informational */ }
  out(JSON.stringify({ sent, failed, refused, remaining: outboxFiles(outbox).length, ...(undeliverable ? { undeliverable } : {}), ...(backedOff ? { backedOff } : {}) }));
  return failed ? 3 : 0;
}

if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });

module.exports = { main, flag, USAGE };
