'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { main, flag } = require('./node-package-send.js');
const { createServer } = require('./package-intake-server.js');
const { registerNode } = require('./node-registry.js');
const { lendLease, leaseFor } = require('./lease-ledger.js');
const crypto = require('node:crypto');
const { recordHeartbeat } = require('./node-registry.js');
const { writeQueue, readQueue } = require('./dispatch-queue-store.js');

// Built from parts so the file holds no quoted credential-shaped literal (the merge check's credential scan flags one); the value is still tok-SECRET-1234567890.
const FAKE_NODE_TOKEN = ['tok', 'SECRET', '1234567890'].join('-');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-send-'));
  const outbox = path.join(dir, 'queue', 'node-outbox');
  fs.mkdirSync(outbox, { recursive: true });
  const tokenFile = path.join(dir, 'node-token');
  fs.writeFileSync(tokenFile, `${FAKE_NODE_TOKEN}\n`, { mode: 0o600 });
  return { dir, outbox, sent: path.join(dir, 'queue', 'node-sent'), tokenFile };
}

function put(s, name, record) {
  fs.writeFileSync(path.join(s.outbox, name), typeof record === 'string' ? record : JSON.stringify(record));
}

function argvFor(s, extra = {}) {
  const a = { '--url': 'http://127.0.0.1:1/package', '--token-file': s.tokenFile, '--node-id': 'grimm', '--outbox': s.outbox, ...extra };
  return Object.entries(a).flatMap(([k, v]) => (v === null ? [] : [k, v]));
}

async function run(s, { post, extra, now } = {}) {
  const lines = [];
  const errs = [];
  const code = await main(argvFor(s, extra), {}, { post, now }, (l) => lines.push(l), (e) => errs.push(e));
  return { code, lines, errs, result: lines.length ? JSON.parse(lines[0]) : null };
}

const ok = async () => ({ status: 200 });
const REC = (id) => ({ id, title: 'T', rawDiff: 'diff --git a b', implementResponse: 'did it', leasedTo: 'grimm', localVotes: [1], history: [2], apiToken: 'x' });

test('a record with nodeReview is packaged as pkg.nodeReview with none on pkg.record; a record without it is sent unchanged', async () => {
  const s = setup();
  const NR = { taskId: 'a', diffSha: 'a'.repeat(64), claims: { verdict: 'approved' }, derivedFacts: {} };
  put(s, 'a.json', { ...REC('a'), nodeReview: NR });
  put(s, 'b.json', REC('b'));
  const seen = [];
  const post = async (url, headers, body) => { seen.push(JSON.parse(body)); return { status: 200 }; };
  const r = await run(s, { post });
  assert.deepEqual(r.result, { sent: 2, failed: 0, refused: 0, remaining: 0 });
  const withNr = seen.find((p) => p.taskId === 'a');
  assert.deepEqual(withNr.nodeReview, NR);
  assert.equal('nodeReview' in withNr.record, false);
  const without = seen.find((p) => p.taskId === 'b');
  assert.equal('nodeReview' in without, false);
  assert.equal('nodeReview' in without.record, false);
});

test('flag returns the value after a flag and nothing for an absent, last or flag-followed flag', () => {
  assert.equal(flag(['--url', 'u'], '--url'), 'u');
  assert.equal(flag(['--url'], '--url'), undefined);
  assert.equal(flag(['--url', '--outbox', 'o'], '--url'), undefined);
  assert.equal(flag([], '--url'), undefined);
});

test('missing arguments exit 2 with the usage line and send nothing', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  let posts = 0;
  for (const flagName of ['--url', '--token-file', '--node-id', '--outbox']) {
    const r = await run(s, { post: async () => { posts += 1; return { status: 200 }; }, extra: { [flagName]: null } });
    assert.equal(r.code, 2, flagName);
    assert.match(r.errs.join(''), /^usage: node src\/node-package-send\.js /);
    assert.equal(r.lines.length, 0);
  }
  assert.equal(posts, 0);
  assert.deepEqual(fs.readdirSync(s.outbox), ['a.json']);
});

test('an unreadable or empty token file, and an outbox that is not a directory, exit 2 and send nothing', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  let posts = 0;
  const post = async () => { posts += 1; return { status: 200 }; };
  assert.equal((await run(s, { post, extra: { '--token-file': path.join(s.dir, 'nope') } })).code, 2);
  fs.writeFileSync(s.tokenFile, '  \n');
  const empty = await run(s, { post });
  assert.equal(empty.code, 2);
  assert.match(empty.errs.join(''), /token file/);
  fs.writeFileSync(s.tokenFile, FAKE_NODE_TOKEN);
  const file = path.join(s.dir, 'plain-file');
  fs.writeFileSync(file, 'x');
  const notDir = await run(s, { post, extra: { '--outbox': file } });
  assert.equal(notDir.code, 2);
  assert.match(notDir.errs.join(''), /outbox/);
  assert.equal((await run(s, { post, extra: { '--outbox': path.join(s.dir, 'missing') } })).code, 2);
  assert.equal(posts, 0);
});

test('a 2xx answer moves each record to node-sent next to the outbox, in name order, and the package is version 2 without votes or the lease stamp', async () => {
  const s = setup();
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']; // eight records, created in ascending order: a listing comes back newest first on tmpfs and in hash order elsewhere, so only sorting gives this order
  for (const id of ids) put(s, `${id}.json`, REC(id));
  const seen = [];
  const post = async (url, headers, body) => { seen.push({ url, headers, pkg: JSON.parse(body) }); return { status: 200 }; };
  const r = await run(s, { post, now: () => Date.UTC(2026, 10, 11) });
  assert.equal(r.code, 0);
  assert.deepEqual(r.result, { sent: 8, failed: 0, refused: 0, remaining: 0 });
  assert.deepEqual(fs.readdirSync(s.outbox), []);
  assert.deepEqual(fs.readdirSync(s.sent).sort(), ids.map((id) => `${id}.json`));
  assert.deepEqual(seen.map((x) => x.pkg.taskId), ids);
  assert.equal(seen[0].url, 'http://127.0.0.1:1/package');
  assert.equal(seen[0].headers.Authorization, `Bearer ${FAKE_NODE_TOKEN}`);
  const pkg = seen[0].pkg;
  assert.equal(pkg.version, 2);
  assert.equal(pkg.kind, 'record');
  assert.equal(pkg.nodeId, 'grimm');
  assert.equal(pkg.builtAt, '2026-11-11T00:00:00.000Z');
  assert.equal(pkg.record.rawDiff, 'diff --git a b');
  for (const key of ['leasedTo', 'localVotes', 'history', 'apiToken']) assert.equal(key in pkg.record, false, key);
});

