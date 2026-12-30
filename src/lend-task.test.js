'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { lendTask, reclaimExpired, applyNodeBlock, releaseStaleLeasedToAsync, findRecordFile, main } = require('./lend-task.js');
const { leaseFor, listLeases } = require('./lease-ledger.js');
const { createServer } = require('./node-intake-server.js');

const T0 = Date.UTC(2026, 10, 11, 12, 0, 0);
const TOKEN = 'lender-token-' + 'z'.repeat(20);

function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lend-task-'));
  const pipelineDir = path.join(dir, 'wok');
  for (const q of ['pending', 'adhoc']) fs.mkdirSync(path.join(pipelineDir, 'queue', q), { recursive: true });
  const tokenFile = path.join(dir, 'lender-token');
  fs.writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  const env = { HOME: dir, AGENT_MANAGER_NODES_DIR: path.join(dir, 'nodes'), AGENT_MANAGER_PIPELINE_DIR: pipelineDir };
  const put = (queue, id, extra = {}) => { const f = path.join(pipelineDir, 'queue', queue, `${id}.json`); fs.writeFileSync(f, JSON.stringify({ id, title: id, ...extra }, null, 2)); return f; };
  return { dir, pipelineDir, tokenFile, env, put };
}

const okPost = async () => ({ status: 200 });
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

test('a successful lend posts task and lease with the bearer token, stamps leasedTo on wok\'s record and keeps the lease lent', async () => {
  const w = world();
  const f = w.put('pending', 't1', { pad: 1 });
  const seen = [];
  const r = await lendTask({ taskId: 't1', nodeId: 'grimm', pipelineDir: w.pipelineDir, url: 'http://grimm:7472/lend', tokenFile: w.tokenFile, env: w.env, now: T0, post: async (url, headers, body, timeout) => { seen.push({ url, headers, body: JSON.parse(body), timeout }); return { status: 200 }; } });
  assert.equal(r.ok, true);
  assert.equal(seen[0].url, 'http://grimm:7472/lend');
  assert.equal(seen[0].headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(seen[0].timeout, 15000);
  assert.deepEqual(seen[0].body.task, { id: 't1', title: 't1', pad: 1 });
  assert.deepEqual(seen[0].body.lease, { taskId: 't1', nodeId: 'grimm', expiresAt: '2026-11-11T13:00:00.000Z' });
  assert.equal(read(f).leasedTo, 'grimm');
  assert.equal(read(f).pad, 1);
  assert.equal(leaseFor('t1', w.env).state, 'lent');
});

test('the adhoc queue is searched when the task is not pending, and pending wins when both exist', async () => {
  const w = world();
  const a = w.put('adhoc', 'only-adhoc');
  assert.equal(findRecordFile(w.pipelineDir, 'only-adhoc'), a);
  const p = w.put('pending', 'both');
  w.put('adhoc', 'both');
  assert.equal(findRecordFile(w.pipelineDir, 'both'), p);
  assert.equal(findRecordFile(w.pipelineDir, 'none'), null);
  assert.equal((await lendTask({ taskId: 'only-adhoc', nodeId: 'grimm', pipelineDir: w.pipelineDir, url: 'u', tokenFile: w.tokenFile, env: w.env, post: okPost })).ok, true);
  assert.equal(read(a).leasedTo, 'grimm');
});

test('a failed lend (401, 409, a throwing transport, a missing status) cancels the lease and leaves the record byte-identical', async () => {
  for (const post of [async () => ({ status: 401 }), async () => ({ status: 409 }), async () => { throw new Error('down'); }, async () => ({}), async () => ({ status: 302 })]) {
    const w = world();
    const f = w.put('pending', 't1');
    const before = fs.readFileSync(f, 'utf8');
    const r = await lendTask({ taskId: 't1', nodeId: 'grimm', pipelineDir: w.pipelineDir, url: 'u', tokenFile: w.tokenFile, env: w.env, post });
    assert.equal(r.ok, false);
    assert.match(r.reason, /node answered|could not be reached/);
    assert.equal(fs.readFileSync(f, 'utf8'), before);
    assert.deepEqual(listLeases(w.env), [], 'the lease is cancelled');
  }
});

test('refusals: unknown task, a record already leased, a live lease, a missing or blank token file, missing arguments; nothing is sent', async () => {
  const w = world();
  let sent = 0;
  const post = async () => { sent += 1; return { status: 200 }; };
  const base = { nodeId: 'grimm', pipelineDir: w.pipelineDir, url: 'u', tokenFile: w.tokenFile, env: w.env, post };
  assert.match((await lendTask({ ...base, taskId: 'ghost' })).reason, /not in queue/);
  w.put('pending', 'leased', { leasedTo: 'other' });
  assert.match((await lendTask({ ...base, taskId: 'leased' })).reason, /already leased to other/);
  w.put('pending', 'live');
  require('./lease-ledger.js').lendLease('live', 'other', { env: w.env });
  assert.match((await lendTask({ ...base, taskId: 'live' })).reason, /live lease/);
  w.put('pending', 'notoken');
  assert.match((await lendTask({ ...base, taskId: 'notoken', tokenFile: path.join(w.dir, 'missing') })).reason, /token file/);
  fs.writeFileSync(path.join(w.dir, 'blank'), '  \n');
  assert.match((await lendTask({ ...base, taskId: 'notoken', tokenFile: path.join(w.dir, 'blank') })).reason, /token file/);
  assert.equal(leaseFor('notoken', w.env), null, 'no lease is taken when the token is unusable');
  assert.match((await lendTask({ ...base, taskId: '' })).reason, /required/);
  assert.match((await lendTask({ ...base, taskId: 'notoken', nodeId: '' })).reason, /required/);
  fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'pending', 'junk.json'), '{oops');
  assert.match((await lendTask({ ...base, taskId: 'junk' })).reason, /not readable/);
  assert.equal(sent, 0);
});

