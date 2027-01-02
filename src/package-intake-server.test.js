'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { createServer, refusal, replaceWithDraft } = require('./package-intake-server.js');
const { registerNode } = require('./node-registry.js');
const { lendLease, leaseFor } = require('./lease-ledger.js');
const { buildPackage, buildRecordPackage } = require('./review-package.js');

const SHA = 'c'.repeat(40);
const RECORD = { id: 'HUB1-05-x', title: 'T', rawDiff: 'diff', localVotes: [1], history: [2] };

function setup({ address = '' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'package-intake-'));
  const env = { HOME: dir, AGENT_MANAGER_NODES_DIR: path.join(dir, 'nodes'), AGENT_MANAGER_PIPELINE_DIR: path.join(dir, 'pipeline'), AGENT_MANAGER_PROJECTS_REGISTRY_PATH: path.join(dir, 'projects.json') };
  const { token } = registerNode({ id: 'grimm', address, cores: 4, ramGb: 15, concurrencyCap: 2 }, env);
  registerNode({ id: 'other', address: '', cores: 4, ramGb: 15, concurrencyCap: 2 }, env);
  const pkg = buildPackage({ record: RECORD, nodeId: 'grimm', branch: 'agent/x', sha: SHA, now: Date.UTC(2026, 10, 11) });
  return { dir, env, token, pkg, notices: [] };
}

async function start(s) {
  const server = createServer({ env: s.env, send: async (m) => { s.notices.push(m); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}

function call(port, { method = 'POST', url = '/package', token, body, headers: extra } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
    const headers = { 'Content-Length': Buffer.byteLength(data) };
    if (token) headers.Authorization = `Bearer ${token}`;
    Object.assign(headers, extra);
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: (() => { try { return JSON.parse(text); } catch (e) { return null; } })() }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

const stored = (s) => path.join(s.env.AGENT_MANAGER_PIPELINE_DIR, 'queue', 'node-packages', 'HUB1-05-x.json');

test('a good package from a node holding the lease is stored, the lease is returned and one summary notice is sent', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  const srv = await start(s);
  try {
    const r = await call(srv.port, { token: s.token, body: s.pkg });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, taskId: 'HUB1-05-x' });
    assert.deepEqual(JSON.parse(fs.readFileSync(stored(s), 'utf8')), s.pkg);
    assert.equal(leaseFor('HUB1-05-x', s.env).state, 'returned');
    assert.equal(s.notices.length, 1);
    assert.equal(s.notices[0].level, 'summary');
    assert.equal(s.notices[0].key, 'node-package:HUB1-05-x');
    assert.ok(!r.text.includes(s.token));
  } finally { await srv.close(); }
});

test('a resend replaces the stored package and still answers 200', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  const srv = await start(s);
  try {
    assert.equal((await call(srv.port, { token: s.token, body: s.pkg })).status, 200);
    const again = { ...s.pkg, branch: 'agent/y' };
    assert.equal((await call(srv.port, { token: s.token, body: again })).status, 200);
    assert.equal(JSON.parse(fs.readFileSync(stored(s), 'utf8')).branch, 'agent/y');
  } finally { await srv.close(); }
});

test('401 for a missing, wrong, another node\'s or unknown-node token, and a non-object body; nothing is stored', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  const other = registerNode({ id: 'other', address: '', cores: 4, ramGb: 15, concurrencyCap: 2 }, s.env, { rotate: true }).token;
  const srv = await start(s);
  try {
    for (const [token, body] of [[undefined, s.pkg], ['wrong', s.pkg], [other, s.pkg], [s.token, { ...s.pkg, nodeId: 'ghost' }], [s.token, []], [s.token, 'null'], [s.token, { ...s.pkg, nodeId: 5 }]]) {
      const r = await call(srv.port, { token, body });
      assert.equal(r.status, 401, JSON.stringify([token, body]).slice(0, 60));
    }
    assert.equal(fs.existsSync(stored(s)), false);
    assert.equal(leaseFor('HUB1-05-x', s.env).state, 'lent');
  } finally { await srv.close(); }
});

test('403 when the node was registered with another address; nothing is stored', async () => {
  const s = setup({ address: '10.9.9.9' });
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  const srv = await start(s);
  try {
    assert.equal((await call(srv.port, { token: s.token, body: s.pkg })).status, 403);
    assert.equal(fs.existsSync(stored(s)), false);
  } finally { await srv.close(); }
  const s2 = setup({ address: '127.0.0.1' });
  lendLease('HUB1-05-x', 'grimm', { env: s2.env });
  const srv2 = await start(s2);
  try { assert.equal((await call(srv2.port, { token: s2.token, body: s2.pkg })).status, 200); } finally { await srv2.close(); }
});

test('400 for junk JSON, an invalid package (each with its reason) and an unsafe task id', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  const srv = await start(s);
  try {
    assert.equal((await call(srv.port, { token: s.token, body: '{nope' })).status, 400);
    const bad = [{ ...s.pkg, version: 2 }, { ...s.pkg, sha: 'abc' }, { ...s.pkg, branch: 'main' }, { ...s.pkg, taskId: 'zzz' }, { ...s.pkg, record: null }];
    for (const body of bad) {
      const r = await call(srv.port, { token: s.token, body });
      assert.equal(r.status, 400);
      assert.ok(r.json.error.length > 0);
    }
    const evil = { ...s.pkg, taskId: '../evil', record: { ...s.pkg.record, id: '../evil' } };
    const r = await call(srv.port, { token: s.token, body: evil });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /task id/);
    assert.equal(fs.existsSync(path.join(s.env.AGENT_MANAGER_PIPELINE_DIR, 'queue')), false);
  } finally { await srv.close(); }
});

test('409 when the task has no lease or the lease belongs to another node; nothing stored and the other lease stays lent', async () => {
  const s = setup();
  const srv = await start(s);
  try {
    assert.equal((await call(srv.port, { token: s.token, body: s.pkg })).status, 409);
    lendLease('HUB1-05-x', 'other', { env: s.env });
    assert.equal((await call(srv.port, { token: s.token, body: s.pkg })).status, 409);
    assert.equal(fs.existsSync(stored(s)), false);
    assert.equal(leaseFor('HUB1-05-x', s.env).state, 'lent');
  } finally { await srv.close(); }
});

