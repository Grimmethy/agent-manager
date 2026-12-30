'use strict';
// The arbiter's critical class. In its own file: gpu-arbiter.test.js is near the size limit.
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const arb = require('./gpu-arbiter.js');

const MOD = require.resolve('./gpu-arbiter.js');

// Opt-in CPU load (GPU_ARBITER_TEST_LOAD_MS): one busy child per core, each bounded by its own deadline.
const LOAD_MS = Number(process.env.GPU_ARBITER_TEST_LOAD_MS || 0);
if (LOAD_MS > 0) {
  for (let i = 0; i < os.cpus().length; i += 1) {
    spawn(process.execPath, ['-e', `const end = Date.now() + ${LOAD_MS}; while (Date.now() < end) { /* busy */ }`], { stdio: 'ignore' }).unref();
  }
}

function tmpInst() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-arbiter-test-'));
}

// Run a snippet in a fresh node process (arb.acquire blocks synchronously, so in-process
// contention tests need real children -- same shape as single-flight-lock.test.js).
function child(js, stdin = 'ignore') {
  return spawn(process.execPath, ['-e', `const arb = require(${JSON.stringify(MOD)}); ${js}`], { stdio: [stdin, 'pipe', 'pipe'] });
}
function waitExit(cp) {
  return new Promise((res) => {
    let out = ''; let err = '';
    cp.stdout.on('data', (d) => { out += d; });
    cp.stderr.on('data', (d) => { err += d; });
    cp.on('exit', (code, sig) => res({ code, sig, out, err }));
  });
}
// Resolve once a holder child has actually acquired (it writes 'ready' right after arb.acquire). A fixed
// sleep(300) here was a race: under full-suite load the child starts late, so the waiter's measured wait
// fell short of the assertion's floor (observed: 413ms < 500ms).
function ready(cp, boundMs = 30000) {
  return new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error('holder never sent its ready event')), boundMs);
    cp.stdout.once('data', () => { clearTimeout(timer); res(); });
    cp.once('exit', () => { clearTimeout(timer); rej(new Error('holder exited before acquiring')); });
  });
}

// ---- the critical class -------------------------------------------------------------------
function withGpuClass(value, fn) {
  const prev = process.env.AGENT_MANAGER_GPU_CLASS;
  if (value === null) delete process.env.AGENT_MANAGER_GPU_CLASS; else process.env.AGENT_MANAGER_GPU_CLASS = value;
  try { return fn(); } finally { if (prev === undefined) delete process.env.AGENT_MANAGER_GPU_CLASS; else process.env.AGENT_MANAGER_GPU_CLASS = prev; }
}
// A child that waits for the GPU, records its turn in `order`, and lets go.
function waiter(inst, order, cls, taskId, env = '') {
  return child(`
    ${env}
    const h = arb.acquire(${JSON.stringify(inst)}, { cls: '${cls}', model: 'm', taskId: '${taskId}' });
    require('fs').appendFileSync(${JSON.stringify(order)}, '${taskId} ' + arb.liveTickets(${JSON.stringify(inst)}, 'm').find((t) => t.holding).cls + '\\n');
    h.release();
  `);
}
// Resolve when the waiter's ticket file appears (acquire writes it before blocking). Watch first, then
// check, so a ticket written in between is not missed. The timer is only a failure bound.
function queued(inst, taskId) {
  return new Promise((res, rej) => {
    const seen = () => arb.liveTickets(inst, 'm').some((t) => t.taskId === taskId);
    let timer = null;
    const watcher = fs.watch(inst, { recursive: true }, () => { if (seen()) finish(); });
    function finish(err) { clearTimeout(timer); watcher.close(); if (err) rej(err); else res(); }
    timer = setTimeout(() => finish(new Error(`${taskId} never queued`)), 30000);
    if (seen()) finish();
  });
}
// The holder: announces ready, then releases only when the test writes 'release' to its stdin.
function makeHolder(inst, cls) {
  return child(`
    const h = arb.acquire(${JSON.stringify(inst)}, { cls: '${cls}', model: 'm', taskId: 'running' });
    process.stdout.write('ready');
    require('readline').createInterface({ input: process.stdin }).once('line', () => { h.release(); process.exit(0); });
  `, 'pipe');
}

