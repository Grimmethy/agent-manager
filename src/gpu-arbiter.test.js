'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const { afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const arb = require('./gpu-arbiter.js');

const MOD = require.resolve('./gpu-arbiter.js');

function tmpInst() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-arbiter-test-'));
}

// Run a snippet in a fresh node process (arb.acquire blocks synchronously, so in-process
// contention tests need real children -- same shape as single-flight-lock.test.js).
// Every child of this file goes through spawnChild. A test that fails before it stops its child leaves one that holds its lease for ever, and
// the child's open pipes then keep this file running until the caller gives up (found 2026-12-24). So each test's children end with the test.
const children = new Set();
function spawnChild(args, opts) {
  const cp = spawn(process.execPath, args, opts);
  children.add(cp);
  cp.on('exit', () => children.delete(cp));
  return cp;
}
afterEach(() => { for (const cp of children) cp.kill('SIGKILL'); });   // only processes this file started itself
function child(js, env = {}, stdin = 'ignore') {
  return spawnChild( ['-e', `const arb = require(${JSON.stringify(MOD)}); ${js}`], { stdio: [stdin, 'pipe', 'pipe'], env: { ...process.env, ...env } });
}
function waitExit(cp) {
  return new Promise((res) => {
    let out = ''; let err = '';
    cp.stdout.on('data', (d) => { out += d; });
    cp.stderr.on('data', (d) => { err += d; });
    cp.on('exit', (code, sig) => res({ code, sig, out, err }));
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Resolve once a holder child has actually acquired (it writes 'ready' right after arb.acquire). A fixed
// sleep(300) here was a race: under full-suite load the child starts late, so the waiter's measured wait
// fell short of the assertion's floor (observed: 413ms < 500ms).
function ready(cp) {
  return new Promise((res, rej) => {
    cp.stdout.once('data', () => res());
    cp.once('exit', () => rej(new Error('holder exited before acquiring')));
  });
}

test('withGpu: acquire, run, release -- ticket dir empties afterward', async () => {
  const inst = tmpInst();
  let ran = false;
  const r = await arb.withGpu(inst, { cls: 'draft', model: 'm', taskId: 't1' }, async () => {
    ran = true;
    const live = arb.liveTickets(inst, 'm');
    assert.equal(live.length, 1);
    assert.equal(live[0].holding, true);
    return 42;
  });
  assert.equal(ran, true);
  assert.equal(r, 42);
  assert.deepEqual(arb.liveTickets(inst, 'm'), []);
});

test('priority: a draft acquire waits while an interactive ticket is live, proceeds once it releases', async () => {
  const inst = tmpInst();
  // interactive holder in a child, holds for 1.2s
  const holder = child(`
    const h = arb.acquire(${JSON.stringify(inst)}, { cls: 'interactive', model: 'm', taskId: 'chat' });
    process.stdout.write('ready');
    setTimeout(() => { h.release(); process.exit(0); }, 1200);
  `);
  await ready(holder);

  const start = Date.now();
  const draft = child(`
    const s = Date.now();
    const h = arb.acquire(${JSON.stringify(inst)}, { cls: 'draft', model: 'm', taskId: 'w1' });
    process.stdout.write(String(Date.now() - s));
    h.release();
  `);
  const [dr] = await Promise.all([waitExit(draft), waitExit(holder)]);
  const waited = Number(dr.out);
  assert.ok(waited >= 700, `draft should have waited for the interactive holder, waited ${waited}ms (child err: ${dr.err})`);
  assert.equal(dr.code, 0);
});

test('cancelBelow: marks a lower-class holder cancelRequested and SIGKILLs it', async () => {
  const inst = tmpInst();
  const draft = child(`
    let cancelled = false;
    const h = arb.acquire(${JSON.stringify(inst)}, { cls: 'draft', model: 'm', taskId: 'w1', onCancel: () => { cancelled = true; } });
    process.stdout.write('ready');
    // hold "forever" -- the parent will cancelBelow + kill us
    setInterval(() => {}, 1000);
  `);
  await ready(draft);
  let live = arb.liveTickets(inst, 'm');
  assert.equal(live.length, 1);
  assert.equal(live[0].holding, true);

  const affected = arb.cancelBelow(inst, 'm', 'interactive');
  assert.equal(affected.length, 1);
  assert.equal(affected[0].cls, 'draft');
  assert.equal(affected[0].action, 'killed');

  const res = await waitExit(draft);
  assert.ok(res.sig === 'SIGKILL' || res.code !== 0, `child should have been killed (sig=${res.sig} code=${res.code})`);
  // its ticket is swept on the next read (dead pid)
  assert.deepEqual(arb.liveTickets(inst, 'm'), []);
});

test('cancelBelow leaves an equal-or-higher class alone', async () => {
  const inst = tmpInst();
  const review = child(`
    const h = arb.acquire(${JSON.stringify(inst)}, { cls: 'review', model: 'm', taskId: 'rv' });
    setTimeout(() => { h.release(); process.exit(0); }, 800);
  `);
  await sleep(400);
  const affected = arb.cancelBelow(inst, 'm', 'review'); // review is NOT below review
  assert.deepEqual(affected, []);
  const res = await waitExit(review);
  assert.equal(res.code, 0);
});

test('holdPlace: another pid at the same class waits behind the place; the placeholder pid does not', async () => {
  const inst = tmpInst();
  // this process holds an interactive place for the whole test
  const place = arb.holdPlace(inst, { cls: 'interactive', model: 'm', taskId: 'chat-loop' });
  try {
    // a DIFFERENT pid asking for interactive must wait behind the place (older seq)
    const other = child(`
      const s = Date.now();
      const h = arb.acquire(${JSON.stringify(inst)}, { cls: 'interactive', model: 'm', taskId: 'other' });
      process.stdout.write('got:' + (Date.now() - s));
      h.release();
    `);
    await sleep(500);
    // still waiting -- our place blocks it
    assert.equal(other.exitCode, null, 'the other pid should still be blocked behind our place');

    // OUR pid's inner acquire proceeds immediately despite our own older place ticket
    const t0 = Date.now();
    await arb.withGpu(inst, { cls: 'interactive', model: 'm', taskId: 'chat-turn' }, async () => {});
    assert.ok(Date.now() - t0 < 800, 'the placeholder pid must not block on its own place');

    place.release();
    const res = await waitExit(other);
    assert.match(res.out, /^got:/);
  } finally {
    place.release();
  }
});

// Resolve once `predicate()` is true. It re-checks every 20 ms and has no limit of its own: the test runner's
// per-test timeout is the only bound, so a machine under load only makes the test slower, not wrong.
async function until(predicate) {
  while (!predicate()) await sleep(20);
}

test('status: reports the holder and the waiting queue', async () => {
  const inst = tmpInst();
  // The holder keeps the lock until its stdin closes, so how long the children take to start cannot
  // change what status sees (a fixed sleep(400) before status() was a race under load).
  const holder = spawnChild(['-e', `
    const arb = require(${JSON.stringify(MOD)});
    const h = arb.acquire(${JSON.stringify(inst)}, { cls: 'review', model: 'm', taskId: 'rv' });
    process.stdout.write('ready');
    process.stdin.on('end', () => { h.release(); process.exit(0); });
    process.stdin.resume();
  `], { stdio: ['pipe', 'pipe', 'pipe'] });
  await ready(holder);
  const waiter = child(`
    const h = arb.acquire(${JSON.stringify(inst)}, { cls: 'draft', model: 'm', taskId: 'w1' });
    setTimeout(() => { h.release(); process.exit(0); }, 200);
  `);
  await until(() => arb.status(inst, 'm').waiting.some((w) => w.taskId === 'w1'));

  const st = arb.status(inst, 'm');
  assert.equal(st.holder && st.holder.cls, 'review');
  assert.equal(st.holder.taskId, 'rv');
  assert.ok(st.waiting.some((w) => w.cls === 'draft' && w.taskId === 'w1'), JSON.stringify(st));

  holder.stdin.end();
  await Promise.all([waitExit(holder), waitExit(waiter)]);
});

test('acquire: the flock holder record names the class, phase and model of the ticket that holds it', async () => {
  const inst = tmpInst();
  const holder = spawnChild(['-e', `
    const arb = require(${JSON.stringify(MOD)});
    const h = arb.acquire(${JSON.stringify(inst)}, { cls: 'review', model: 'm', taskId: 'rv', phase: 'verdict' });
    process.stdout.write('ready');
    process.stdin.on('end', () => { h.release(); process.exit(0); });
    process.stdin.resume();
  `], { stdio: ['pipe', 'pipe', 'pipe'] });
  await ready(holder);
  const sfl = require('./single-flight-lock.js');
  const rec = JSON.parse(fs.readFileSync(`${sfl.lockFilePath(inst, 'm')}.holder`, 'utf8'));
  assert.equal(rec.pid, holder.pid);
  assert.equal(rec.cls, 'review');
  assert.equal(rec.phase, 'verdict');
  assert.equal(rec.model, 'm');
  holder.stdin.end();
  await waitExit(holder);
  assert.equal(fs.existsSync(`${sfl.lockFilePath(inst, 'm')}.holder`), false, 'the record is removed on release');
});

test('status: lists a place ticket under reserved (with ownerPid) -- holder and waiting unchanged', () => {
  const inst = tmpInst();
  const place = arb.holdPlace(inst, { cls: 'review', model: 'm', lockKey: 'ollama-h-1', taskId: 'job-1', phase: 'reservation', ownerPid: process.pid });
  try {
    const st = arb.status(inst, 'ollama-h-1');
    assert.equal(st.holder, null);
    assert.deepEqual(st.waiting, []);
    assert.equal(st.reserved.length, 1);
    const r = st.reserved[0];
    assert.equal(r.cls, 'review');
    assert.equal(r.pid, process.pid);
    assert.equal(r.ownerPid, process.pid);
    assert.equal(r.taskId, 'job-1');
    assert.equal(r.phase, 'reservation');
    assert.equal(arb.status(inst, 'some-other-key').reserved.length, 0, 'keyed like every other ticket');
  } finally {
    place.release();
  }
  assert.deepEqual(arb.status(inst, 'ollama-h-1').reserved, [], 'gone once released');
});

test('liveTickets sweeps a ticket whose pid is dead', async () => {
  const inst = tmpInst();
  const dir = arb.ticketsDir(inst, 'm');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '0000000000000001.999999.dead.json'),
    JSON.stringify({ pid: 999999, cls: 'draft', holding: true }));
  assert.deepEqual(arb.liveTickets(inst, 'm'), []);
  assert.equal(fs.existsSync(path.join(dir, '0000000000000001.999999.dead.json')), false);
});

// 2026-12-30: a program held the flock without a live ticket, and its own model call queued behind a review that waited for that same flock.
test('a call inside a lock this process holds without a ticket goes ahead of a higher class that waits for that lock', async () => {
  const dir = tmpInst();
  const cp = child(`
    const sfl = require(${JSON.stringify(require.resolve('./single-flight-lock.js'))});
    const dir = ${JSON.stringify(dir)};
    sfl.withLock(dir, async () => {
      console.log('outer');
      await new Promise((r) => process.stdin.once('data', r));
      const h = arb.acquire(dir, { cls: 'direct', lockKey: 'k', oneCall: true });
      console.log('inner');
      h.release();
      console.log('still held ' + sfl.heldHere(dir, 'k'));
    }, 'k').then(() => { console.log('after ' + sfl.heldHere(dir, 'k')); process.exit(0); }, (e) => { console.log(e.message); process.exit(1); });
  `, { SINGLE_FLIGHT_LOCK_TIMEOUT_SECS: '3' }, 'pipe');
  const done = waitExit(cp);
  await new Promise((r) => cp.stdout.once('data', r));
  // the waiting review: a live ticket of another process, kept fresh
  const tdir = path.join(dir, '.gpu-tickets.k');
  fs.mkdirSync(tdir, { recursive: true });
  const other = spawnChild(['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(tdir, `0000000000000001.${other.pid}.abcd1234.json`), JSON.stringify({ pid: other.pid, cls: 'review', holding: false }));
  cp.stdin.write('go');
  const { code, out } = await done;
  assert.equal(out, 'outer\ninner\nstill held true\nafter false\n');
  assert.equal(code, 0);
});

test('heldHere is per key and false for a lock another process holds', async () => {
  const sfl = require('./single-flight-lock.js');
  const dir = tmpInst();
  const cp = child(`const sfl = require(${JSON.stringify(require.resolve('./single-flight-lock.js'))}); sfl.acquire(${JSON.stringify(dir)}, 'k'); console.log('held'); setInterval(() => {}, 1000);`);
  await new Promise((r) => cp.stdout.once('data', r));
  assert.equal(sfl.heldHere(dir, 'k'), false);
  const h = sfl.acquire(dir, 'other');
  assert.equal(sfl.heldHere(dir, 'other'), true);
  assert.equal(sfl.heldHere(dir, 'k'), false);
  sfl.release(h);
  assert.equal(sfl.heldHere(dir, 'other'), false);
});

test('classRank: unknown class falls back to the default (draft)', () => {
  assert.equal(arb.classRank('interactive'), 0);
  assert.equal(arb.classRank('audit'), 3);
  assert.equal(arb.classRank('nonsense'), arb.classRank('draft'));
});

// 2026-09-08, Grimmethy: "fix worker-1" -- root-caused live: two DIFFERENT models
// (worker-1's qwen2.5:3b, worker-reasoning's qwen3.8:27b-q4_K_M) generating concurrently
// on the SAME physical GPU starved the light one into repeated hard OLLAMA_TIMEOUTs.
// lockKey lets a caller serialize two calls that pass DIFFERENT `model` values against
// each other (same physical resource) while a caller that omits lockKey keeps the
// original per-model behavior (two different models run fully independently), and the
// ticket still records `model` for display even though it's no longer the lock key.
test('lockKey: two different models serialize against each other when they share a lockKey', async () => {
  const inst = tmpInst();
  const holder = child(`
    const h = arb.acquire(${JSON.stringify(inst)}, { cls: 'draft', model: 'model-a', lockKey: 'shared-endpoint', taskId: 'w1' });
    process.stdout.write('ready');
    setTimeout(() => { h.release(); process.exit(0); }, 1500);
  `);
  await ready(holder);

  const waiter = child(`
    const s = Date.now();
    const h = arb.acquire(${JSON.stringify(inst)}, { cls: 'draft', model: 'model-b', lockKey: 'shared-endpoint', taskId: 'w2' });
    process.stdout.write(String(Date.now() - s));
    h.release();
  `);
  const [wr] = await Promise.all([waitExit(waiter), waitExit(holder)]);
  const waited = Number(wr.out);
  assert.ok(waited >= 500, `model-b should have waited behind model-a's shared-endpoint lock, waited ${waited}ms (child err: ${wr.err})`);
});

test('lockKey: two different models do NOT serialize when each keeps its own default (model-keyed) lock', async () => {
  const inst = tmpInst();
  const holder = child(`
    const h = arb.acquire(${JSON.stringify(inst)}, { cls: 'draft', model: 'model-a', taskId: 'w1' });
    process.stdout.write('ready');
    setTimeout(() => { h.release(); process.exit(0); }, 900);
  `);
  await ready(holder);

  const other = child(`
    const s = Date.now();
    const h = arb.acquire(${JSON.stringify(inst)}, { cls: 'draft', model: 'model-b', taskId: 'w2' });
    process.stdout.write(String(Date.now() - s));
    h.release();
  `);
  const [orr] = await Promise.all([waitExit(other), waitExit(holder)]);
  const waited = Number(orr.out);
  assert.ok(waited < 500, `model-b should NOT have waited for model-a's separate lock, waited ${waited}ms (child err: ${orr.err})`);
});

// ---- waitForSlot isolation tests (HUB0071 2/3) ------------------------------------------
// Each path is exercised directly against a mock ticket dir, never touching flock or the
// compat-marker code. `pid: 1` gives liveTickets a guaranteed-live, different pid.

function rawTicket(dir, name, data) {
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, name);
  fs.writeFileSync(fp, JSON.stringify(data));
  return fp;
}

function makeTicket(dir, name, fp, myRank, mySeqNum, cls, key, taskId, phase, model) {
  return { fp, name, myRank, mySeqNum, dir, key, cls, taskId, phase, model };
}

test('waitForSlot: timeout -- deadline passed -> safeUnlink(fp) + timeout Error', () => {
  const inst = tmpInst();
  const dir = arb.ticketsDir(inst, 'm');
  const high = rawTicket(dir, '0000000000000000.1.aaaa.json',
    { pid: 1, cls: 'interactive', taskId: null, phase: null, model: 'm', startedAt: 'x', holding: false, cancelRequested: false });
  const myName = '0000000000000009.' + process.pid + '.bbbb.json';
  const fp = rawTicket(dir, myName,
    { pid: process.pid, cls: 'draft', taskId: 't', phase: 'p', model: 'm', startedAt: 'x', holding: false, cancelRequested: false });
  const ticket = makeTicket(dir, myName, fp, 2, 900, 'draft', 'm', 't', 'p', 'm');
  const realNow = Date.now;
  Date.now = () => 2_000_000; // controlled clock: past the deadline below
  try {
    assert.throws(
      () => arb.waitForSlot(ticket, inst, { deadline: 1_999_999 }),
      (err) => /timed out waiting to reach the head of the queue/.test(err.message),
    );
  } finally {
    Date.now = realNow;
  }
  assert.equal(fs.existsSync(fp), false, 'safeUnlink(fp) must have removed our ticket');
  fs.unlinkSync(high);
});

test('waitForSlot: sweep-recovery -- swept ticket is re-written (same fields) and the loop continues to a break', () => {
  const inst = tmpInst();
  const dir = arb.ticketsDir(inst, 'm');
  const myName = '0000000000000010.' + process.pid + '.cccc.json';
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, myName); // absent: liveTickets will not find us -> re-write -> continue
  const ticket = makeTicket(dir, myName, fp, 2, 100, 'draft', 'm', 't9', 'phase9', 'm9');
  arb.waitForSlot(ticket, inst, { deadline: Date.now() + 60_000 });
  const t = JSON.parse(fs.readFileSync(fp, 'utf8'));
  assert.equal(t.pid, process.pid);
  assert.equal(t.cls, 'draft');
  assert.equal(t.taskId, 't9');
  assert.equal(t.phase, 'phase9');
  assert.equal(t.model, 'm9');
  assert.equal(t.holding, false);
  assert.equal(t.cancelRequested, false);
  assert.ok(t.startedAt, 're-write carries a startedAt');
});

test('waitForSlot: cancellation -- cancelRequested on our ticket -> cleanup + gpuArbiterCancelled throw', () => {
  const inst = tmpInst();
  const dir = arb.ticketsDir(inst, 'm');
  const myName = '0000000000000011.' + process.pid + '.dddd.json';
  const fp = rawTicket(dir, myName,
    { pid: process.pid, cls: 'draft', taskId: 't', phase: null, model: 'm', startedAt: new Date().toISOString(), holding: false, cancelRequested: true });
  const ticket = makeTicket(dir, myName, fp, 2, 110, 'draft', 'm', 't', null, 'm');
  assert.throws(
    () => arb.waitForSlot(ticket, inst, { deadline: Date.now() + 60_000 }),
    (err) => err.gpuArbiterCancelled === true && /cancelled while waiting/.test(err.message),
  );
  assert.equal(fs.existsSync(fp), false, 'cleanup must have unlinked our ticket');
});

test('waitForSlot: higher-priority / earlier-peer -- no higher-rank ticket and no earlier same-rank peer -> break (later peer does not block)', () => {
  const inst = tmpInst();
  const dir = arb.ticketsDir(inst, 'm');
  const myName = '0000000000000200.' + process.pid + '.eeee.json';
  const fp = rawTicket(dir, myName,
    { pid: process.pid, cls: 'draft', taskId: 't', phase: null, model: 'm', startedAt: new Date().toISOString(), holding: false, cancelRequested: false });
  const peer = rawTicket(dir, '0000000000000300.1.ffff.json',
    { pid: 1, cls: 'draft', taskId: 'p', phase: null, model: 'm', startedAt: new Date().toISOString(), holding: false, cancelRequested: false });
  const ticket = makeTicket(dir, myName, fp, 2, 200, 'draft', 'm', 't', null, 'm');
  arb.waitForSlot(ticket, inst, { deadline: Date.now() + 60_000 });
  fs.unlinkSync(peer);
});

test('lockKey: ticket dir/liveTickets are keyed on lockKey, not model, and the ticket still records model', async () => {
  const inst = tmpInst();
  let live;
  await arb.withGpu(inst, { cls: 'draft', model: 'model-a', lockKey: 'shared-endpoint', taskId: 't1' }, async () => {
    live = arb.liveTickets(inst, 'shared-endpoint');
    assert.equal(live.length, 1);
    assert.equal(live[0].model, 'model-a');
    // Nothing under the model-a-only ticket dir -- it was never used as the key.
    assert.deepEqual(arb.liveTickets(inst, 'model-a'), []);
  });
  assert.deepEqual(arb.liveTickets(inst, 'shared-endpoint'), []);
});

// 2026-12-08 (the 600 s local-turn wait): a per-call ticket taken INSIDE a ticket this pid already holds (runPlanWithTools' per-turn
// 'draft' ticket inside an outer withGpu) must not queue behind a higher-class waiter -- that waiter needs the flock the outer ticket holds.
test('acquire: a nested acquire inside a ticket this pid holds proceeds at once while an interactive place of another pid waits', async () => {
  const inst = tmpInst();
  const holder = child(`
    process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS = '4';
    const outer = arb.acquire(${JSON.stringify(inst)}, { cls: 'draft', model: 'm', taskId: 'outer' });
    process.stdout.write('ready');
    const waitPlace = setInterval(() => {
      if (!arb.liveTickets(${JSON.stringify(inst)}, 'm').some((t) => t.place)) return;
      clearInterval(waitPlace);
      const s = Date.now();
      let inner;
      try { inner = arb.acquire(${JSON.stringify(inst)}, { cls: 'draft', model: 'm', taskId: 'inner' }); }
      catch (e) { process.stdout.write('|threw:' + e.message); outer.release(); process.exit(0); }
      process.stdout.write('|inner:' + (Date.now() - s));
      inner.release(); outer.release(); process.exit(0);
    }, 50);
  `);
  await ready(holder);
  // The place is released only after the holder reports its nested acquire (|inner: or |threw:) or exits, so a
  // nested acquire that returns is shown to return while the place is still held. The check is an event order,
  // not an elapsed-time comparison. A wrong wait makes the holder hit its 4 s lock timeout and print |threw:.
  const place = spawnChild(['-e', `const arb = require(${JSON.stringify(MOD)});
    const p = arb.holdPlace(${JSON.stringify(inst)}, { cls: 'interactive', model: 'm', taskId: 'chat' });
    process.stdin.once('data', () => { p.release(); process.exit(0); });`], { stdio: ['pipe', 'pipe', 'pipe'] });
  place.stdin.on('error', () => {});
  let released = false;
  const releasePlace = () => { if (!released) { released = true; place.stdin.end('release\n'); } };
  holder.stdout.on('data', (d) => { if (/\|(inner|threw):/.test(String(d))) releasePlace(); });
  holder.on('exit', releasePlace);
  const [res] = await Promise.all([waitExit(holder), waitExit(place)]);
  assert.ok(/\|inner:\d+/.test(res.out) && !/\|threw:/.test(res.out), `the nested acquire should succeed while the place is held, got: ${res.out} ${res.err}`);
});

// A pid with no ticket of its own is not covered by the nested-acquire skip: it must still queue behind an interactive
// place of another pid. Order is recorded in an append file. The place appends 'released' before it releases, so a
// waiting acquire can only append 'inner' after 'released'. Residual gap (not closed here): a wrong skip that returns
// between 'entering' and the release can still pass; a direct probe of the place lock would close that.
test('acquire: a non-holder pid still waits behind an interactive place of another pid', async () => {
  const inst = tmpInst();
  const order = path.join(inst, 'order.log');
  const onceOut = (cp, text) => new Promise((res, rej) => {
    let s = ''; let err = '';
    const f = (d) => { s += d; if (s.includes(text)) { cp.stdout.off('data', f); res(); } };
    cp.stdout.on('data', f);
    cp.stderr.on('data', (d) => { err += d; });
    cp.once('exit', () => rej(new Error(`child exited before "${text}": ${err}`)));
  });
  const place = spawnChild(['-e', `const arb = require(${JSON.stringify(MOD)});
    const fs = require('fs');
    const p = arb.holdPlace(${JSON.stringify(inst)}, { cls: 'interactive', model: 'm', taskId: 'chat' });
    process.stdout.write('placed');
    process.stdin.once('data', () => { fs.appendFileSync(${JSON.stringify(order)}, 'released\\n'); p.release(); process.exit(0); });`], { stdio: ['pipe', 'pipe', 'pipe'] });
  place.stdin.on('error', () => {});
  await onceOut(place, 'placed');
  const other = child(`const fs = require('fs');
    process.stdout.write('entering');
    const h = arb.acquire(${JSON.stringify(inst)}, { cls: 'draft', model: 'm', taskId: 'other' });
    fs.appendFileSync(${JSON.stringify(order)}, 'inner\\n');
    h.release(); process.exit(0);`);
  await onceOut(other, 'entering');
  place.stdin.end('release\n');
  await Promise.all([waitExit(place), waitExit(other)]);
  const lines = fs.readFileSync(order, 'utf8').trim().split('\n');
  assert.deepEqual(lines, ['released', 'inner'], `the non-holder acquire ran before the place released: ${lines.join(' then ')}`);
});

// ---- unloadLane (rx580 site-yield FF-2, 2026-12-09) ----
const RX580 = { id: 'worker-rx580', gpu: 'rx580', env: { OLLAMA_URL: 'http://100.96.112.78:11434', LOCAL_MODEL: 'qwen3-vl:8b-instruct' }, model: 'qwen3-vl:8b-instruct' };
const CLOUD = { id: 'worker-cloud3', gpu: 'cloud3', provider: 'cloud', env: { OLLAMA_URL: 'http://127.0.0.1:7460' }, model: 'claude-haiku' };
function recorder(status) {
  const calls = [];
  const post = async (url, body, timeoutMs) => { calls.push({ url, body, timeoutMs }); if (status instanceof Error) throw status; return { status }; };
  return { calls, post };
}

test('unloadLane: unloads exactly the lane model on the lane endpoint with keep_alive 0, by lane id or gpu slug', async () => {
  for (const key of ['worker-rx580', 'rx580']) {
    const r = recorder(200);
    const ok = await arb.unloadLane(key, { lanes: [CLOUD, RX580], post: r.post, log: () => {} });
    assert.equal(ok, true);
    assert.equal(r.calls.length, 1);
    assert.equal(r.calls[0].url, 'http://100.96.112.78:11434/api/generate');
    assert.deepEqual(Object.keys(r.calls[0].body), ['model', 'keep_alive']);
  assert.equal(r.calls[0].body.model, 'qwen3-vl:8b-instruct');
  assert.equal(r.calls[0].body.keep_alive, 0);
  }
});

test('unloadLane: logs one line naming the lane, the model and the result', async () => {
  const lines = [];
  await arb.unloadLane('rx580', { lanes: [RX580], post: recorder(200).post, log: (m) => lines.push(m) });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /worker-rx580: qwen3-vl:8b-instruct at http:\/\/100\.96\.112\.78:11434 -> unloaded/);
});