test('404 for other paths and 405 for other methods on /package', async () => {
  const s = setup();
  const srv = await start(s);
  try {
    assert.equal((await call(srv.port, { url: '/x', token: s.token, body: s.pkg })).status, 404);
    assert.equal((await call(srv.port, { method: 'GET' })).status, 405);
    assert.equal((await call(srv.port, { method: 'DELETE' })).status, 405);
  } finally { await srv.close(); }
});

test('a body over 4 MB is a 400 with the connection closed and nothing stored; one just under is accepted', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  const srv = await start(s);
  try {
    const big = { ...s.pkg, record: { ...s.pkg.record, pad: 'a'.repeat(4 * 1024 * 1024 + 10) } };
    const over = await call(srv.port, { token: s.token, body: big }).catch(() => ({ status: 400, headers: { connection: 'close' } }));
    assert.equal(over.status, 400);
    assert.equal(over.headers.connection, 'close');
    assert.equal(fs.existsSync(stored(s)), false);
    const near = { ...s.pkg, record: { ...s.pkg.record, pad: 'a'.repeat(4 * 1024 * 1024 - 5000) } };
    assert.equal((await call(srv.port, { token: s.token, body: near })).status, 200);
  } finally { await srv.close(); }
});

test('a failing notifier never changes the 200', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  const server = createServer({ env: s.env, send: async () => { throw new Error('ntfy down'); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try { assert.equal((await call(server.address().port, { token: s.token, body: s.pkg })).status, 200); } finally { server.close(); server.closeAllConnections(); }
});

test('createServer needs a pipeline dir, the program exits 2 without one, and refusal() explains itself', () => {
  assert.throws(() => createServer({ env: { HOME: '/x' } }), /PIPELINE_DIR/);
  const r = spawnSync(process.execPath, [path.join(__dirname, 'package-intake-server.js')], { env: { PATH: process.env.PATH, HOME: os.tmpdir() }, encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /PIPELINE_DIR/);
  assert.equal(refusal(buildPackage({ record: RECORD, nodeId: 'grimm', branch: 'agent/x', sha: SHA })), '');
  assert.match(refusal({}), /version/);
});

test('a recorded result handed to replaceWithDraft closes the original in queue/done with no leasedTo and the handler detail as a history line, and creates nothing in review', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'package-intake-recorded-'));
  const pipeline = path.join(dir, 'pipeline');
  const original = path.join(pipeline, 'queue', 'pending', 'HUB1-05-x.json');
  fs.mkdirSync(path.dirname(original), { recursive: true });
  fs.writeFileSync(original, JSON.stringify({ id: 'HUB1-05-x', title: 'T', leasedTo: 'grimm' }));
  const record = { id: 'HUB1-05-x', title: 'T', terminalDisposition: 'recorded', leasedTo: 'grimm', history: [{ stage: 'draft-done' }] };
  const pkg = buildRecordPackage({ record, nodeId: 'grimm', now: Date.UTC(2026, 10, 11) });
  pkg.handlerDetail = 'script handler finished';
  replaceWithDraft(pipeline, original, pkg, Date.UTC(2026, 10, 11));
  assert.equal(fs.existsSync(original), false);
  assert.equal(fs.existsSync(path.join(pipeline, 'queue', 'review')), false);
  const closed = JSON.parse(fs.readFileSync(path.join(pipeline, 'queue', 'done', 'HUB1-05-x.json'), 'utf8'));
  assert.equal('leasedTo' in closed, false);
  assert.equal(closed.fromNode, 'grimm');
  assert.equal(closed.terminalDisposition, 'recorded');
  assert.equal(closed.history[closed.history.length - 1].detail, 'script handler finished');
  fs.rmSync(dir, { recursive: true, force: true });
});

const DRAFT = { id: 'HUB1-05-x', title: 'T', rawDiff: 'diff --git a b', implementResponse: 'did it', status: 'drafting', leasedTo: 'grimm', localVotes: [1], history: [{ stage: 'draft-done' }] };

function seedOriginal(s, queue, extra = {}) {
  const dir = path.join(s.env.AGENT_MANAGER_PIPELINE_DIR, 'queue', queue);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'HUB1-05-x.json');
  fs.writeFileSync(file, JSON.stringify({ id: 'HUB1-05-x', title: 'T', leasedTo: 'grimm', ...extra }));
  return file;
}

const reviewFile = (s) => path.join(s.env.AGENT_MANAGER_PIPELINE_DIR, 'queue', 'review', 'HUB1-05-x.json');

for (const queue of ['pending', 'adhoc']) {
  test(`a version 2 package replaces the leased original in queue/${queue}: the node's record lands in queue/review, the original is gone, the lease is returned`, async () => {
    const s = setup();
    lendLease('HUB1-05-x', 'grimm', { env: s.env });
    const original = seedOriginal(s, queue);
    const pkg = buildRecordPackage({ record: DRAFT, nodeId: 'grimm', now: Date.UTC(2026, 10, 11) });
    const srv = await start(s);
    try {
      const r = await call(srv.port, { token: s.token, body: pkg });
      assert.equal(r.status, 200);
      assert.deepEqual(r.json, { ok: true, taskId: 'HUB1-05-x' });
      assert.equal(fs.existsSync(original), false);
      const draft = JSON.parse(fs.readFileSync(reviewFile(s), 'utf8'));
      assert.equal(draft.status, 'needs-review');
      assert.equal(draft.fromNode, 'grimm');
      assert.equal('leasedTo' in draft, false);
      assert.equal(draft.rawDiff, 'diff --git a b');
      assert.equal(draft.implementResponse, 'did it');
      assert.equal(draft.history.length, 1);
      assert.equal(draft.history[0].stage, 'node-draft-received');
      assert.equal(draft.history[0].detail, 'drafted on grimm');
      assert.match(draft.history[0].at, /^\d{4}-\d\d-\d\dT/);
      assert.deepEqual(JSON.parse(fs.readFileSync(stored(s), 'utf8')), pkg);
      assert.equal(leaseFor('HUB1-05-x', s.env).state, 'returned');
      assert.equal(s.notices.length, 1);
      assert.doesNotMatch(s.notices[0].text, /undefined/);
    } finally { await srv.close(); }
  });
}