test('critical is served next: ahead of every waiting class, and the running holder is left alone', async () => {
  for (const holderCls of ['direct', 'interactive']) {
    const inst = tmpInst();
    const order = path.join(inst, 'order.txt');
    const holder = makeHolder(inst, holderCls);
    await ready(holder);
    const kids = [holder];
    for (const cls of ['audit', 'draft', 'review', 'interactive']) {
      kids.push(waiter(inst, order, cls, `w-${cls}`));
      await queued(inst, `w-${cls}`);
    }
    kids.push(waiter(inst, order, 'critical', 'w-critical'));   // arrives last
    await queued(inst, 'w-critical');
    holder.stdin.write('release\n');
    const done = await Promise.all(kids.map(waitExit));
    assert.deepEqual(done.map((d) => d.code), [0, 0, 0, 0, 0, 0], `the holder of class ${holderCls} finished and nobody was killed: ${done.map((d) => d.err).join('')}`);
    assert.deepEqual(fs.readFileSync(order, 'utf8').trim().split('\n'),
      ['w-critical critical', 'w-interactive interactive', 'w-review review', 'w-draft draft', 'w-audit audit']);
  }
});

test('AGENT_MANAGER_GPU_CLASS=critical makes a draft request critical, ahead of a waiting interactive one; any other value does not', async () => {
  const inst = tmpInst();
  const order = path.join(inst, 'order.txt');
  const holder = makeHolder(inst, 'draft');
  await ready(holder);
  const chat = waiter(inst, order, 'interactive', 'w-chat');
  await queued(inst, 'w-chat');
  const lane = waiter(inst, order, 'draft', 'w-lane', "process.env.AGENT_MANAGER_GPU_CLASS = 'critical';");
  await queued(inst, 'w-lane');
  holder.stdin.write('release\n');
  await Promise.all([holder, chat, lane].map(waitExit));
  assert.deepEqual(fs.readFileSync(order, 'utf8').trim().split('\n'), ['w-lane critical', 'w-chat interactive']);
  for (const [value, expected] of [['critical', 'critical'], ['review', 'draft'], ['', 'draft'], [null, 'draft']]) {
    withGpuClass(value, () => {
      const h = arb.acquire(tmpInst(), { cls: 'draft', model: 'm' });
      assert.equal(JSON.parse(fs.readFileSync(h.ticketPath, 'utf8')).cls, expected, String(value));
      h.release();
    });
  }
  withGpuClass('critical', () => {
    const dir = tmpInst();
    const place = arb.holdPlace(dir, { cls: 'draft', model: 'm' });
    assert.equal(arb.status(dir, 'm').reserved[0].cls, 'critical');
    place.release();
  });
});

test('a critical request interrupts nothing: cancelBelow with it marks no ticket', () => {
  withGpuClass(null, () => {
    const inst = tmpInst();
    const h = arb.acquire(inst, { cls: 'audit', model: 'm' });
    assert.deepEqual(arb.cancelBelow(inst, 'm', 'critical'), []);
    assert.equal(h.cancelled(), false);
    assert.equal(arb.liveTickets(inst, 'm')[0].cancelRequested, false);
    h.release();
  });
});

test('a holder that never sends its ready event fails the wait, naming that event', async () => {
  const cp = child('setInterval(() => {}, 1000);');
  try {
    await assert.rejects(ready(cp, 300), /never sent its ready event/);
  } finally { cp.kill(); }
});

test('a waiting critical request leaves the marker that makes the lanes outside the arbiter yield; a draft one does not', () => {
  withGpuClass(null, () => {
    for (const [cls, expected] of [['critical', 1], ['draft', 0]]) {
      const inst = tmpInst();
      const h = arb.acquire(inst, { cls, model: 'm' });
      let names = [];
      try { names = fs.readdirSync(path.join(inst, '.discuss-waiting')); } catch { /* never made */ }
      assert.equal(names.length, expected, cls);
      h.release();
    }
  });
});