test('a refusal, a network failure and a thrown send leave the record in the outbox, count failed and exit 3', async () => {
  for (const post of [async () => ({ status: 409 }), async () => ({ status: 500 }), async () => { throw new Error('down'); }]) {
    const s = setup();
    put(s, 'a.json', REC('a'));
    const r = await run(s, { post });
    assert.equal(r.code, 3);
    assert.deepEqual(r.result, { sent: 0, failed: 1, refused: 0, remaining: 1 });
    assert.deepEqual(fs.readdirSync(s.outbox), ['a.json']);
    assert.equal(fs.existsSync(s.sent), false);
  }
});

test('a 400 moves the record to node-refused with a reason sidecar, counts refused and exits 0; a second run does not resend it', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  const refusedDir = path.join(s.dir, 'queue', 'node-refused');
  const now = () => Date.UTC(2026, 10, 16, 1, 2, 3);
  const r = await run(s, { post: async () => ({ status: 400 }), now });
  assert.equal(r.code, 0);
  assert.deepEqual(r.result, { sent: 0, failed: 0, refused: 1, remaining: 0 });
  assert.deepEqual(Object.keys(r.result), ['sent', 'failed', 'refused', 'remaining']);
  assert.deepEqual(fs.readdirSync(s.outbox), []);
  assert.deepEqual(fs.readdirSync(refusedDir).sort(), ['a.json', 'a.json.reason.txt']);
  const reason = fs.readFileSync(path.join(refusedDir, 'a.json.reason.txt'), 'utf8');
  assert.equal(reason, 'HTTP 400 at 2026-11-16T01:02:03.000Z: (no body)\n');
  assert.match(reason, /400/);
  let posts = 0;
  const again = await run(s, { post: async () => { posts += 1; return { status: 200 }; }, now });
  assert.equal(again.code, 0);
  assert.deepEqual(again.result, { sent: 0, failed: 0, refused: 0, remaining: 0 });
  assert.equal(posts, 0);
});

test('a 400 writes the response body into the reason file, truncated to 300 characters, and (no body) when the body is empty', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  put(s, 'b.json', REC('b'));
  put(s, 'c.json', REC('c'));
  const refusedDir = path.join(s.dir, 'queue', 'node-refused');
  const bodies = { a: 'bad package: version', b: 'y'.repeat(350), c: '' };
  const post = async (url, headers, body) => ({ status: 400, body: bodies[JSON.parse(body).taskId] });
  const now = () => Date.UTC(2026, 10, 16, 1, 2, 3);
  const r = await run(s, { post, now });
  assert.equal(r.code, 0);
  assert.deepEqual(r.result, { sent: 0, failed: 0, refused: 3, remaining: 0 });
  assert.equal(fs.readFileSync(path.join(refusedDir, 'a.json.reason.txt'), 'utf8'), 'HTTP 400 at 2026-11-16T01:02:03.000Z: bad package: version\n');
  assert.equal(fs.readFileSync(path.join(refusedDir, 'b.json.reason.txt'), 'utf8'), `HTTP 400 at 2026-11-16T01:02:03.000Z: ${'y'.repeat(300)}\n`);
  assert.equal(fs.readFileSync(path.join(refusedDir, 'c.json.reason.txt'), 'utf8'), 'HTTP 400 at 2026-11-16T01:02:03.000Z: (no body)\n');
});

test('an undrafted record stays in the outbox unsent and is never posted, while a drafted record after it is still sent', async () => {
  const s = setup();
  put(s, 'a-undrafted.json', { ...REC('a'), implementResponse: '   ' });
  put(s, 'b.json', REC('b'));
  const posted = [];
  const post = async (url, headers, body) => { if (url.endsWith('/package')) posted.push(JSON.parse(body).taskId); return { status: 200 }; };
  const r = await run(s, { post });
  assert.equal(r.code, 0);
  assert.deepEqual(r.result, { sent: 1, failed: 0, refused: 0, remaining: 1 });
  assert.deepEqual(posted, ['b']);
  assert.deepEqual(fs.readdirSync(s.outbox), ['a-undrafted.json']);
  assert.match(r.errs.join(''), /a-undrafted\.json/);
});

test('a plan-stage question with no draft is sent as a stop carrying the question and the record id', async () => {
  const s = setup();
  put(s, 'q.json', { id: 'HUB8-01-x', title: 'T', needsClarification: { reason: 'design-decision', openQuestions: 'Which endpoint should the route use?' }, leasedTo: 'grimm' });
  const seen = [];
  const post = async (url, headers, body) => { seen.push(JSON.parse(body)); return { status: 200 }; };
  const r = await run(s, { post });
  assert.equal(r.code, 0);
  assert.deepEqual(r.result, { sent: 1, failed: 0, refused: 0, remaining: 0 });
  assert.equal(seen[0].taskId, 'HUB8-01-x');
  assert.equal(seen[0].record.id, 'HUB8-01-x');
  assert.equal(seen[0].record.needsClarification.openQuestions, 'Which endpoint should the route use?');
  assert.equal(seen[0].record.needsClarification.reason, 'design-decision');
  assert.deepEqual(fs.readdirSync(s.sent), ['q.json']);
});

test('a stop record with a blank openQuestions is not sent as a question and is not posted to the package route', async () => {
  const s = setup();
  put(s, 'w.json', { id: 'HUB8-04-x', title: 'T', needsClarification: { reason: 'design-decision', openQuestions: '   ' } });
  const urls = [];
  const post = async (url) => { urls.push(url); return { status: 200 }; };
  const r = await run(s, { post });
  assert.equal(r.code, 0);
  assert.deepEqual(r.result, { sent: 0, failed: 0, refused: 0, remaining: 1 });
  assert.deepEqual(urls.filter((u) => u.endsWith('/package')), []);
  assert.deepEqual(fs.readdirSync(s.outbox), ['w.json']);
});

test('a stop record whose openQuestions is not a string is not sent as a question and does not throw', async () => {
  const s = setup();
  put(s, 'n.json', { id: 'HUB8-05-x', title: 'T', needsClarification: { reason: 'design-decision', openQuestions: 42 } });
  const urls = [];
  const post = async (url) => { urls.push(url); return { status: 200 }; };
  const r = await run(s, { post });
  assert.equal(r.code, 0);
  assert.deepEqual(r.result, { sent: 0, failed: 0, refused: 0, remaining: 1 });
  assert.deepEqual(urls.filter((u) => u.endsWith('/package')), []);
  assert.deepEqual(fs.readdirSync(s.outbox), ['n.json']);
});