test('a version 2 package whose original is gone is a 409: nothing is stored or filed and the lease is still held', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  const srv = await start(s);
  try {
    const r = await call(srv.port, { token: s.token, body: buildRecordPackage({ record: DRAFT, nodeId: 'grimm' }) });
    assert.equal(r.status, 409);
    assert.match(r.json.error, /original/);
    assert.equal(fs.existsSync(stored(s)), false);
    assert.equal(fs.existsSync(reviewFile(s)), false);
    assert.equal(leaseFor('HUB1-05-x', s.env).state, 'lent');
    assert.equal(s.notices.length, 0);
  } finally { await srv.close(); }
});

test('a version 2 package whose original file belongs to a different task id is a 409 and the file is left alone', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  const original = seedOriginal(s, 'pending', { id: 'HUB9-09-y' });
  const srv = await start(s);
  try {
    assert.equal((await call(srv.port, { token: s.token, body: buildRecordPackage({ record: DRAFT, nodeId: 'grimm' }) })).status, 409);
    assert.equal(fs.existsSync(original), true);
    const broken = seedOriginal(s, 'adhoc');
    fs.writeFileSync(broken, '{not json');
    assert.equal((await call(srv.port, { token: s.token, body: buildRecordPackage({ record: DRAFT, nodeId: 'grimm' }) })).status, 409);
    assert.equal(fs.existsSync(broken), true);
  } finally { await srv.close(); }
});

test('a version 2 package from a node that does not hold the lease is a 409 and the original stays where it is', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'other', { env: s.env });
  const original = seedOriginal(s, 'pending');
  const srv = await start(s);
  try {
    assert.equal((await call(srv.port, { token: s.token, body: buildRecordPackage({ record: DRAFT, nodeId: 'grimm' }) })).status, 409);
    assert.equal(fs.existsSync(original), true);
    assert.equal(fs.existsSync(reviewFile(s)), false);
  } finally { await srv.close(); }
});

test('a version 2 package without a diff is a 400 and a version 1 package still only stores and returns the lease, leaving queue/review alone', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  const original = seedOriginal(s, 'pending');
  const srv = await start(s);
  try {
    const noDiff = buildRecordPackage({ record: { ...DRAFT, rawDiff: '' }, nodeId: 'grimm' });
    assert.equal((await call(srv.port, { token: s.token, body: noDiff })).status, 400);
    assert.equal(fs.existsSync(original), true);
    const r = await call(srv.port, { token: s.token, body: s.pkg });
    assert.equal(r.status, 200);
    assert.equal(fs.existsSync(original), true);
    assert.equal(fs.existsSync(reviewFile(s)), false);
    assert.equal(leaseFor('HUB1-05-x', s.env).state, 'returned');
    assert.match(s.notices[0].text, /agent\/x/);
  } finally { await srv.close(); }
});

test('a hand-built version 2 package that still carries a lease stamp and a history keeps its history, gains the received entry and loses the stamp', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  seedOriginal(s, 'pending');
  const pkg = { version: 2, kind: 'record', taskId: 'HUB1-05-x', nodeId: 'grimm', builtAt: 'x', record: { ...DRAFT, history: [{ stage: 'draft-done' }], leasedTo: 'grimm' } };
  const srv = await start(s);
  try {
    assert.equal((await call(srv.port, { token: s.token, body: pkg })).status, 200);
    const draft = JSON.parse(fs.readFileSync(reviewFile(s), 'utf8'));
    assert.equal('leasedTo' in draft, false);
    assert.deepEqual(draft.history.map((h) => h.stage), ['draft-done', 'node-draft-received']);
  } finally { await srv.close(); }
});

const needsClarificationFile = (s) => path.join(s.env.AGENT_MANAGER_PIPELINE_DIR, 'queue', 'needs-clarification', 'HUB1-05-x.json');

const STOP_RECORD = { id: 'HUB1-05-x', title: 'T', status: 'drafting', leasedTo: 'grimm', needsClarification: { reason: 'which branch to use?', openQuestions: ['main', 'develop'] }, localVotes: [1], history: [{ stage: 'draft-done' }] };

test('a stop record for a leased task returns 200 and routes to needs-clarification with node-stop-received, the original is gone, the lease is returned and marked blocked', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  seedOriginal(s, 'pending');
  const pkg = buildRecordPackage({ record: STOP_RECORD, nodeId: 'grimm', now: Date.UTC(2026, 10, 11) });
  const srv = await start(s);
  try {
    const r = await call(srv.port, { token: s.token, body: pkg });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, taskId: 'HUB1-05-x' });
    assert.equal(fs.existsSync(path.join(s.env.AGENT_MANAGER_PIPELINE_DIR, 'queue', 'pending', 'HUB1-05-x.json')), false);
    assert.equal(fs.existsSync(reviewFile(s)), false);
    const landed = JSON.parse(fs.readFileSync(needsClarificationFile(s), 'utf8'));
    assert.equal(landed.needsClarification.reason, 'which branch to use?');
    assert.deepEqual(landed.needsClarification.openQuestions, ['main', 'develop']);
    assert.equal('leasedTo' in landed, false);
    assert.equal(landed.fromNode, 'grimm');
    assert.equal(landed.status, 'drafting');
    assert.equal(landed.history.length, 1);
    assert.equal(landed.history[0].stage, 'node-stop-received');
    assert.equal(landed.history[0].detail, 'stopped on grimm: which branch to use?');
    assert.match(landed.history[0].at, /^\d{4}-\d\d-\d\dT/);
    assert.deepEqual(JSON.parse(fs.readFileSync(stored(s), 'utf8')), pkg);
    assert.equal(leaseFor('HUB1-05-x', s.env).state, 'returned');
    assert.equal(leaseFor('HUB1-05-x', s.env).lastEvent, 'blocked');
    assert.match(leaseFor('HUB1-05-x', s.env).lastEventAt, /^\d{4}-\d\d-\d\dT/);
    assert.equal(s.notices.length, 1);
    assert.equal(s.notices[0].level, 'summary');
    assert.equal(s.notices[0].key, 'node-package:HUB1-05-x');
    assert.match(s.notices[0].title, /stopped/);
  } finally { await srv.close(); }
});