test('unloadLane: false and no call for an unknown lane or GPU, and for a cloud lane', async () => {
  for (const key of ['worker-nope', 'p40', 'cloud3']) {
    const r = recorder(200);
    const lines = [];
    assert.equal(await arb.unloadLane(key, { lanes: [CLOUD, RX580], post: r.post, log: (m) => lines.push(m) }), false);
    assert.equal(r.calls.length, 0, key);
    assert.equal(lines.length, 1);
  }
});

test('unloadLane: false (never a throw) on an HTTP error or a network error', async () => {
  assert.equal(await arb.unloadLane('rx580', { lanes: [RX580], post: recorder(500).post, log: () => {} }), false);
  assert.equal(await arb.unloadLane('rx580', { lanes: [RX580], post: recorder(new Error('ECONNREFUSED')).post, log: () => {} }), false);
});

test('unloadLane: the real HTTP call is refused inside a test run, so no test or mutant can reach a real model', async () => {
  const lines = [];
  // A closed local port, never grimm: if the guard is ever removed the call fails locally instead of reaching a model.
  const SAFE = { ...RX580, env: { ...RX580.env, OLLAMA_URL: 'http://127.0.0.1:9' } };
  const ok = await arb.unloadLane('rx580', { lanes: [SAFE], log: (m) => lines.push(m) });
  assert.equal(ok, false);
  assert.match(lines[0], /refused inside a test run/);
});