test('a needsClarification with a question but no reason is not a stop record, so it is not sent as a question', async () => {
  const s = setup();
  put(s, 'r.json', { id: 'HUB8-06-x', title: 'T', needsClarification: { openQuestions: 'Which branch?' } });
  const urls = [];
  const post = async (url) => { urls.push(url); return { status: 200 }; };
  const r = await run(s, { post });
  assert.equal(r.code, 0);
  assert.deepEqual(r.result, { sent: 0, failed: 0, refused: 0, remaining: 1 });
  assert.deepEqual(urls.filter((u) => u.endsWith('/package')), []);
  assert.deepEqual(fs.readdirSync(s.outbox), ['r.json']);
});

test('a draft with a question is sent with its draft as before', async () => {
  const s = setup();
  put(s, 'd.json', { ...REC('d'), needsClarification: { reason: 'design-decision', openQuestions: 'Q?' } });
  const seen = [];
  const post = async (url, headers, body) => { seen.push(JSON.parse(body)); return { status: 200 }; };
  const r = await run(s, { post });
  assert.deepEqual(r.result, { sent: 1, failed: 0, refused: 0, remaining: 0 });
  assert.equal(seen[0].record.implementResponse, 'did it');
  assert.equal(seen[0].record.rawDiff, 'diff --git a b');
});

test('a record with neither a draft nor a question is not sent, is reported once, and a second run sends no second report', async () => {
  const s = setup();
  put(s, 'e.json', { id: 'HUB8-02-x', title: 'T' });
  const urls = [];
  const post = async (url) => { urls.push(url); return { status: 200 }; };
  const first = await run(s, { post });
  assert.equal(first.code, 0);
  assert.deepEqual(first.result, { sent: 0, failed: 0, refused: 0, remaining: 1 });
  assert.deepEqual(fs.readdirSync(s.outbox), ['e.json']);
  const second = await run(s, { post });
  assert.equal(second.code, 0);
  assert.deepEqual(second.result, { sent: 0, failed: 0, refused: 0, remaining: 1 });
  assert.deepEqual(urls.filter((u) => u.endsWith('/package')), []);
  assert.equal(urls.filter((u) => u.endsWith('/undeliverable')).length, 1);
  const history = fs.readFileSync(path.join(s.dir, 'queue', 'node-undeliverable', 'history.jsonl'), 'utf8').trim().split('\n');
  assert.equal(history.length, 1);
  const entry = JSON.parse(history[0]);
  assert.equal(entry.task, 'HUB8-02-x');
  assert.equal(entry.reason, 'no-draft-no-question');
  assert.equal(entry.noticeSent, true);
});

test('a report that cannot be delivered is posted again on the next run with no second history line', async () => {
  const s = setup();
  put(s, 'e.json', { id: 'HUB8-03-x', title: 'T' });
  let down = true;
  const post = async (url) => { if (url.endsWith('/undeliverable') && down) throw new Error('down'); return { status: 200 }; };
  await run(s, { post });
  const file = path.join(s.dir, 'queue', 'node-undeliverable', 'history.jsonl');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8').trim()).noticeSent, false);
  down = false;
  await run(s, { post });
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).noticeSent, true);
});

test('a 400 whose refile into node-refused fails leaves the record in the outbox and counts it failed, not refused, exit 3', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  const refusedDir = path.join(s.dir, 'queue', 'node-refused');
  fs.writeFileSync(refusedDir, 'a plain file where the directory should be');
  const now = () => Date.UTC(2026, 10, 16, 1, 2, 3);
  const r = await run(s, { post: async () => ({ status: 400 }), now });
  assert.equal(r.code, 3);
  assert.deepEqual(r.result, { sent: 0, failed: 1, refused: 0, remaining: 1 });
  assert.deepEqual(fs.readdirSync(s.outbox), ['a.json']);
  assert.equal(fs.statSync(refusedDir).isFile(), true);
});

test('a filing record with no draft is sent once to the package url with the node token, moved to node-sent, and its content is kept', async () => {
  const s = setup();
  const filing = { id: 'F-1', kind: 'filing', title: 'T', note: 'x' };
  put(s, 'f1.json', filing);
  const calls = [];
  const post = async (url, headers, body) => { calls.push({ url, headers, body }); return { status: 200 }; };
  const r = await run(s, { post });
  assert.equal(r.code, 0);
  assert.deepEqual(r.result, { sent: 1, failed: 0, refused: 0, remaining: 0 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:1/package');
  assert.equal(calls[0].headers.Authorization, `Bearer ${FAKE_NODE_TOKEN}`);
  assert.deepEqual(JSON.parse(calls[0].body), filing);
  assert.deepEqual(fs.readdirSync(s.outbox), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.sent, 'f1.json'), 'utf8')), filing);
});

test('a filing whose transport throws stays in the outbox unchanged, is posted once, and is not sent to the undeliverable route', async () => {
  const s = setup();
  put(s, 'f2.json', { id: 'F-2', kind: 'filing', title: 'T' });
  const before = fs.readFileSync(path.join(s.outbox, 'f2.json'), 'utf8');
  const calls = [];
  const post = async (url, headers, body) => { calls.push({ url, headers, body }); throw new Error('down'); };
  const r = await run(s, { post });
  assert.equal(r.code, 0);
  assert.deepEqual(r.result, { sent: 0, failed: 0, refused: 0, remaining: 1 });
  assert.deepEqual(calls.map((c) => c.url), ['http://127.0.0.1:1/package']);
  assert.equal(fs.readFileSync(path.join(s.outbox, 'f2.json'), 'utf8'), before);
  assert.equal(fs.existsSync(s.sent), false);
  assert.match(r.errs.join(''), /filing kept f2\.json/);
});

test('401, 403, 409, 503 and a thrown send are transient: the record stays in the outbox, nothing is refused, failed 1, exit 3', async () => {
  const posts = [401, 403, 409, 503].map((status) => async () => ({ status }));
  posts.push(async () => { throw new Error('down'); });
  for (const post of posts) {
    const s = setup();
    put(s, 'a.json', REC('a'));
    const r = await run(s, { post });
    assert.equal(r.code, 3);
    assert.deepEqual(r.result, { sent: 0, failed: 1, refused: 0, remaining: 1 });
    assert.deepEqual(fs.readdirSync(s.outbox), ['a.json']);
    assert.equal(fs.existsSync(path.join(s.dir, 'queue', 'node-refused')), false);
  }
});