test('a draft for a task that sits in another project\'s pipeline lands in THAT pipeline\'s queue/review, not the intake server\'s', async () => {
  const s = setup();
  const other = path.join(s.dir, 'other-project-pipeline');
  s.env.AGENT_MANAGER_NODE_PIPELINE_DIRS = other;
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  fs.mkdirSync(path.join(other, 'queue', 'adhoc'), { recursive: true });
  fs.writeFileSync(path.join(other, 'queue', 'adhoc', 'HUB1-05-x.json'), JSON.stringify({ id: 'HUB1-05-x', title: 'T', status: 'pending' }));
  const pkg = buildRecordPackage({ record: DRAFT, nodeId: 'grimm', now: Date.UTC(2026, 10, 11) });
  const srv = await start(s);
  try {
    const r = await call(srv.port, { token: s.token, body: pkg });
    assert.equal(r.status, 200);
    assert.equal(fs.existsSync(path.join(other, 'queue', 'adhoc', 'HUB1-05-x.json')), false, 'the original is replaced');
    const landed = JSON.parse(fs.readFileSync(path.join(other, 'queue', 'review', 'HUB1-05-x.json'), 'utf8'));
    assert.equal(landed.status, 'needs-review');
    assert.equal(fs.existsSync(path.join(s.env.AGENT_MANAGER_PIPELINE_DIR, 'queue', 'review', 'HUB1-05-x.json')), false, 'nothing is filed in the intake server\'s own review queue');
  } finally { await srv.close(); }
});

test('pipelineOfOriginal reads the pipeline from <pipeline>/queue/<sub>/<name>.json and falls back for any other shape', () => {
  const { pipelineOfOriginal } = require('./package-intake-server.js');
  assert.equal(pipelineOfOriginal('/p/proj-pipeline/queue/adhoc/t.json', '/fb'), '/p/proj-pipeline');
  assert.equal(pipelineOfOriginal('/p/proj-pipeline/queue/pending/t.json', '/fb'), '/p/proj-pipeline');
  assert.equal(pipelineOfOriginal('/p/proj-pipeline/other/adhoc/t.json', '/fb'), '/fb');
  assert.equal(pipelineOfOriginal('/t.json', '/fb'), '/fb');
});

test('a normal record still lands in queue/review unchanged: no regression for the draft path', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  seedOriginal(s, 'adhoc');
  const pkg = buildRecordPackage({ record: DRAFT, nodeId: 'grimm', now: Date.UTC(2026, 10, 11) });
  const srv = await start(s);
  try {
    const r = await call(srv.port, { token: s.token, body: pkg });
    assert.equal(r.status, 200);
    assert.equal(fs.existsSync(path.join(s.env.AGENT_MANAGER_PIPELINE_DIR, 'queue', 'adhoc', 'HUB1-05-x.json')), false);
    const landed = JSON.parse(fs.readFileSync(reviewFile(s), 'utf8'));
    assert.equal(landed.status, 'needs-review');
    assert.equal(landed.fromNode, 'grimm');
    assert.equal(landed.rawDiff, 'diff --git a b');
    assert.equal(landed.history[0].stage, 'node-draft-received');
    assert.equal(landed.history[0].detail, 'drafted on grimm');
    assert.equal(leaseFor('HUB1-05-x', s.env).state, 'returned');
    assert.equal(leaseFor('HUB1-05-x', s.env).lastEvent, undefined);
    assert.equal(fs.existsSync(needsClarificationFile(s)), false);
  } finally { await srv.close(); }
});

test('a stop-shaped record for an unleased task returns 409: nothing is stored or filed', async () => {
  const s = setup();
  seedOriginal(s, 'pending');
  const pkg = buildRecordPackage({ record: STOP_RECORD, nodeId: 'grimm', now: Date.UTC(2026, 10, 11) });
  const srv = await start(s);
  try {
    const r = await call(srv.port, { token: s.token, body: pkg });
    assert.equal(r.status, 409);
    assert.match(r.json.error, /no lease/);
    assert.equal(fs.existsSync(stored(s)), false);
    assert.equal(fs.existsSync(reviewFile(s)), false);
    assert.equal(fs.existsSync(needsClarificationFile(s)), false);
    assert.equal(s.notices.length, 0);
  } finally { await srv.close(); }
});

// --- filings (kind 'filing'): a node asks the primary to queue a task; duplicates are dismissed, a missing title is refused ---

const filing = (over = {}) => ({ kind: 'filing', nodeId: 'grimm', title: 'Fix the widget spin', description: 'The widget spins forever when the queue is empty and nothing reports why.', ...over });
const adhocDir = (s) => path.join(s.env.AGENT_MANAGER_PIPELINE_DIR, 'queue', 'adhoc');
function withDomains(s) {
  fs.mkdirSync(s.env.AGENT_MANAGER_PIPELINE_DIR, { recursive: true });
  fs.writeFileSync(path.join(s.env.AGENT_MANAGER_PIPELINE_DIR, 'task-domains.json'), JSON.stringify({ adhoc: {} }));
  return s;
}

test('a second identical filing is dismissed: the matched id comes back and no second task is created', async () => {
  const s = withDomains(setup());
  const srv = await start(s);
  try {
    const first = await call(srv.port, { token: s.token, body: filing() });
    assert.equal(first.status, 200);
    assert.equal(first.json.ok, true);
    const id = first.json.taskId;
    assert.equal(fs.readdirSync(adhocDir(s)).length, 1);
    const second = await call(srv.port, { token: s.token, body: filing() });
    assert.equal(second.status, 200);
    assert.equal(second.json.taskId, id);
    assert.equal(second.json.dismissedAsDuplicateOf, id);
    assert.equal(fs.readdirSync(adhocDir(s)).length, 1);
  } finally { await srv.close(); }
});