test('a record that left the queue while lending is reported and the lease stays lent (the node has the task)', async () => {
  const w = world();
  const f = w.put('pending', 't1');
  const r = await lendTask({ taskId: 't1', nodeId: 'grimm', pipelineDir: w.pipelineDir, url: 'u', tokenFile: w.tokenFile, env: w.env, post: async () => { fs.unlinkSync(f); return { status: 200 }; } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /left the queue/);
  assert.equal(leaseFor('t1', w.env).state, 'lent');
  assert.equal(fs.existsSync(f), false, 'no record is recreated');
});

test('end to end against the real node intake: the node gets the record stamped leasedTo and wok\'s copy is stamped too', async () => {
  const w = world();
  const f = w.put('pending', 't1', { title: 'real' });
  const nodePipeline = path.join(w.dir, 'grimm-pipeline');
  const server = createServer({ env: { AGENT_MANAGER_LENDER_TOKEN_FILE: w.tokenFile, AGENT_MANAGER_PIPELINE_DIR: nodePipeline } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await lendTask({ taskId: 't1', nodeId: 'grimm', pipelineDir: w.pipelineDir, url: `http://127.0.0.1:${server.address().port}/lend`, tokenFile: w.tokenFile, env: w.env });
    assert.equal(r.ok, true);
    assert.equal(read(path.join(nodePipeline, 'queue', 'adhoc', 't1.json')).leasedTo, 'grimm');
    assert.equal(read(f).leasedTo, 'grimm');
    const again = await lendTask({ taskId: 't1', nodeId: 'grimm', pipelineDir: w.pipelineDir, url: `http://127.0.0.1:${server.address().port}/lend`, tokenFile: w.tokenFile, env: w.env });
    assert.equal(again.ok, false, 'a second lend of the same task is refused');
    const wrongToken = path.join(w.dir, 'wrong');
    fs.writeFileSync(wrongToken, 'not-the-token');
    w.put('pending', 't2');
    const bad = await lendTask({ taskId: 't2', nodeId: 'grimm', pipelineDir: w.pipelineDir, url: `http://127.0.0.1:${server.address().port}/lend`, tokenFile: wrongToken, env: w.env });
    assert.match(bad.reason, /401/);
    assert.equal(leaseFor('t2', w.env), null);
  } finally { server.close(); server.closeAllConnections(); }
});

test('reclaimExpired expires due leases, clears leasedTo only when it still names that node, and leaves live leases alone', () => {
  const w = world();
  const a = w.put('pending', 'a', { leasedTo: 'grimm' });
  const b = w.put('pending', 'b', { leasedTo: 'other-now' });
  const c = w.put('adhoc', 'c', { leasedTo: 'grimm' });
  const live = w.put('pending', 'live', { leasedTo: 'grimm' });
  const L = require('./lease-ledger.js');
  L.lendLease('a', 'grimm', { ttlMs: 1000, now: T0, env: w.env });
  L.lendLease('b', 'grimm', { ttlMs: 1000, now: T0, env: w.env });
  L.lendLease('c', 'grimm', { ttlMs: 1000, now: T0, env: w.env });
  L.lendLease('gone', 'grimm', { ttlMs: 1000, now: T0, env: w.env });
  L.lendLease('live', 'grimm', { ttlMs: 99999, now: T0, env: w.env });
  const expired = reclaimExpired({ pipelineDir: w.pipelineDir, now: T0 + 1000, env: w.env });
  assert.deepEqual(expired.map((l) => l.taskId).sort(), ['a', 'b', 'c', 'gone']);
  assert.equal('leasedTo' in read(a), false);
  assert.equal(read(b).leasedTo, 'other-now');
  assert.equal('leasedTo' in read(c), false);
  assert.equal(read(live).leasedTo, 'grimm');
  assert.deepEqual(reclaimExpired({ pipelineDir: w.pipelineDir, now: T0 + 1000, env: w.env }), []);
});

test('main: exit codes 0, 3 and 2, a JSON line without the token, and reclaim', async () => {
  const w = world();
  w.put('pending', 't1');
  const out = [];
  const run = (argv, deps) => main(argv, w.env, deps, (s) => out.push(s));
  const errs = process.stderr.write;
  process.stderr.write = () => true;
  try {
    assert.equal(await run(['lend', 't1', 'grimm', '--url', 'http://x/lend', '--token-file', w.tokenFile], { post: okPost }), 0);
    assert.deepEqual(JSON.parse(out.pop()), { ok: true, reason: '' });
    assert.equal(await run(['lend', 't1', 'grimm', '--url', 'http://x/lend', '--token-file', w.tokenFile], { post: okPost }), 3);
    assert.ok(!out.join('').includes(TOKEN));
    assert.equal(await run(['reclaim']), 0);
    assert.equal(out.pop(), '[]');
    assert.equal(await run(['lend', 't1', 'grimm']), 2);
    assert.equal(await run(['bogus']), 2);
    assert.equal(await main(['reclaim'], { HOME: w.dir }, {}, () => {}), 2, 'no pipeline dir');
  } finally { process.stderr.write = errs; }
});

test('the CLI runs as a real process against a real local intake', async () => {
  const w = world();
  w.put('pending', 'cli1');
  const nodePipeline = path.join(w.dir, 'node-p');
  const server = createServer({ env: { AGENT_MANAGER_LENDER_TOKEN_FILE: w.tokenFile, AGENT_MANAGER_PIPELINE_DIR: nodePipeline } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await new Promise((resolve) => {
      const c = require('node:child_process').spawn(process.execPath, [path.join(__dirname, 'lend-task.js'), 'lend', 'cli1', 'grimm', '--url', `http://127.0.0.1:${server.address().port}/lend`, '--token-file', w.tokenFile], { env: { ...process.env, ...w.env } });
      let out = '';
      c.stdout.on('data', (d) => { out += d; });
      c.on('close', (code) => resolve({ code, out }));
    });
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.out), { ok: true, reason: '' });
    assert.ok(fs.existsSync(path.join(nodePipeline, 'queue', 'adhoc', 'cli1.json')));
  } finally { server.close(); server.closeAllConnections(); }
  assert.equal(spawnSync(process.execPath, [path.join(__dirname, 'lend-task.js'), 'lend'], { env: { ...process.env, ...w.env }, encoding: 'utf8' }).status, 2);
});

test('releaseStaleLeasedTo clears leasedTo when the ledger row is expired or returned, and leaves a live lease alone', async () => {
  const w = world();
  const other = path.join(w.dir, 'other');
  for (const q of ['pending', 'adhoc']) fs.mkdirSync(path.join(other, 'queue', q), { recursive: true });
  const { lendLease, expireLeases } = require('./lease-ledger.js');
  w.put('pending', 'stale', { leasedTo: 'grimm' });
  w.put('adhoc', 'live', { leasedTo: 'grimm' });
  fs.writeFileSync(path.join(other, 'queue', 'pending', 'stale2.json'), JSON.stringify({ id: 'stale2', leasedTo: 'grimm' }));
  lendLease('stale', 'grimm', { ttlMs: 1000, now: T0, env: w.env });
  lendLease('stale2', 'grimm', { ttlMs: 1000, now: T0, env: w.env });
  lendLease('live', 'grimm', { ttlMs: 3600000, now: T0, env: w.env });
  expireLeases({ now: T0 + 5000, env: w.env });
  const { healed } = await releaseStaleLeasedToAsync({ pipelineDirs: [w.pipelineDir, other], env: w.env });
  assert.deepEqual(healed.sort(), ['stale', 'stale2']);
  assert.equal(read(path.join(w.pipelineDir, 'queue', 'pending', 'stale.json')).leasedTo, undefined);
  assert.equal(read(path.join(other, 'queue', 'pending', 'stale2.json')).leasedTo, undefined);
  assert.equal(read(path.join(w.pipelineDir, 'queue', 'adhoc', 'live.json')).leasedTo, 'grimm');
  assert.deepEqual((await releaseStaleLeasedToAsync({ pipelineDirs: [w.pipelineDir, other], env: w.env })).healed, []);
});

test('releaseStaleLeasedTo leaves a record leased to a different node than the ledger row names', async () => {
  const w = world();
  const { lendLease, expireLeases } = require('./lease-ledger.js');
  w.put('pending', 't9', { leasedTo: 'other-node' });
  lendLease('t9', 'grimm', { ttlMs: 1000, now: T0, env: w.env });
  expireLeases({ now: T0 + 5000, env: w.env });
  assert.deepEqual((await releaseStaleLeasedToAsync({ pipelineDirs: [w.pipelineDir], env: w.env })).healed, []);
  assert.equal(read(path.join(w.pipelineDir, 'queue', 'pending', 't9.json')).leasedTo, 'other-node');
});

test('reclaimExpired with pipelineDirs takes the task back in every dir from one expiry', () => {
  const w = world();
  const other = path.join(w.dir, 'other');
  fs.mkdirSync(path.join(other, 'queue', 'adhoc'), { recursive: true });
  fs.writeFileSync(path.join(other, 'queue', 'adhoc', 'tx.json'), JSON.stringify({ id: 'tx', leasedTo: 'grimm' }));
  require('./lease-ledger.js').lendLease('tx', 'grimm', { ttlMs: 1000, now: T0, env: w.env });
  const rows = reclaimExpired({ pipelineDirs: [w.pipelineDir, other], now: T0 + 5000, env: w.env });
  assert.equal(rows.length, 1);
  assert.equal(read(path.join(other, 'queue', 'adhoc', 'tx.json')).leasedTo, undefined);
});

test('applyNodeBlock drops leasedTo and writes a node-blocked history event with the reason, only where the record names that node', () => {
  const w = world();
  w.put('pending', 'tb', { leasedTo: 'grimm' });
  w.put('adhoc', 'tc', { leasedTo: 'elsewhere' });
  const changed = applyNodeBlock({ pipelineDirs: [w.pipelineDir], taskId: 'tb', nodeId: 'grimm', reason: 'plan limit' });
  assert.equal(changed.length, 1);
  const rec = read(path.join(w.pipelineDir, 'queue', 'pending', 'tb.json'));
  assert.equal(rec.leasedTo, undefined);
  assert.equal(rec.history.at(-1).stage, 'node-blocked grimm');
  assert.equal(rec.history.at(-1).detail, 'grimm: plan limit');
  assert.deepEqual(applyNodeBlock({ pipelineDirs: [w.pipelineDir], taskId: 'tc', nodeId: 'grimm', reason: 'x' }), []);
  assert.equal(read(path.join(w.pipelineDir, 'queue', 'adhoc', 'tc.json')).leasedTo, 'elsewhere');
});

test('applyNodeBlock with a detail leaves a record leased to another node byte-for-byte unchanged', () => {
  const w = world();
  const f = w.put('adhoc', 'td1', { leasedTo: 'elsewhere', priorPartialDiff: 'keep' });
  const before = fs.readFileSync(f, 'utf8');
  const changed = applyNodeBlock({ pipelineDirs: [w.pipelineDir], taskId: 'td1', nodeId: 'grimm', reason: 'plan limit', detail: { reason: 'plan limit', priorPartialDiff: 'new', agenticContinuationNote: 'n', agenticContinuationCount: 2, isAgenticContinuation: true } });
  assert.deepEqual(changed, []);
  assert.equal(fs.readFileSync(f, 'utf8'), before);
});

test('applyNodeBlock with a detail: an empty priorPartialDiff does not replace a filled one; the four fields and the grimm history detail are written', () => {
  const w = world();
  const f = w.put('pending', 'td2', { leasedTo: 'grimm', priorPartialDiff: 'filled-diff' });
  applyNodeBlock({ pipelineDirs: [w.pipelineDir], taskId: 'td2', nodeId: 'grimm', detail: { reason: 'plan limit', priorPartialDiff: '', agenticContinuationNote: 'note', agenticContinuationCount: 3, isAgenticContinuation: true } });
  const rec = read(f);
  assert.equal(rec.priorPartialDiff, 'filled-diff');
  assert.equal(rec.agenticContinuationNote, 'note');
  assert.equal(rec.agenticContinuationCount, 3);
  assert.equal(rec.isAgenticContinuation, true);
  assert.equal('leasedTo' in rec, false);
  assert.equal(rec.history.at(-1).detail, 'grimm: plan limit');
});

test('applyNodeBlock with isAgenticContinuation true writes node-continued, clears the lease and keeps the partial work', () => {
  const w = world();
  const f = w.put('pending', 'tk1', { leasedTo: 'grimm', priorPartialDiff: 'old' });
  const changed = applyNodeBlock({ pipelineDirs: [w.pipelineDir], taskId: 'tk1', nodeId: 'grimm', reason: 'continue', detail: { reason: 'continue', priorPartialDiff: 'partial-work', agenticContinuationNote: 'n1', agenticContinuationCount: 1, isAgenticContinuation: true } });
  assert.equal(changed.length, 1);
  const rec = read(f);
  assert.equal('leasedTo' in rec, false);
  assert.equal(rec.priorPartialDiff, 'partial-work');
  assert.equal(rec.isAgenticContinuation, true);
  assert.equal(rec.history.at(-1).stage, 'node-continued grimm');
  assert.equal(rec.history.at(-1).detail, 'grimm: continue');
});

test('applyNodeBlock with no detail, or a flag missing or false, writes node-blocked and the flag false', () => {
  const w = world();
  const a = w.put('pending', 'nb1', { leasedTo: 'grimm' });
  applyNodeBlock({ pipelineDirs: [w.pipelineDir], taskId: 'nb1', nodeId: 'grimm', reason: 'x' });
  assert.equal(read(a).history.at(-1).stage, 'node-blocked grimm');
  assert.equal(read(a).isAgenticContinuation, false);
  const b = w.put('pending', 'nb2', { leasedTo: 'grimm' });
  applyNodeBlock({ pipelineDirs: [w.pipelineDir], taskId: 'nb2', nodeId: 'grimm', reason: 'r', detail: { reason: 'r' } });
  assert.equal(read(b).history.at(-1).stage, 'node-blocked grimm');
  assert.equal(read(b).isAgenticContinuation, false);
  const c = w.put('pending', 'nb3', { leasedTo: 'grimm' });
  applyNodeBlock({ pipelineDirs: [w.pipelineDir], taskId: 'nb3', nodeId: 'grimm', reason: 'r', detail: { reason: 'r', isAgenticContinuation: false } });
  assert.equal(read(c).history.at(-1).stage, 'node-blocked grimm');
  assert.equal(read(c).isAgenticContinuation, false);
});

test('a real block after an earlier continuation writes node-blocked and sets the flag false', () => {
  const w = world();
  const f = w.put('pending', 'nb4', { leasedTo: 'grimm' });
  applyNodeBlock({ pipelineDirs: [w.pipelineDir], taskId: 'nb4', nodeId: 'grimm', reason: 'c', detail: { reason: 'c', isAgenticContinuation: true } });
  assert.equal(read(f).isAgenticContinuation, true);
  const rec = read(f);
  rec.leasedTo = 'grimm';
  fs.writeFileSync(f, JSON.stringify(rec));
  applyNodeBlock({ pipelineDirs: [w.pipelineDir], taskId: 'nb4', nodeId: 'grimm', reason: 'b', detail: { reason: 'b', isAgenticContinuation: false } });
  const after = read(f);
  assert.equal(after.history.at(-1).stage, 'node-blocked grimm');
  assert.equal(after.isAgenticContinuation, false);
});

// --- step 1 of 3: async record walk (heartbeat-safe) and P-4 failures ---

test('releaseStaleLeasedToAsync answers a heartbeat before a 500-record pass resolves', async () => {
  const w = world();
  for (let i = 0; i < 500; i += 1) w.put('pending', `r${i}`, { leasedTo: 'grimm' });
  let passDone = false;
  const pass = releaseStaleLeasedToAsync({ pipelineDirs: [w.pipelineDir], env: w.env });
  pass.then(() => { passDone = true; });
  const heartbeatBeforeDone = await new Promise((resolve) => setImmediate(() => resolve(!passDone)));
  assert.equal(heartbeatBeforeDone, true, 'the heartbeat is answered while the pass is still pending');
  const res = await pass;
  assert.equal(res.healed.length, 500);
  assert.deepEqual(res.failed, []);
});

test('releaseStaleLeasedToAsync lists an unreadable record in failed, clears the good ones, and clears the repaired one on the next pass', async () => {
  const w = world();
  const good1 = w.put('pending', 'g1', { leasedTo: 'grimm' });
  const good2 = w.put('adhoc', 'g2', { leasedTo: 'grimm' });
  const badFile = path.join(w.pipelineDir, 'queue', 'pending', 'bad.json');
  fs.mkdirSync(badFile); // a directory where a record should be: readFile fails with EISDIR
  const first = await releaseStaleLeasedToAsync({ pipelineDirs: [w.pipelineDir], env: w.env });
  assert.deepEqual(first.healed.sort(), ['g1', 'g2']);
  assert.equal(first.failed.length, 1);
  assert.equal(first.failed[0].file, badFile);
  assert.match(first.failed[0].reason, /EISDIR/);
  assert.equal('leasedTo' in read(good1), false);
  assert.equal('leasedTo' in read(good2), false);
  fs.rmdirSync(badFile);
  fs.writeFileSync(badFile, JSON.stringify({ id: 'bad', leasedTo: 'grimm' }));
  const second = await releaseStaleLeasedToAsync({ pipelineDirs: [w.pipelineDir], env: w.env });
  assert.deepEqual(second.healed, ['bad']);
  assert.deepEqual(second.failed, []);
  assert.equal('leasedTo' in read(badFile), false);
});

test('releaseStaleLeasedToAsync returns an unreadable queue folder in failed, and a record moved away during the pass is not a failure', async () => {
  const w = world();
  w.put('pending', 'g1', { leasedTo: 'grimm' });
  const moved = path.join(w.pipelineDir, 'queue', 'pending', 'moved.json');
  const adhocDir = path.join(w.pipelineDir, 'queue', 'adhoc');
  const { readdir } = fs.promises;
  fs.promises.readdir = async (dir, ...rest) => {
    if (dir === adhocDir) throw Object.assign(new Error('EACCES: no access'), { code: 'EACCES' });
    const names = await readdir.call(fs.promises, dir, ...rest);
    return String(dir).endsWith('pending') ? [...names, path.basename(moved)] : names;
  };
  let res;
  try { res = await releaseStaleLeasedToAsync({ pipelineDirs: [w.pipelineDir], env: w.env }); } finally { fs.promises.readdir = readdir; }
  assert.deepEqual(res.healed, ['g1']);
  assert.deepEqual(res.failed, [{ file: adhocDir, reason: 'EACCES: no access' }]);
});

// --- FF-7: a live dispatch claim keeps its leasedTo stamp (no lease row by design) ---

async function withDispatchQueue(entries, fn) {
  const { writeQueue } = require('./dispatch-queue-store.js');
  const crypto = require('node:crypto');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lend-dispatch-')), 'dispatch-queue.json');
  const saved = process.env.AGENT_MANAGER_DISPATCH_QUEUE;
  process.env.AGENT_MANAGER_DISPATCH_QUEUE = file;
  try {
    writeQueue(entries.map((e) => ({ id: crypto.randomUUID(), project: 'p', laneTypes: ['node'], size: 'normal', reason: 'r', ...e })));
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.AGENT_MANAGER_DISPATCH_QUEUE; else process.env.AGENT_MANAGER_DISPATCH_QUEUE = saved;
  }
}
function registerSeen(w, id, ageMs) {
  fs.mkdirSync(path.join(w.dir, 'nodes'), { recursive: true });
  fs.writeFileSync(path.join(w.dir, 'nodes', 'nodes.json'), JSON.stringify({ [id]: { id, lastSeen: new Date(Date.now() - ageMs).toISOString() } }));
}

test('releaseStaleLeasedTo keeps the leasedTo stamp of a task held by a live dispatch claim of that node', async () => {
  const w = world();
  w.put('pending', 'held', { leasedTo: 'grimm' });
  registerSeen(w, 'grimm', 5000);
  const claimed = new Date().toISOString();
  const healed = await withDispatchQueue([{ taskId: 'held', claimedBy: 'grimm', claimedAt: claimed, takenAt: claimed }], async () => (await releaseStaleLeasedToAsync({ pipelineDirs: [w.pipelineDir], env: w.env })).healed);
  assert.deepEqual(healed, []);
  assert.equal(read(path.join(w.pipelineDir, 'queue', 'pending', 'held.json')).leasedTo, 'grimm');
});

test('releaseStaleLeasedTo clears the stamp when the dispatch claim is stale, held by another node, or absent', async () => {
  const w = world();
  w.put('pending', 'stale-claim', { leasedTo: 'grimm' });
  w.put('pending', 'other-claim', { leasedTo: 'grimm' });
  w.put('pending', 'no-claim', { leasedTo: 'grimm' });
  registerSeen(w, 'grimm', 3600 * 1000);
  const claimed = new Date().toISOString();
  const healed = await withDispatchQueue([
    { taskId: 'stale-claim', claimedBy: 'grimm', claimedAt: claimed, takenAt: claimed },
    { taskId: 'other-claim', claimedBy: 'worker-9', claimedAt: claimed, takenAt: claimed },
  ], async () => (await releaseStaleLeasedToAsync({ pipelineDirs: [w.pipelineDir], env: w.env })).healed);
  assert.deepEqual(healed.sort(), ['no-claim', 'other-claim', 'stale-claim']);
});

test('the live dispatch claim must be the one of the node the stamp names, whatever that node is called', async () => {
  const w = world();
  w.put('pending', 'node-b-task', { leasedTo: 'node-b' });
  registerSeen(w, 'node-b', 5000);
  const claimed = new Date().toISOString();
  const healed = await withDispatchQueue([{ taskId: 'node-b-task', claimedBy: 'node-b', claimedAt: claimed, takenAt: claimed }], async () => (await releaseStaleLeasedToAsync({ pipelineDirs: [w.pipelineDir], env: w.env })).healed);
  assert.deepEqual(healed, []);
  assert.equal(read(path.join(w.pipelineDir, 'queue', 'pending', 'node-b-task.json')).leasedTo, 'node-b');
});