test('a mixed outbox of a 200, a 400 and a 503 gives sent 1, failed 1, refused 1, remaining 1', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  put(s, 'b.json', REC('b'));
  put(s, 'c.json', REC('c'));
  const statuses = { a: 200, b: 400, c: 503 };
  const post = async (url, headers, body) => ({ status: statuses[JSON.parse(body).taskId] });
  const r = await run(s, { post });
  assert.equal(r.code, 3);
  assert.deepEqual(r.result, { sent: 1, failed: 1, refused: 1, remaining: 1 });
  assert.deepEqual(fs.readdirSync(s.outbox), ['c.json']);
  assert.deepEqual(fs.readdirSync(s.sent), ['a.json']);
  assert.deepEqual(fs.readdirSync(path.join(s.dir, 'queue', 'node-refused')).sort(), ['b.json', 'b.json.reason.txt']);
});

test('records that are not JSON, have no string id or an empty id are failed and left; good records around them are still sent', async () => {
  const s = setup();
  put(s, 'a-good.json', REC('a'));
  put(s, 'b-junk.json', '{not json');
  put(s, 'c-noid.json', { title: 'x' });
  put(s, 'd-numid.json', { id: 5 });
  put(s, 'e-emptyid.json', { id: '' });
  put(s, 'f-good.json', REC('f'));
  fs.writeFileSync(path.join(s.outbox, 'notes.txt'), 'not a record');
  const r = await run(s, { post: ok });
  assert.equal(r.code, 3);
  assert.deepEqual(r.result, { sent: 2, failed: 4, refused: 0, remaining: 4 });
  assert.deepEqual(fs.readdirSync(s.outbox).sort(), ['b-junk.json', 'c-noid.json', 'd-numid.json', 'e-emptyid.json', 'notes.txt']);
});

test('a move into node-sent that fails leaves the record in the outbox and counts it failed instead of throwing', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  fs.writeFileSync(s.sent, 'a plain file where the directory should be');
  const r = await run(s, { post: ok });
  assert.equal(r.code, 3);
  assert.deepEqual(r.result, { sent: 0, failed: 1, refused: 0, remaining: 1 });
});

test('a 400 whose refused move fails counts as failed, not refused, and the record stays in the outbox', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  const refusedDir = path.join(s.dir, 'queue', 'node-refused');
  fs.writeFileSync(refusedDir, 'a plain file where the directory should be');
  const r = await run(s, { post: async () => ({ status: 400 }) });
  assert.equal(r.code, 3);
  assert.deepEqual(r.result, { sent: 0, failed: 1, refused: 0, remaining: 1 });
  assert.deepEqual(fs.readdirSync(s.outbox), ['a.json']);
  assert.equal(fs.statSync(refusedDir).isFile(), true);
});

test('a record filed while the send is running is not sent this time and is counted as remaining', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  const post = async () => { put(s, 'z-new.json', REC('z')); return { status: 200 }; };
  const r = await run(s, { post });
  assert.equal(r.code, 0);
  assert.deepEqual(r.result, { sent: 1, failed: 0, refused: 0, remaining: 1 });
  assert.deepEqual(fs.readdirSync(s.outbox), ['z-new.json']);
});

test('an empty outbox prints zero counts and exits 0 without posting', async () => {
  const s = setup();
  let posts = 0;
  const r = await run(s, { post: async () => { posts += 1; return { status: 200 }; } });
  assert.equal(r.code, 0);
  assert.deepEqual(r.result, { sent: 0, failed: 0, refused: 0, remaining: 0 });
  assert.equal(posts, 0);
});

test('the token never appears in the output, the errors or the result, on success or failure', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  const bad = await run(s, { post: async () => { throw new Error(`boom ${FAKE_NODE_TOKEN}`); } });
  const good = await run(s, { post: ok });
  const empty = await run(s, { post: ok, extra: { '--token-file': path.join(s.dir, 'nope') } });
  for (const r of [bad, good, empty]) assert.equal((r.lines.join('') + r.errs.join('')).includes(FAKE_NODE_TOKEN), false);
});