test('a filing keeps its description on the queued task and a record premium provenance marks the task premium', async () => {
  const s = withDomains(setup());
  const srv = await start(s);
  const records = () => fs.readdirSync(adhocDir(s)).map((f) => JSON.parse(fs.readFileSync(path.join(adhocDir(s), f), 'utf8')));
  try {
    const plain = await call(srv.port, { token: s.token, body: filing({ description: 'Spins forever on empty queues.' }) });
    assert.equal(plain.status, 200);
    const plainRec = records().find((r) => r.title === 'Fix the widget spin');
    assert.ok(plainRec);
    assert.equal(plainRec.promptContext.rawText, 'Spins forever on empty queues.');
    assert.equal(plainRec.promptContext.raisedFrom, 'node:grimm');
    const premium = await call(srv.port, { token: s.token, body: filing({ title: 'Rotate the agent logs weekly', description: 'Rotate logs weekly.', record: { premiumSetBy: 'chat-queue' } }) });
    assert.equal(premium.status, 200);
    const premiumRec = records().find((r) => r.title === 'Rotate the agent logs weekly');
    assert.ok(premiumRec);
    assert.equal(premiumRec.promptContext.rawText, 'Rotate logs weekly.');
    assert.equal(premiumRec.premiumPriority, true);
    assert.equal(premiumRec.premiumSetBy, 'chat-queue');
  } finally { await srv.close(); }
});

test('a filing whose title matches a live pending task (ignoring case and surrounding space) is dismissed with that id and queues nothing', async () => {
  const s = withDomains(setup());
  const pending = path.join(s.env.AGENT_MANAGER_PIPELINE_DIR, 'queue', 'pending');
  fs.mkdirSync(pending, { recursive: true });
  fs.writeFileSync(path.join(pending, 'HUB1-07-p.json'), JSON.stringify({ id: 'HUB1-07-p', title: '  Fix The Widget Spin  ' }));
  const srv = await start(s);
  try {
    const r = await call(srv.port, { token: s.token, body: filing({ title: 'fix the widget spin' }) });
    assert.equal(r.status, 200);
    assert.equal(r.json.dismissedAsDuplicateOf, 'HUB1-07-p');
    assert.equal(r.json.taskId, 'HUB1-07-p');
    assert.equal(fs.existsSync(adhocDir(s)), false);
  } finally { await srv.close(); }
});

test('a filing with no title is a 400 and queues nothing', async () => {
  const s = setup();
  const srv = await start(s);
  try {
    const r = await call(srv.port, { token: s.token, body: filing({ title: '   ' }) });
    assert.equal(r.status, 400);
    assert.equal(fs.existsSync(adhocDir(s)), false);
  } finally { await srv.close(); }
});

test('a version 2 package without kind and without a lease is still a 409', async () => {
  const s = setup();
  const srv = await start(s);
  try {
    const pkg = buildRecordPackage({ record: DRAFT_RECORD, nodeId: 'grimm', now: Date.UTC(2026, 10, 11) });
    assert.equal(pkg.kind, 'record');
    const r = await call(srv.port, { token: s.token, body: pkg });
    assert.equal(r.status, 409);
  } finally { await srv.close(); }
});

// GET /code/latest: the list wok published, read-only and token checked.
const PUBLISHED = [{ repo: 'agent-manager', sha: 'd'.repeat(40), bundle: 'agent-manager-dddddddd.bundle', branch: 'master' }];
const publishDir = (s) => path.join(s.env.AGENT_MANAGER_PIPELINE_DIR, 'code-publish');
function publish(s, content) {
  fs.mkdirSync(publishDir(s), { recursive: true });
  fs.writeFileSync(path.join(publishDir(s), 'latest.json'), typeof content === 'string' ? content : JSON.stringify(content));
}
const getLatest = (srv, s, extra = {}) => call(srv.port, { method: 'GET', url: '/code/latest', token: s.token, headers: { 'X-Node-Id': 'grimm' }, ...extra });

test('GET /code/latest with a valid token and node id answers 200 with the published list', async () => {
  const s = setup();
  publish(s, PUBLISHED);
  const srv = await start(s);
  try {
    const r = await getLatest(srv, s);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, PUBLISHED);
  } finally { await srv.close(); }
});

test('GET /code/latest reads AGENT_MANAGER_CODE_PUBLISH_DIR when it is set', async () => {
  const s = setup();
  const other = path.join(s.dir, 'elsewhere');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, 'latest.json'), JSON.stringify(PUBLISHED));
  s.env.AGENT_MANAGER_CODE_PUBLISH_DIR = other;
  const srv = await start(s);
  try {
    assert.deepEqual((await getLatest(srv, s)).json, PUBLISHED);
  } finally { await srv.close(); }
});

test('GET /code/latest is a 401 for a wrong token, a missing token, a missing node id and another node\'s token with this node\'s id', async () => {
  const s = setup();
  publish(s, PUBLISHED);
  const srv = await start(s);
  try {
    assert.equal((await getLatest(srv, s, { token: 'wrong' })).status, 401);
    assert.equal((await getLatest(srv, s, { token: undefined })).status, 401);
    assert.equal((await getLatest(srv, s, { headers: {} })).status, 401);
    const otherToken = registerNode({ id: 'third', address: '', cores: 1, ramGb: 1, concurrencyCap: 1 }, s.env).token;
    assert.equal((await getLatest(srv, s, { token: otherToken })).status, 401);
    assert.equal((await getLatest(srv, s, { headers: { 'X-Node-Id': 'nobody' } })).status, 401);
  } finally { await srv.close(); }
});

test('GET /code/latest is a 403 from an address other than the registered one', async () => {
  const s = setup({ address: '10.9.9.9' });
  publish(s, PUBLISHED);
  const srv = await start(s);
  try {
    const r = await getLatest(srv, s);
    assert.equal(r.status, 403);
    assert.equal(r.text.includes('dddddddd'), false);
  } finally { await srv.close(); }
});