// Code-level senders of a model unload: non-test .js files in `dir` with a zero keep_alive value on a line that is code.
// Comment-only lines (// , /*, *) are skipped, so documentation that quotes the call is not read as a sender.
function unloadSenders(dir) {
  const pat = /keep_alive['"]?\s*:\s*0\b/;
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.js') && !f.endsWith('.test.js'))
    .filter((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n')
      .some((line) => { const t = line.trim(); return !/^(\/\/|\/\*|\*)/.test(t) && pat.test(line); }))
    .sort();
}

test('only the arbiter sends a model unload: no other module posts keep_alive 0 in code', () => {
  assert.deepEqual(unloadSenders(__dirname), ['gpu-arbiter.js']);
});

test('unloadSenders: a comment-only mention is not a sender; a code-level unload outside the list is', () => {
  const dir = tmpInst();
  const unload = 'keep_' + 'alive: 0';
  fs.writeFileSync(path.join(dir, 'doc-only.js'), `// posts {model, ${unload}} to Ollama\n/* ${unload} */\n * ${unload}\n`);
  fs.writeFileSync(path.join(dir, 'rogue.js'), `const body = { model: 'm', ${unload} };\n`);
  assert.deepEqual(unloadSenders(dir), ['rogue.js']);
});

test('acquire() passes its class rank to the flock queue, so the lock honours the same class order', () => {
  const fs2 = require('fs'), os2 = require('os'), path2 = require('path');
  const sflMod = require('./single-flight-lock.js');
  const dir = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'arbiter-rank-test-'));
  const holder = sflMod.acquire(dir, undefined, { skipPriorityBackoff: true });   // the flock is taken: the arbiter call below waits in the queue
  const code = `require(${JSON.stringify(path2.join(__dirname, 'gpu-arbiter.js'))}).acquire(${JSON.stringify(dir)}, { cls: 'review' }).release();`;
  const child = spawnChild(['-e', code], { stdio: 'ignore' });
  const qdir = sflMod.queueDirPath(dir, undefined);
  const until = Date.now() + 10000;
  let seen = null;
  while (Date.now() < until && seen === null) {
    try { const n = fs2.readdirSync(qdir)[0]; if (n) { const t = fs2.readFileSync(path2.join(qdir, n), 'utf8'); if (t !== '') seen = t; } } catch { /* not there yet */ }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  sflMod.release(holder);
  child.kill('SIGTERM');   // the child this test started itself
  assert.equal(seen, '1');  // 'review' is rank 1
});

// ---- load gate + OOM-kill hold (2026-12-21) ----
const memMb = (mb) => () => ({ availableMb: mb, swapFreeMb: null, swapTotalMb: null });

test('checkLoadFits refuses a load when fake MemAvailable is below the model size, and names both numbers', () => {
  const inst = tmpInst();
  const r = arb.checkLoadFits({ instancesDir: inst, model: 'm:35b', requiredMb: 17 * 1024, readMem: memMb(12 * 1024) });
  assert.equal(r.ok, false);
  assert.match(r.reason, /m:35b needs ~17\.0 GB to load, 12\.0 GB available/);
  assert.equal(arb.checkLoadFits({ instancesDir: inst, model: 'm:35b', requiredMb: 17 * 1024, readMem: memMb(20 * 1024) }).ok, true);
  assert.equal(arb.checkLoadFits({ instancesDir: inst, model: 'm:35b', requiredMb: 17 * 1024, readMem: () => null }).ok, true, 'unreadable meminfo fails open');
});

test('after recordLoadKill the gate refuses at equal memory, allows at more, and status shows the kill count', () => {
  const inst = tmpInst();
  const rec = arb.recordLoadKill({ instancesDir: inst, model: 'm:35b', memAvailableMb: 18 * 1024, at: '2026-12-17T19:04:31Z', detail: 'signal: killed' });
  assert.equal(rec.killCount, 1);
  const held = arb.checkLoadFits({ instancesDir: inst, model: 'm:35b', readMem: memMb(18 * 1024) });
  assert.equal(held.ok, false);
  assert.match(held.reason, /killed at 2026-12-17T19:04:31Z with 18\.0 GB available \(kills: 1\)/);
  assert.equal(arb.checkLoadFits({ instancesDir: inst, model: 'm:35b', readMem: memMb(19 * 1024) }).ok, true);
  const st = arb.status(inst, 'm:35b').loadGuard;
  assert.equal(st.held, true);
  assert.equal(st.killCount, 1);
  assert.equal(st.lastKillAt, '2026-12-17T19:04:31Z');
  assert.match(st.line, /^load held since 2026-12-17T19:04:31Z: .*\(kills 1\)$/);
  arb.recordLoadSuccess({ instancesDir: inst, model: 'm:35b' });
  const after = arb.status(inst, 'm:35b').loadGuard;
  assert.equal(after.held, false);
  assert.equal(after.killCount, 1, 'kill count kept as history');
});