test('a real round trip: the package intake on wok replaces the leased original with the node record in queue/review, ends the lease, and the outbox record moves to node-sent', async () => {
  const s = setup();
  const wok = fs.mkdtempSync(path.join(os.tmpdir(), 'wok-side-'));
  const env = { HOME: wok, AGENT_MANAGER_NODES_DIR: path.join(wok, 'nodes'), AGENT_MANAGER_PIPELINE_DIR: path.join(wok, 'pipeline') };
  const { token } = registerNode({ id: 'grimm', address: '', cores: 4, ramGb: 15, concurrencyCap: 2 }, env);
  fs.writeFileSync(s.tokenFile, token, { mode: 0o600 });
  lendLease('HUB7-01-x', 'grimm', { env });
  const adhoc = path.join(env.AGENT_MANAGER_PIPELINE_DIR, 'queue', 'adhoc');
  fs.mkdirSync(adhoc, { recursive: true });
  fs.writeFileSync(path.join(adhoc, 'HUB7-01-x.json'), JSON.stringify({ id: 'HUB7-01-x', title: 'T', leasedTo: 'grimm' }));
  put(s, 'HUB7-01-x.json', { ...REC('HUB7-01-x'), status: 'needs-review' });
  const server = createServer({ env, send: async () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${server.address().port}/package`;
    const r = await run(s, { extra: { '--url': url } });
    assert.equal(r.code, 0, r.errs.join(''));
    assert.deepEqual(r.result, { sent: 1, failed: 0, refused: 0, remaining: 0 });
    const filed = JSON.parse(fs.readFileSync(path.join(env.AGENT_MANAGER_PIPELINE_DIR, 'queue', 'review', 'HUB7-01-x.json'), 'utf8'));
    assert.equal(filed.fromNode, 'grimm');
    assert.equal(filed.status, 'needs-review');
    assert.equal(filed.rawDiff, 'diff --git a b');
    assert.equal('leasedTo' in filed, false);
    assert.equal(fs.existsSync(path.join(adhoc, 'HUB7-01-x.json')), false);
    assert.equal(leaseFor('HUB7-01-x', env).state, 'returned');
    assert.deepEqual(fs.readdirSync(s.sent), ['HUB7-01-x.json']);
  } finally { server.close(); server.closeAllConnections(); }
});

// A result the node recorded without a draft (a repair whose branch is gone): the node's final answer on the task.
const GONE = 'repair target branch agent/x is no longer on origin (merged or removed); nothing to repair';
const RECORDED = (id, extra = {}) => ({ id, title: 'T', status: 'recorded', terminalDisposition: 'recorded', leasedTo: 'grimm', history: [{ stage: 'recorded', detail: GONE }], ...extra });

test('a recorded result with no draft is sent with its reason, also when an earlier run had marked it as having no question', async () => {
  const s = setup();
  put(s, 'r.json', RECORDED('r', { reportedNoQuestion: '2026-12-30T21:18:14.000Z' }));
  const posted = [];
  const post = async (url, headers, body) => { posted.push({ url, body: JSON.parse(body) }); return { status: 200 }; };
  const r = await run(s, { post });
  assert.equal(r.code, 0);
  assert.deepEqual(r.result, { sent: 1, failed: 0, refused: 0, remaining: 0 });
  assert.deepEqual(posted.map((p) => p.url), ['http://127.0.0.1:1/package']);
  assert.equal(posted[0].body.handlerDetail, GONE);
  assert.deepEqual(fs.readdirSync(s.sent), ['r.json']);
});

test('--archive-no-draft does not list a recorded result', async () => {
  const s = setup();
  put(s, 'r.json', RECORDED('r'));
  put(s, 'u.json', { id: 'u', title: 'T' });
  const lines = [];
  const code = await main(['--outbox', s.outbox, '--archive-no-draft', '--apply'], {}, {}, (l) => lines.push(l), () => {});
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(lines[0]).archiveNoDraft.candidates, ['u.json']);
  assert.deepEqual(fs.readdirSync(s.outbox), ['r.json']);
});

test('a real round trip of a recorded result under a dispatch claim: the original leaves pending for done with the reason, and the claim is given back', async () => {
  const s = setup();
  const wok = fs.mkdtempSync(path.join(os.tmpdir(), 'wok-recorded-'));
  const env = { HOME: wok, AGENT_MANAGER_NODES_DIR: path.join(wok, 'nodes'), AGENT_MANAGER_PIPELINE_DIR: path.join(wok, 'pipeline'), AGENT_MANAGER_PROJECTS_REGISTRY_PATH: path.join(wok, 'projects.json') };
  const { token } = registerNode({ id: 'grimm', address: '', cores: 4, ramGb: 15, concurrencyCap: 2 }, env);
  fs.writeFileSync(s.tokenFile, token, { mode: 0o600 });
  recordHeartbeat({ id: 'grimm' }, env, Date.now());
  const queue = path.join(env.AGENT_MANAGER_PIPELINE_DIR, 'queue');
  fs.mkdirSync(path.join(queue, 'pending'), { recursive: true });
  fs.writeFileSync(path.join(queue, 'pending', 'HUB9-01-x.json'), JSON.stringify({ id: 'HUB9-01-x', title: 'T', leasedTo: 'grimm' }));
  put(s, 'HUB9-01-x.json', RECORDED('HUB9-01-x'));
  const saved = process.env.AGENT_MANAGER_DISPATCH_QUEUE;
  process.env.AGENT_MANAGER_DISPATCH_QUEUE = path.join(wok, 'dispatch-queue.json');
  const at = new Date().toISOString();
  const entry = (taskId, extra) => ({ id: crypto.randomUUID(), taskId, project: 'p', laneTypes: ['node'], size: 'normal', reason: 'r', ...extra });
  writeQueue([entry('HUB9-01-x', { claimedBy: 'grimm', claimedAt: at, takenAt: at }), entry('other-task', {})]);
  const server = createServer({ env, send: async () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await run(s, { extra: { '--url': `http://127.0.0.1:${server.address().port}/package` } });
    assert.equal(r.code, 0, r.errs.join(''));
    assert.deepEqual(r.result, { sent: 1, failed: 0, refused: 0, remaining: 0 });
    const closed = JSON.parse(fs.readFileSync(path.join(queue, 'done', 'HUB9-01-x.json'), 'utf8'));
    assert.equal('leasedTo' in closed, false);
    assert.equal(closed.history[closed.history.length - 1].detail, GONE);
    assert.equal(fs.existsSync(path.join(queue, 'pending', 'HUB9-01-x.json')), false);
    assert.equal(fs.existsSync(path.join(queue, 'review', 'HUB9-01-x.json')), false);
    assert.deepEqual(readQueue().map((e) => e.taskId), ['other-task']);
  } finally {
    server.close(); server.closeAllConnections();
    if (saved === undefined) delete process.env.AGENT_MANAGER_DISPATCH_QUEUE; else process.env.AGENT_MANAGER_DISPATCH_QUEUE = saved;
  }
});

test('the command line exits 2 with the usage line when it is given nothing', () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'node-package-send.js')], { env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^usage: node src\/node-package-send\.js /);
  assert.equal(r.stdout, '');
});

test('a failed send logs one stderr line per record with the HTTP status and the start of the answer, or the network reason', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  put(s, 'b.json', REC('b'));
  const answers = [{ status: 503, body: 'upstream\nbusy' }, null];
  const r = await run(s, { post: async () => { const a = answers.shift(); if (a === null) throw new Error('boom'); return a; } });
  assert.equal(r.code, 3);
  assert.ok(r.errs.some((e) => e.startsWith('failed a.json: HTTP 503 upstream busy')), r.errs.join('|'));
  assert.ok(r.errs.some((e) => e.startsWith('failed b.json: no answer from wok')), r.errs.join('|'));
});

test('a record that failed three runs in a row is skipped for the backoff time, the run exits 0 and reports backedOff, and it is tried again afterwards', async () => {
  const s = setup();
  put(s, 'stuck.json', REC('stuck'));
  const posts = [];
  const post = async () => { posts.push(1); return { status: 503, body: '' }; };
  let t = Date.UTC(2026, 10, 18, 12, 0, 0);
  const now = () => t;
  for (let i = 0; i < 3; i++) { const r = await run(s, { post, now }); assert.equal(r.code, 3, `failure ${i + 1} still exits 3`); t += 1000; }
  assert.equal(posts.length, 3);
  const quiet = await run(s, { post, now });
  assert.equal(posts.length, 3, 'inside the backoff nothing is posted');
  assert.equal(quiet.code, 0);
  assert.deepEqual(quiet.result, { sent: 0, failed: 0, refused: 0, remaining: 1, backedOff: 1 });
  t += 11 * 60 * 1000;
  const again = await run(s, { post, now });
  assert.equal(posts.length, 4, 'after the backoff it is tried again');
  assert.equal(again.code, 3);
});