test('other methods on /code/latest are a 405', async () => {
  const s = setup();
  publish(s, PUBLISHED);
  const srv = await start(s);
  try {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      assert.equal((await call(srv.port, { method, url: '/code/latest', token: s.token, headers: { 'X-Node-Id': 'grimm' }, body: {} })).status, 405);
    }
  } finally { await srv.close(); }
});

test('GET /code/latest is a 503 nothing published when the file is missing, unparsable or not a list', async () => {
  const s = setup();
  const srv = await start(s);
  try {
    let r = await getLatest(srv, s);
    assert.equal(r.status, 503);
    assert.equal(r.json.error, 'nothing published');
    publish(s, '{not json');
    assert.equal((await getLatest(srv, s)).status, 503);
    publish(s, { sha: 'd'.repeat(40) });
    assert.equal((await getLatest(srv, s)).status, 503);
  } finally { await srv.close(); }
});

test('another path under /code is still a 404 and the existing POST /package route is unchanged', async () => {
  const s = setup();
  publish(s, PUBLISHED);
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  const srv = await start(s);
  try {
    assert.equal((await call(srv.port, { method: 'GET', url: '/code/other', token: s.token, headers: { 'X-Node-Id': 'grimm' } })).status, 404);
    assert.equal((await call(srv.port, { method: 'GET', url: '/code', token: s.token, headers: { 'X-Node-Id': 'grimm' } })).status, 404);
    assert.equal((await call(srv.port, { token: s.token, body: s.pkg })).status, 200);
  } finally { await srv.close(); }
});

// --- FF-10: a package from a node holding a live dispatch claim is accepted, and its dispatch entry is removed ---

const crypto = require('node:crypto');
const { recordHeartbeat } = require('./node-registry.js');
const { writeQueue, readQueue } = require('./dispatch-queue-store.js');

function withDispatchQueue(entries, fn) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'intake-dispatch-')), 'dispatch-queue.json');
  const saved = process.env.AGENT_MANAGER_DISPATCH_QUEUE;
  process.env.AGENT_MANAGER_DISPATCH_QUEUE = file;
  const restore = () => { if (saved === undefined) delete process.env.AGENT_MANAGER_DISPATCH_QUEUE; else process.env.AGENT_MANAGER_DISPATCH_QUEUE = saved; };
  const done = (v) => { restore(); return v; };
  try {
    if (entries) writeQueue(entries.map((e) => ({ id: crypto.randomUUID(), project: 'p', laneTypes: ['node'], size: 'normal', reason: 'r', ...e })));
    const out = fn(file);
    return out && typeof out.then === 'function' ? out.then(done, (e) => { restore(); throw e; }) : done(out);
  } catch (e) { restore(); throw e; }
}
const claimed = () => { const at = new Date().toISOString(); return { claimedBy: 'grimm', claimedAt: at, takenAt: at }; };

test('a draft from a node with a live dispatch claim (no lease row) is filed in review and its dispatch entry is removed', async () => {
  const s = setup();
  recordHeartbeat({ id: 'grimm' }, s.env, Date.now());
  seedOriginal(s, 'pending');
  const pkg = buildRecordPackage({ record: DRAFT, nodeId: 'grimm', now: Date.UTC(2026, 10, 11) });
  await withDispatchQueue([{ taskId: 'HUB1-05-x', ...claimed() }, { taskId: 'other-task' }], async () => {
    const srv = await start(s);
    try {
      const r = await call(srv.port, { token: s.token, body: pkg });
      assert.equal(r.status, 200);
      assert.equal(JSON.parse(fs.readFileSync(reviewFile(s), 'utf8')).status, 'needs-review');
      assert.deepEqual(readQueue().map((e) => e.taskId), ['other-task']);
      assert.equal(leaseFor('HUB1-05-x', s.env), null, 'no lease row is created');
    } finally { await srv.close(); }
  });
});

test('a stop record from a node with a live dispatch claim goes to needs-clarification and its dispatch entry is removed', async () => {
  const s = setup();
  recordHeartbeat({ id: 'grimm' }, s.env, Date.now());
  seedOriginal(s, 'adhoc');
  const pkg = buildRecordPackage({ record: STOP_RECORD, nodeId: 'grimm', now: Date.UTC(2026, 10, 11) });
  await withDispatchQueue([{ taskId: 'HUB1-05-x', ...claimed() }], async () => {
    const srv = await start(s);
    try {
      const r = await call(srv.port, { token: s.token, body: pkg });
      assert.equal(r.status, 200);
      assert.equal(fs.existsSync(needsClarificationFile(s)), true);
      assert.deepEqual(readQueue(), []);
    } finally { await srv.close(); }
  });
});

test('a dispatch claim held by another node, a stale claim and a claim-less task are each a 409 and nothing is filed', async () => {
  const cases = [
    { name: 'another node', entries: [{ taskId: 'HUB1-05-x', claimedBy: 'other', claimedAt: new Date().toISOString(), takenAt: new Date().toISOString() }], seen: Date.now() },
    { name: 'stale heartbeat', entries: [{ taskId: 'HUB1-05-x', ...claimed() }], seen: Date.now() - 3600 * 1000 },
    { name: 'no entry', entries: [{ taskId: 'unrelated' }], seen: Date.now() },
  ];
  for (const c of cases) {
    const s = setup();
    recordHeartbeat({ id: 'grimm' }, s.env, c.seen);
    recordHeartbeat({ id: 'other' }, s.env, Date.now());
    const original = seedOriginal(s, 'pending');
    const pkg = buildRecordPackage({ record: DRAFT, nodeId: 'grimm', now: Date.UTC(2026, 10, 11) });
    await withDispatchQueue(c.entries, async () => {
      const srv = await start(s);
      try {
        const r = await call(srv.port, { token: s.token, body: pkg });
        assert.equal(r.status, 409, c.name);
        assert.equal(fs.existsSync(original), true, c.name);
        assert.equal(fs.existsSync(reviewFile(s)), false, c.name);
        assert.equal(readQueue().length, c.entries.length, c.name);
      } finally { await srv.close(); }
    });
  }
});

test('a draft that arrives under a lent lease also removes a leftover dispatch entry for the task', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  seedOriginal(s, 'pending');
  const pkg = buildRecordPackage({ record: DRAFT, nodeId: 'grimm', now: Date.UTC(2026, 10, 11) });
  await withDispatchQueue([{ taskId: 'HUB1-05-x' }], async () => {
    const srv = await start(s);
    try {
      assert.equal((await call(srv.port, { token: s.token, body: pkg })).status, 200);
      assert.deepEqual(readQueue(), []);
    } finally { await srv.close(); }
  });
});

test('a task with no dispatch entry leaves the queue file untouched', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  seedOriginal(s, 'pending');
  const pkg = buildRecordPackage({ record: DRAFT, nodeId: 'grimm', now: Date.UTC(2026, 10, 11) });
  await withDispatchQueue([{ taskId: 'someone-else' }], async (file) => {
    const past = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(file, past, past);
    const before = fs.statSync(file).mtimeMs;
    const srv = await start(s);
    try {
      assert.equal((await call(srv.port, { token: s.token, body: pkg })).status, 200);
      assert.equal(fs.statSync(file).mtimeMs, before);
    } finally { await srv.close(); }
  });
});

test('an unreadable dispatch queue file never fails the intake: the draft is still filed', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  seedOriginal(s, 'pending');
  const pkg = buildRecordPackage({ record: DRAFT, nodeId: 'grimm', now: Date.UTC(2026, 10, 11) });
  await withDispatchQueue(null, async (file) => {
    fs.writeFileSync(file, '{not json');
    const srv = await start(s);
    try {
      assert.equal((await call(srv.port, { token: s.token, body: pkg })).status, 200);
      assert.equal(fs.existsSync(reviewFile(s)), true);
    } finally { await srv.close(); }
  });
});

// --- a draft's work log is stored with the draft and counts as the current attempt's evidence ---

const { readWorkLog } = require('./work-log.js');
// get-grounding-source.js reads AGENT_MANAGER_REPO_ROOT when it loads, so give it a temp root first.
if (!process.env.AGENT_MANAGER_REPO_ROOT) process.env.AGENT_MANAGER_REPO_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'intake-repo-root-'));
const { tiersOfCurrentAttempt, extractRecordedToolOutput } = require('./get-grounding-source.js');

function workLogWith(stdout, extra = {}) {
  return { tiers: [{ tier: 'node-agentic', stage: 'implement', calls: [{ tool: 'run_bash', resultPreview: JSON.stringify({ exitCode: 0, stdout }) }] }], ...extra };
}

function draftWithLog(s, workLog) {
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  seedOriginal(s, 'pending');
  return { ...buildRecordPackage({ record: DRAFT, nodeId: 'grimm', now: Date.UTC(2026, 10, 11) }), workLog };
}

test('a work log with a printed label is stored, and the label appears in the evidence get-grounding-source builds for the current attempt', async () => {
  const s = setup();
  const label = `LABEL-${crypto.randomUUID()}`;
  const pkg = draftWithLog(s, workLogWith(`tests ok ${label}`));
  const srv = await start(s);
  try {
    assert.equal((await call(srv.port, { token: s.token, body: pkg })).status, 200);
    const doc = readWorkLog('HUB1-05-x', s.env.AGENT_MANAGER_PIPELINE_DIR);
    assert.ok(doc, 'the work log is stored');
    const draft = JSON.parse(fs.readFileSync(reviewFile(s), 'utf8'));
    const current = tiersOfCurrentAttempt(doc.tiers, draft.history);
    // Transform worklog tiers (tiers[].calls[].resultPreview) into draftAttempts shape
    // (tiers[].toolCallLog[].result.stdout) so extractRecordedToolOutput can read them.
    const forExtraction = current.map((tier) => ({
      ...tier,
      toolCallLog: (tier.calls || []).map((call) => ({
        ...call,
        result: call.resultPreview ? JSON.parse(call.resultPreview) : {},
      })),
    }));
    const evidence = extractRecordedToolOutput([{ tiers: forExtraction }]).join('\n');
    assert.ok(evidence.includes(label), 'the label is in the evidence');
  } finally { await srv.close(); }
});

test('a work log for another task is not stored, the draft is, and the history line says why', async () => {
  const s = setup();
  const pkg = draftWithLog(s, workLogWith('x', { taskId: 'HUB9-09-y' }));
  const srv = await start(s);
  try {
    assert.equal((await call(srv.port, { token: s.token, body: pkg })).status, 200);
    assert.equal(readWorkLog('HUB1-05-x', s.env.AGENT_MANAGER_PIPELINE_DIR), null);
    const draft = JSON.parse(fs.readFileSync(reviewFile(s), 'utf8'));
    assert.equal(draft.status, 'needs-review');
    assert.equal(draft.history[draft.history.length - 1].detail, 'drafted on grimm; work log not stored: it is for another task');
  } finally { await srv.close(); }
});

test('a work log that mergeNodeWorkLog refuses leaves the draft stored with the reason in the history line', async () => {
  const s = setup();
  const pkg = draftWithLog(s, { tiers: 'nope' });
  const srv = await start(s);
  try {
    assert.equal((await call(srv.port, { token: s.token, body: pkg })).status, 200);
    assert.equal(readWorkLog('HUB1-05-x', s.env.AGENT_MANAGER_PIPELINE_DIR), null);
    const draft = JSON.parse(fs.readFileSync(reviewFile(s), 'utf8'));
    assert.equal(draft.status, 'needs-review');
    assert.equal(draft.history[draft.history.length - 1].detail, 'drafted on grimm; work log not stored: malformed workLog: tiers must be an array');
  } finally { await srv.close(); }
});

test('a secret-looking field inside the work log is not in the stored work log or the draft', async () => {
  const s = setup();
  const secret = `SECRET-${crypto.randomUUID()}`;
  const pkg = draftWithLog(s, workLogWith('ok', { authToken: secret, tiers: [{ tier: 'node-agentic', stage: 'implement', authToken: secret, calls: [] }] }));
  const srv = await start(s);
  try {
    assert.equal((await call(srv.port, { token: s.token, body: pkg })).status, 200);
    const doc = readWorkLog('HUB1-05-x', s.env.AGENT_MANAGER_PIPELINE_DIR);
    assert.ok(doc, 'the work log is stored');
    assert.equal(JSON.stringify(doc).includes(secret), false);
    assert.equal(fs.readFileSync(reviewFile(s), 'utf8').includes(secret), false);
  } finally { await srv.close(); }
});