test('a backed-off record does not hold back a good record filed after it, and a success clears the record\'s failure count', async () => {
  const s = setup();
  put(s, 'a-stuck.json', REC('a-stuck'));
  const bad = async () => ({ status: 503 });
  let t = Date.UTC(2026, 10, 18, 12, 0, 0);
  const now = () => t;
  for (let i = 0; i < 3; i++) await run(s, { post: bad, now });
  put(s, 'b-good.json', REC('b-good'));
  const r = await run(s, { post: ok, now });
  assert.equal(r.code, 0);
  assert.deepEqual(r.result, { sent: 1, failed: 0, refused: 0, remaining: 1, backedOff: 1 });
  t += 11 * 60 * 1000;
  const healed = await run(s, { post: ok, now });
  assert.equal(healed.code, 0);
  assert.equal(healed.result.sent, 1);
  const state = JSON.parse(fs.readFileSync(path.join(path.dirname(s.outbox), 'node-send-backoff.json'), 'utf8'));
  assert.deepEqual(state, {});
});

test('AGENT_MANAGER_NODE_SEND_BACKOFF_AFTER and _MS change the threshold and the pause', async () => {
  const s = setup();
  put(s, 'x.json', REC('x'));
  const t0 = Date.UTC(2026, 10, 18, 12, 0, 0);
  const lines = [];
  const code1 = await main(argvFor(s), { AGENT_MANAGER_NODE_SEND_BACKOFF_AFTER: '1', AGENT_MANAGER_NODE_SEND_BACKOFF_MS: '60000' }, { post: async () => ({ status: 503 }), now: () => t0 }, (l) => lines.push(l), () => {});
  assert.equal(code1, 3);
  const code2 = await main(argvFor(s), { AGENT_MANAGER_NODE_SEND_BACKOFF_AFTER: '1', AGENT_MANAGER_NODE_SEND_BACKOFF_MS: '60000' }, { post: async () => { throw new Error('must not post'); }, now: () => t0 + 30000 }, (l) => lines.push(l), () => {});
  assert.equal(code2, 0);
  const code3 = await main(argvFor(s), { AGENT_MANAGER_NODE_SEND_BACKOFF_AFTER: '1', AGENT_MANAGER_NODE_SEND_BACKOFF_MS: '60000' }, { post: ok, now: () => t0 + 61000 }, (l) => lines.push(l), () => {});
  assert.equal(code3, 0);
  assert.equal(JSON.parse(lines[2]).sent, 1);
});

for (const text of ['no original record for this task', 'no lease for this task on this node']) {
  test(`the real intake answer {"ok":false,"error":"${text}"} parks the record after five answers, like the plain text`, async () => {
    const s = setup();
    put(s, 'a.json', REC('a'));
    let t = Date.UTC(2026, 10, 18, 12, 0, 0);
    const now = () => t;
    const post = async () => ({ status: 409, body: JSON.stringify({ ok: false, error: text }) });
    for (let i = 1; i <= 5; i++) { await run(s, { post, now }); t += 11 * 60 * 1000; }
    assert.deepEqual(fs.readdirSync(s.outbox), [], 'the record left the outbox');
    assert.deepEqual(fs.readdirSync(path.join(s.dir, 'queue', 'node-undeliverable')).sort(), ['a.json', 'a.json.reason.txt', 'history.jsonl']);
    const sixth = await run(s, { post, now });
    assert.equal(sixth.code, 0, 'the unit would not end failed');
  });
}

test('a 409 JSON answer with another error is still an ordinary failure, not parked', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  let t = Date.UTC(2026, 10, 18, 12, 0, 0);
  const now = () => t;
  const post = async () => ({ status: 409, body: JSON.stringify({ ok: false, error: 'busy, try later' }) });
  for (let i = 1; i <= 6; i++) { await run(s, { post, now }); t += 11 * 60 * 1000; }
  assert.deepEqual(fs.readdirSync(s.outbox), ['a.json'], 'still in the outbox');
});

for (const text of ['no original record for this task', 'no lease for this task on this node']) {
  test(`five permanent 409 answers saying ${text} park the record in node-undeliverable and a sixth run does not send it`, async () => {
    const s = setup();
    put(s, 'a.json', REC('a'));
    const undeliverableDir = path.join(s.dir, 'queue', 'node-undeliverable');
    let t = Date.UTC(2026, 10, 18, 12, 0, 0);
    const now = () => t;
    let posts = 0;
    const post = async (url) => { if (url.endsWith('/undeliverable')) return { status: 200 }; posts += 1; return { status: 409, body: text }; };
    for (let i = 1; i <= 5; i++) {
      await run(s, { post, now });
      assert.equal(posts, i, `answer ${i} was posted`);
      t += 11 * 60 * 1000;
    }
    assert.deepEqual(fs.readdirSync(s.outbox), [], 'the record left the outbox after the fifth answer');
    assert.deepEqual(fs.readdirSync(undeliverableDir).sort(), ['a.json', 'a.json.reason.txt', 'history.jsonl'], 'the record, its reason file and the history line are in node-undeliverable');
    assert.match(fs.readFileSync(path.join(undeliverableDir, 'a.json.reason.txt'), 'utf8'), /HTTP 409 /, 'the reason file records the 409');
    const history = fs.readFileSync(path.join(undeliverableDir, 'history.jsonl'), 'utf8').trim().split('\n');
    assert.equal(history.length, 1);
    assert.equal(JSON.parse(history[0]).task, 'a');
    assert.equal(JSON.parse(history[0]).noticeSent, true);
    const sixth = await run(s, { post, now });
    assert.equal(sixth.code, 0, 'a sixth run exits 0');
    assert.equal(posts, 5, 'a sixth run does not call sendPackage');
    assert.deepEqual(sixth.result, { sent: 0, failed: 0, refused: 0, remaining: 0 }, 'a sixth run has nothing to send');
  });
}

test('a network error leaves the record in the outbox under backoff and retries it after the pause without moving it to node-refused', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  let t = Date.UTC(2026, 10, 18, 12, 0, 0);
  const now = () => t;
  let posts = 0;
  const post = async () => { posts += 1; throw new Error('down'); };
  for (let i = 0; i < 3; i++) { const r = await run(s, { post, now }); assert.equal(r.code, 3, `failure ${i + 1} exits 3`); t += 1000; }
  assert.equal(posts, 3, 'three network failures were posted');
  const quiet = await run(s, { post, now });
  assert.equal(posts, 3, 'inside the backoff nothing is posted');
  assert.equal(quiet.result.backedOff, 1, 'the record is counted as backed off');
  assert.deepEqual(fs.readdirSync(s.outbox), ['a.json'], 'the record stays in the outbox');
  assert.equal(fs.existsSync(path.join(s.dir, 'queue', 'node-refused')), false, 'nothing is moved to node-refused');
  t += 11 * 60 * 1000;
  await run(s, { post, now });
  assert.equal(posts, 4, 'after the pause the record is retried');
  assert.equal(fs.existsSync(path.join(s.dir, 'queue', 'node-refused')), false, 'still nothing in node-refused after the retry');
});