test('a work log whose worklogs directory is a file makes the merge throw and the history line names the reason', async () => {
  const s = setup();
  const worklogsDir = path.join(s.env.AGENT_MANAGER_PIPELINE_DIR, 'queue', 'worklogs');
  fs.mkdirSync(worklogsDir, { recursive: true });
  fs.rmdirSync(worklogsDir);
  fs.writeFileSync(path.join(s.env.AGENT_MANAGER_PIPELINE_DIR, 'queue', 'worklogs'), 'not a directory', 'utf8');
  const pkg = draftWithLog(s, workLogWith('ok'));
  const srv = await start(s);
  try {
    assert.equal((await call(srv.port, { token: s.token, body: pkg })).status, 200);
    const draft = JSON.parse(fs.readFileSync(reviewFile(s), 'utf8'));
    assert.equal(draft.status, 'needs-review');
    assert.ok(draft.history[draft.history.length - 1].detail.includes('work log not stored:'), 'history line names the failure');
  } finally { await srv.close(); }
});

// --- the receive side reads the same resolver as the claim side (src/node-pipeline-dirs.js): a registered pipeline the list does not name is still searched ---

function registryWith(s, projects) {
  const file = path.join(s.dir, 'projects-registry.json');
  fs.writeFileSync(file, JSON.stringify(projects));
  s.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH = file;
}

function wikiforgePipeline(s) {
  const pipe = path.join(s.dir, 'wikiforge-pipeline');
  fs.mkdirSync(path.join(pipe, 'queue', 'pending'), { recursive: true });
  const file = path.join(pipe, 'queue', 'pending', 'HUB1-05-x.json');
  fs.writeFileSync(file, JSON.stringify({ id: 'HUB1-05-x', title: 'T', leasedTo: 'grimm' }));
  return { pipe, file };
}

const DRAFT_RECORD = { ...RECORD, implementResponse: 'did it', leasedTo: 'grimm', status: 'drafting', history: [{ stage: 'draft-done' }] };

test('a version 2 package whose original sits in a registered pipeline the explicit list does not name is a 409 (the claim could not lend from it either), and the reason names the searched pipelines', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  const { pipe, file } = wikiforgePipeline(s);
  registryWith(s, [{ label: 'wikiforge', repoRoot: path.join(s.dir, 'wikiforge'), pipelineDir: pipe }]);
  s.env.AGENT_MANAGER_NODE_PIPELINE_DIRS = path.join(s.dir, 'elsewhere');
  const srv = await start(s);
  try {
    // wikiforge is not in the explicit list, so the claim side could not lend from it either (human decision 2026-12-23: the receive side accepts exactly what the claim can lend).
    const r = await call(srv.port, { token: s.token, body: buildRecordPackage({ record: DRAFT_RECORD, nodeId: 'grimm', now: Date.UTC(2026, 10, 11) }) });
    assert.equal(r.status, 409);
    assert.deepEqual(r.json.searched, [s.env.AGENT_MANAGER_PIPELINE_DIR, path.join(s.dir, 'elsewhere')]);
  } finally { await srv.close(); }
});

test('an unset list behaves as all: a version 2 package whose original sits in a registered pipeline is received and replaces the original', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  const { pipe, file } = wikiforgePipeline(s);
  registryWith(s, [{ label: 'wikiforge', repoRoot: path.join(s.dir, 'wikiforge'), pipelineDir: pipe }]);
  const srv = await start(s);
  try {
    const r = await call(srv.port, { token: s.token, body: buildRecordPackage({ record: DRAFT_RECORD, nodeId: 'grimm', now: Date.UTC(2026, 10, 11) }) });
    assert.equal(r.status, 200);
    assert.equal(fs.existsSync(file), false, 'the original is replaced');
    const landed = JSON.parse(fs.readFileSync(path.join(pipe, 'queue', 'review', 'HUB1-05-x.json'), 'utf8'));
    assert.equal(landed.status, 'needs-review');
    assert.equal(leaseFor('HUB1-05-x', s.env).state, 'returned');
  } finally { await srv.close(); }
});

test('the word all in the list is received the same way as an unset list', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  const { pipe, file } = wikiforgePipeline(s);
  registryWith(s, [{ label: 'wikiforge', repoRoot: path.join(s.dir, 'wikiforge'), pipelineDir: pipe }]);
  s.env.AGENT_MANAGER_NODE_PIPELINE_DIRS = 'all';
  const srv = await start(s);
  try {
    const r = await call(srv.port, { token: s.token, body: buildRecordPackage({ record: DRAFT_RECORD, nodeId: 'grimm', now: Date.UTC(2026, 10, 11) }) });
    assert.equal(r.status, 200);
    assert.equal(fs.existsSync(file), false);
  } finally { await srv.close(); }
});

test('a task in a truly unknown pipeline is still a 409, and the reason names the pipelines searched', async () => {
  const s = setup();
  lendLease('HUB1-05-x', 'grimm', { env: s.env });
  const pipe = path.join(s.dir, 'wikiforge-pipeline');
  fs.mkdirSync(path.join(pipe, 'queue', 'pending'), { recursive: true });
  registryWith(s, [{ label: 'wikiforge', repoRoot: path.join(s.dir, 'wikiforge'), pipelineDir: pipe }]);
  const srv = await start(s);
  try {
    const r = await call(srv.port, { token: s.token, body: buildRecordPackage({ record: DRAFT_RECORD, nodeId: 'grimm', now: Date.UTC(2026, 10, 11) }) });
    assert.equal(r.status, 409);
    assert.equal(r.json.error, 'no original record for this task');
    assert.deepEqual(r.json.searched, [s.env.AGENT_MANAGER_PIPELINE_DIR, pipe]);
    assert.equal(leaseFor('HUB1-05-x', s.env).state, 'lent');
  } finally { await srv.close(); }
});