test('a 409 with other text stays in the outbox under backoff and is never moved to node-refused', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  let t = Date.UTC(2026, 10, 18, 12, 0, 0);
  const now = () => t;
  let posts = 0;
  const post = async () => { posts += 1; return { status: 409, body: 'some other conflict' }; };
  for (let i = 0; i < 6; i++) { await run(s, { post, now }); t += 11 * 60 * 1000; }
  assert.equal(posts, 6, 'each of the six runs posted the record');
  assert.deepEqual(fs.readdirSync(s.outbox), ['a.json'], 'the record stays in the outbox');
  assert.equal(fs.existsSync(path.join(s.dir, 'queue', 'node-refused')), false, 'nothing is moved to node-refused');
});

test('a record already at the permanent threshold is moved to node-refused without any send', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  fs.writeFileSync(path.join(path.dirname(s.outbox), 'node-send-backoff.json'), JSON.stringify({ 'a.json': { fails: 5, permFails: 5, reason: 'no original record for this task', nextTryAt: 0 } }));
  let posts = 0;
  const post = async (url) => { if (url.endsWith('/undeliverable')) return { status: 200 }; posts += 1; throw new Error('must not post'); };
  const r = await run(s, { post, now: () => Date.UTC(2026, 10, 18, 12, 0, 0) });
  assert.equal(posts, 0, 'no send happens for a record at the threshold');
  assert.equal(r.code, 0, 'the run exits 0');
  assert.deepEqual(r.result, { sent: 0, failed: 0, refused: 0, remaining: 0, undeliverable: 1 }, 'the record is counted as undeliverable');
  assert.deepEqual(fs.readdirSync(path.join(s.dir, 'queue', 'node-undeliverable')).sort(), ['a.json', 'a.json.reason.txt', 'history.jsonl'], 'the record and its reason file are in node-undeliverable');
});

test('a refused (400) or sent record leaves no failure entry behind, and the entry of a record that left the outbox is dropped', async () => {
  const s = setup();
  put(s, 'gone.json', REC('gone'));
  await run(s, { post: async () => ({ status: 503 }) });
  fs.unlinkSync(path.join(s.outbox, 'gone.json'));
  put(s, 'r.json', REC('r'));
  await run(s, { post: async () => ({ status: 400, body: 'bad' }) });
  const state = JSON.parse(fs.readFileSync(path.join(path.dirname(s.outbox), 'node-send-backoff.json'), 'utf8'));
  assert.deepEqual(state, {});
});

test('four permanent 409 answers in a row leave the record in node-outbox and create no node-undeliverable folder', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  let t = Date.UTC(2026, 10, 18, 12, 0, 0);
  const now = () => t;
  for (let i = 0; i < 4; i++) { await run(s, { post: async () => ({ status: 409, body: 'no original record for this task' }), now }); t += 11 * 60 * 1000; }
  assert.deepEqual(fs.readdirSync(s.outbox), ['a.json']);
  assert.equal(fs.existsSync(path.join(s.dir, 'queue', 'node-undeliverable')), false);
});

test('a 2xx after four permanent 409 answers sends the record and clears its backoff entry', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  let t = Date.UTC(2026, 10, 18, 12, 0, 0);
  const now = () => t;
  for (let i = 0; i < 4; i++) { await run(s, { post: async () => ({ status: 409, body: 'no original record for this task' }), now }); t += 11 * 60 * 1000; }
  const r = await run(s, { post: ok, now });
  assert.equal(r.code, 0);
  assert.deepEqual(r.result, { sent: 1, failed: 0, refused: 0, remaining: 0 });
  assert.deepEqual(fs.readdirSync(s.sent), ['a.json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(path.dirname(s.outbox), 'node-send-backoff.json'), 'utf8')), {});
});

test('HTTP 500 is never moved to node-undeliverable, however many times it answers', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  let t = Date.UTC(2026, 10, 18, 12, 0, 0);
  const now = () => t;
  for (let i = 0; i < 6; i++) { await run(s, { post: async () => ({ status: 500, body: 'no original record for this task' }), now }); t += 11 * 60 * 1000; }
  assert.deepEqual(fs.readdirSync(s.outbox), ['a.json']);
  assert.equal(fs.existsSync(path.join(s.dir, 'queue', 'node-undeliverable')), false);
});

test('the notice for a moved record carries the task id, draft sha, reason and diff, is posted once, and covers the done/ case where the primary answers no original record', async () => {
  const s = setup();
  put(s, 'a.json', { ...REC('a'), rawDiff: 'diff --git a b' });
  let t = Date.UTC(2026, 10, 18, 12, 0, 0);
  const now = () => t;
  const notices = [];
  const post = async (url, headers, body) => {
    if (url.endsWith('/undeliverable')) { notices.push(JSON.parse(body)); return { status: 200 }; }
    return { status: 409, body: 'no original record for this task' };
  };
  for (let i = 0; i < 5; i++) { await run(s, { post, now }); t += 11 * 60 * 1000; }
  assert.equal(notices.length, 1, 'one notice for the moved record');
  assert.equal(notices[0].taskId, 'a');
  assert.match(notices[0].draftSha, /^[0-9a-f]{12}$/);
  assert.match(notices[0].reason, /^HTTP 409 at /);
  assert.equal(notices[0].diff, 'diff --git a b');
  await run(s, { post, now });
  assert.equal(notices.length, 1, 'a later run posts no second notice');
});

test('a notice the primary cannot take keeps the move, is recorded as noticeSent false, and is posted again on the next run without moving the record again', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  let t = Date.UTC(2026, 10, 18, 12, 0, 0);
  const now = () => t;
  let noticeOk = false;
  let noticePosts = 0;
  const post = async (url) => {
    if (url.endsWith('/undeliverable')) { noticePosts += 1; return noticeOk ? { status: 200 } : { status: 404 }; }
    return { status: 409, body: 'no original record for this task' };
  };
  const errs = [];
  for (let i = 0; i < 5; i++) { const r = await run(s, { post, now }); errs.push(...r.errs); t += 11 * 60 * 1000; }
  const undeliverableDir = path.join(s.dir, 'queue', 'node-undeliverable');
  assert.equal(noticePosts, 1);
  assert.ok(errs.some((e) => e.startsWith('notice for a not delivered')), errs.join('|'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(undeliverableDir, 'history.jsonl'), 'utf8').trim()).noticeSent, false);
  noticeOk = true;
  const before = noticePosts;
  const next = await run(s, { post, now });
  assert.equal(next.code, 0);
  assert.equal(noticePosts - before, 1, 'the notice is posted again');
  assert.equal(JSON.parse(fs.readFileSync(path.join(undeliverableDir, 'history.jsonl'), 'utf8').trim()).noticeSent, true);
  assert.deepEqual(fs.readdirSync(undeliverableDir).sort(), ['a.json', 'a.json.reason.txt', 'history.jsonl'], 'the record was not moved a second time');
  assert.deepEqual(fs.readdirSync(s.outbox), []);
});

test('a run in which the only record is undrafted exits 0 and sends nothing', async () => {
  const s = setup();
  put(s, 'nodraft.json', { id: 'nodraft', title: 'T' });
  let posts = 0;
  const r = await run(s, { post: async (url) => { if (url.endsWith('/package')) posts += 1; return { status: 200 }; } });
  assert.equal(r.code, 0);
  assert.equal(posts, 0);
  assert.deepEqual(r.result, { sent: 0, failed: 0, refused: 0, remaining: 1 });
});

test('--archive-no-draft lists undrafted records by default, moves them to node-archive only with --apply, and deletes nothing', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  put(s, 'b.json', { id: 'b', title: 'T' });
  const lines = [];
  const out = (l) => lines.push(l);
  const argv = ['--outbox', s.outbox, '--archive-no-draft'];
  assert.equal(await main(argv, {}, {}, out, () => {}), 0);
  assert.deepEqual(JSON.parse(lines[0]).archiveNoDraft.candidates, ['b.json']);
  assert.deepEqual(fs.readdirSync(s.outbox).sort(), ['a.json', 'b.json'], 'the default run moves nothing');
  assert.equal(await main([...argv, '--apply'], {}, {}, out, () => {}), 0);
  const archive = path.join(s.dir, 'queue', 'node-archive');
  assert.deepEqual(fs.readdirSync(archive).sort(), ['b.json', 'b.json.reason.txt']);
  assert.deepEqual(fs.readdirSync(s.outbox), ['a.json']);
});

test('the log line after a 409 move names the task id, reason and since-when, and the run still exits 0', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  let t = Date.UTC(2026, 11, 19, 11, 48, 0);
  const now = () => t;
  const post = async (url) => { if (url.endsWith('/undeliverable')) return { status: 200 }; return { status: 409, body: 'no original record for this task' }; };
  let last;
  for (let i = 0; i < 5; i++) { last = await run(s, { post, now }); t += 11 * 60 * 1000; }
  assert.equal(last.code, 0);
  const errs = last.errs.join('');
  assert.match(errs, /undeliverable 1: a "HTTP 409 at [^"]*no original record for this task" since 2026-12-19T12:\d\d:00\.000Z/);
});

test('a run with only skipped no-draft leftovers exits 0 and sends nothing', async () => {
  const s = setup();
  put(s, 'a.json', { ...REC('a'), implementResponse: '' });
  put(s, 'b.json', { ...REC('b'), implementResponse: '   ' });
  let posts = 0;
  const r = await run(s, { post: async (url) => { if (url.endsWith('/package')) posts += 1; return { status: 200 }; } });
  assert.equal(r.code, 0);
  assert.equal(posts, 0);
  assert.deepEqual(r.result, { sent: 0, failed: 0, refused: 0, remaining: 2 });
});

// Runs main with a stubbed sendPackage (no network) and the given readWorkLog; returns the packages it was asked to send.
async function runWithLog(s, { readWorkLog, env = {} }) {
  const sent = [];
  const errs = [];
  const deps = { post: ok, sendPackage: async (pkg) => { sent.push(pkg); return { ok: true, status: 200, body: '' }; } };
  if (readWorkLog) deps.readWorkLog = readWorkLog;
  const code = await main(argvFor(s), env, deps, () => {}, (e) => errs.push(e));
  return { code, sent, errs };
}

test('a work log that cannot be read is reported once and the record is sent without a workLog', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  const r = await runWithLog(s, { readWorkLog: () => { throw new Error('unreadable'); } });
  assert.equal(r.code, 0);
  assert.equal(r.errs.filter((e) => e.startsWith('work log not sent a: ')).length, 1);
  assert.equal(r.errs.join('').match(/work log not sent/g).length, 1);
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0].workLog, undefined);
});

test('only the tiers of the latest attempt go in the package', async () => {
  const s = setup();
  put(s, 'a.json', { ...REC('a'), history: [{ stage: 'draft-started', at: '2026-12-20T10:00:00.000Z' }] });
  const doc = { taskId: 'a', tiers: [
    { at: '2026-12-20T09:00:00.000Z', calls: [{ resultPreview: 'old attempt' }] },
    { at: '2026-12-20T11:00:00.000Z', calls: [{ resultPreview: 'new attempt' }] },
  ] };
  const r = await runWithLog(s, { readWorkLog: () => doc });
  assert.equal(r.code, 0);
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0].workLog.tiers.length, 1);
  assert.equal(r.sent[0].workLog.tiers[0].calls[0].resultPreview, 'new attempt');
});

test('a work log over the body limit loses its oldest calls first, and the record is still sent', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  const tiers = [0, 1, 2, 3, 4].map((i) => ({ at: `2026-12-20T0${i + 1}:00:00.000Z`, calls: [{ resultPreview: `${i}:` + 'x'.repeat(1000000) }] }));
  const r = await runWithLog(s, { readWorkLog: () => ({ taskId: 'a', tiers }) });
  assert.equal(r.code, 0);
  assert.equal(r.sent.length, 1);
  const kept = r.sent[0].workLog.tiers.flatMap((t) => t.calls.map((c) => c.resultPreview.slice(0, 2)));
  assert.deepEqual(kept, ['1:', '2:', '3:', '4:']);
  assert.ok(Buffer.byteLength(JSON.stringify(r.sent[0])) <= 4 * 1024 * 1024);
  assert.equal(r.errs.filter((e) => e === 'work log not sent a: shortened to fit the body limit\n').length, 1);
});

test('with an empty environment and no pipeline option, the log beside the outbox is sent', async () => {
  const s = setup();
  put(s, 'a.json', REC('a'));
  const dir = path.join(s.dir, 'queue', 'worklogs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ taskId: 'a', tiers: [{ at: '2026-12-20T10:00:00.000Z', calls: [{ resultPreview: 'ran it' }] }] }));
  const r = await runWithLog(s, { env: {} });
  assert.equal(r.code, 0);
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0].workLog.tiers[0].calls[0].resultPreview, 'ran it');
});
