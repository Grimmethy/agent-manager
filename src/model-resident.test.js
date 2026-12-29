'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('./model-resident.js');

const MODEL = 'ornith:35b';
const psOf = (models) => async () => ({ ok: true, json: async () => ({ models }) });
const loaded = (ctx = 49152) => [{ name: MODEL, context_length: ctx }];

function harness({ psSequence }) {
  const calls = { ps: 0, warm: [], locks: 0 };
  let i = 0;
  const fetchFn = async () => { calls.ps += 1; const m = psSequence[Math.min(i++, psSequence.length - 1)]; return m === null ? { ok: false } : { ok: true, json: async () => ({ models: m }) }; };
  const post = async (u, body, timeoutMs, headers, opts) => { calls.warm.push({ u, body, timeoutMs, opts }); };
  const withLock = async (dir, fn, key, opts) => { calls.locks += 1; calls.lockKey = key; calls.lockOpts = opts; return fn(); };
  return { calls, args: { url: 'http://x:1', model: MODEL, numCtx: 49152, instancesDir: '/i', fetchFn, post, withLock, log: () => {} } };
}

test.beforeEach(() => R.clearCache());

test('resident at the wanted context: no lock, no warm-up', async () => {
  const h = harness({ psSequence: [loaded()] });
  const r = await R.ensureResident(h.args);
  assert.equal(r.resident, true);
  assert.equal(h.calls.locks, 0);
  assert.equal(h.calls.warm.length, 0);
});

test('not resident: exactly one warm-up under the model-warmup lock, never-expire keep_alive, load-length timeout', async () => {
  const h = harness({ psSequence: [[], []] });
  const r = await R.ensureResident(h.args);
  assert.equal(r.resident, true);
  assert.equal(h.calls.lockKey, R.WARM_LOCK_KEY);
  assert.equal(h.calls.lockOpts.skipPriorityBackoff, true);
  assert.equal(h.calls.warm.length, 1);
  assert.equal(h.calls.warm[0].body.keep_alive, '8760h');
  assert.equal(h.calls.warm[0].body.options.num_ctx, 49152);
  assert.equal(h.calls.warm[0].timeoutMs, 30 * 60 * 1000);
});

test('the warm-up passes its own 30-minute whole-call deadline as opts.deadlineMs (fifth argument)', async () => {
  const h = harness({ psSequence: [[], []] });
  await R.ensureResident(h.args);
  assert.equal(h.calls.warm.length, 1);
  assert.equal(h.calls.warm[0].opts.deadlineMs, 1800000);
});

test('loaded at a DIFFERENT context counts as not resident', async () => {
  const h = harness({ psSequence: [loaded(8192), loaded(8192)] });
  await R.ensureResident(h.args);
  assert.equal(h.calls.warm.length, 1);
});

test('a waiter whose predecessor finished the load while it queued sends no warm-up of its own', async () => {
  const h = harness({ psSequence: [[], loaded()] });
  const r = await R.ensureResident(h.args);
  assert.equal(r.resident, true);
  assert.equal(h.calls.locks, 1);
  assert.equal(h.calls.warm.length, 0);
});

test('three concurrent callers produce one warm-up (shared lock + recheck)', async () => {
  let resident = false; let warm = 0; let chain = Promise.resolve();
  const fetchFn = async () => ({ ok: true, json: async () => ({ models: resident ? loaded() : [] }) });
  const post = async () => { warm += 1; await new Promise((r) => setTimeout(r, 30)); resident = true; };
  const withLock = (dir, fn) => { const run = chain.then(fn); chain = run.catch(() => {}); return run; };
  const base = { url: 'http://x:1', model: MODEL, numCtx: 49152, instancesDir: '/i', fetchFn, post, withLock, log: () => {} };
  await Promise.all([R.ensureResident(base), R.ensureResident(base), R.ensureResident(base)]);
  assert.equal(warm, 1);
});

test('a positive answer is cached so a burst costs one /api/ps', async () => {
  const h = harness({ psSequence: [loaded()] });
  await R.ensureResident(h.args); await R.ensureResident(h.args); await R.ensureResident(h.args);
  assert.equal(h.calls.ps, 1);
});

// Load gate + kill hold (2026-12-21): fake memory, fake HTTP and a temp instancesDir, so nothing reaches ollama or /proc.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const arb = require('./gpu-arbiter.js');
const memOf = (mb) => () => ({ availableMb: mb, swapFreeMb: null, swapTotalMb: null });
const tmpInst = () => fs.mkdtempSync(path.join(os.tmpdir(), 'model-resident-guard-'));

test('three concurrent callers against an OOM-killed load: exactly one load, killCount 1, every caller gets model-unavailable', async () => {
  const inst = tmpInst();
  let warm = 0; let chain = Promise.resolve();
  const fetchFn = async () => ({ ok: true, json: async () => ({ models: [] }) });
  const post = async () => {
    warm += 1;
    const e = new Error('Ollama HTTP 500: {"error":"llama-server process has terminated: signal: killed"}');
    e.code = 'OLLAMA_HTTP_ERROR'; e.statusCode = 500; e.serverKilled = true;
    throw e;
  };
  const withLock = (dir, fn) => { const run = chain.then(fn); chain = run.catch(() => {}); return run; };
  const base = { url: 'http://x:1', model: MODEL, numCtx: 49152, instancesDir: inst, fetchFn, post, withLock, log: () => {}, readMem: memOf(18 * 1024), requiredMb: 0 };
  const results = await Promise.allSettled([R.ensureResident(base), R.ensureResident(base), R.ensureResident(base)]);
  assert.equal(warm, 1, 'one load per kill, not one per caller');
  for (const r of results) {
    assert.equal(r.status, 'rejected');
    assert.equal(r.reason.code, 'model-unavailable');
    assert.match(r.reason.message, /killed/);
  }
  const st = arb.status(inst, MODEL).loadGuard;
  assert.equal(st.killCount, 1);
  assert.equal(st.held, true);
  assert.match(st.line, /^load held since .*\(kills 1\)$/);
});

test('a load the gate refuses makes no HTTP load call at all', async () => {
  const inst = tmpInst();
  const h = harness({ psSequence: [[], []] });
  await assert.rejects(() => R.ensureResident({ ...h.args, instancesDir: inst, readMem: memOf(10 * 1024), requiredMb: 17 * 1024 }),
    (e) => { assert.equal(e.code, 'model-unavailable'); assert.match(e.reason, /needs ~17\.0 GB to load, 10\.0 GB available/); return true; });
  assert.equal(h.calls.warm.length, 0);
});

test('after a kill, a later request with more memory loads and clears the hold', async () => {
  const inst = tmpInst();
  arb.recordLoadKill({ instancesDir: inst, model: MODEL, memAvailableMb: 18 * 1024 });
  const h1 = harness({ psSequence: [[], []] });
  await assert.rejects(() => R.ensureResident({ ...h1.args, instancesDir: inst, readMem: memOf(18 * 1024), requiredMb: 0 }), /model unavailable/);
  assert.equal(h1.calls.warm.length, 0);
  const h2 = harness({ psSequence: [[], []] });
  const r = await R.ensureResident({ ...h2.args, instancesDir: inst, readMem: memOf(24 * 1024), requiredMb: 0 });
  assert.equal(r.resident, true);
  assert.equal(h2.calls.warm.length, 1);
  assert.equal(arb.status(inst, MODEL).loadGuard.held, false);
  assert.equal(arb.status(inst, MODEL).loadGuard.killCount, 1);
});

test('a warm-up that times out (OLLAMA_TIMEOUT) rejects model-unavailable and sends no caller request', async () => {
  const { OLLAMA_ERROR_CODES } = require('./ollama-http.js');
  const h = harness({ psSequence: [[], []] });
  let posts = 0;
  const post = async () => { posts += 1; const e = new Error('Ollama request timed out after 1800000ms'); e.code = OLLAMA_ERROR_CODES.TIMEOUT; throw e; };
  await assert.rejects(() => R.ensureResident({ ...h.args, post }),
    (e) => { assert.equal(e.code, 'model-unavailable'); assert.match(e.reason, /timed out/); return true; });
  assert.equal(posts, 1, 'only the warm-up was attempted; no caller request follows');
});

test('a warm-up that fails with another error still resolves resident false', async () => {
  const { OLLAMA_ERROR_CODES } = require('./ollama-http.js');
  const h = harness({ psSequence: [[], []] });
  const post = async () => { const e = new Error('connection refused'); e.code = OLLAMA_ERROR_CODES.CONNECTION_ERROR; throw e; };
  const r = await R.ensureResident({ ...h.args, post });
  assert.equal(r.resident, false);
  assert.match(r.error, /connection refused/);
});

test('degrades instead of throwing: unreachable /api/ps, no instancesDir, failed warm-up', async () => {
  const h1 = harness({ psSequence: [null] });
  assert.equal((await R.ensureResident(h1.args)).skipped, 'ps-unreachable');
  const h2 = harness({ psSequence: [[]] });
  assert.equal((await R.ensureResident({ ...h2.args, instancesDir: null })).skipped, 'not-configured');
  const h3 = harness({ psSequence: [[], []] });
  const r3 = await R.ensureResident({ ...h3.args, post: async () => { throw new Error('boom'); } });
  assert.equal(r3.resident, false);
  assert.match(r3.error, /boom/);
});

// Mutation map (reasoning, not tooling): each new test fails if the named line of src/model-resident.js is removed or inverted.
//  - no context_length test: the `!m.context_length` clause in isResident.
//  - cache expiry test: the `cache.get(key) || 0) > now()` comparison and the RESIDENT_CACHE_MS expiry set.
//  - ModelUnavailableError test: the name/code/reason assignments in the class constructor.
//  - AGENT_MANAGER_MODEL_LOAD_MB test: the `Number.isFinite(n) && n > 0` guard in configuredLoadMb.

test('a loaded model with no context_length counts as resident at any wanted numCtx', async () => {
  const h = harness({ psSequence: [[{ name: MODEL }]] });
  const r = await R.ensureResident(h.args);
  assert.equal(r.resident, true);
  assert.equal(h.calls.warm.length, 0);
});

test('the resident cache expires after RESIDENT_CACHE_MS on the injected clock, so /api/ps is read again', async () => {
  let t = 0;
  const h = harness({ psSequence: [loaded()] });
  const args = { ...h.args, now: () => t };
  await R.ensureResident(args);
  t += 29 * 1000;
  await R.ensureResident(args);
  assert.equal(h.calls.ps, 1);
  t += 2 * 1000;
  await R.ensureResident(args);
  assert.equal(h.calls.ps, 2);
});

test('ModelUnavailableError exposes name, code and reason', () => {
  const e = new R.ModelUnavailableError('no room');
  assert.ok(e instanceof Error);
  assert.equal(e.name, 'ModelUnavailableError');
  assert.equal(e.code, 'model-unavailable');
  assert.equal(e.reason, 'no room');
  assert.equal(e.message, 'model unavailable: no room');
});

test('AGENT_MANAGER_MODEL_LOAD_MB that is zero, negative or non-numeric adds no load size to the gate', async () => {
  const prev = process.env.AGENT_MANAGER_MODEL_LOAD_MB;
  try {
    for (const v of ['0', '-5', 'abc']) {
      process.env.AGENT_MANAGER_MODEL_LOAD_MB = v;
      R.clearCache(); // the previous iteration's positive answer is cached under the same key
      const h = harness({ psSequence: [[], []] });
      const seen = [];
      const arbiter = { checkLoadFits: (a) => { seen.push(a.requiredMb); return { ok: true, availableMb: 1024 }; }, recordLoadSuccess: () => {} };
      const r = await R.ensureResident({ ...h.args, instancesDir: tmpInst(), readMem: memOf(1024), arbiter });
      assert.equal(r.resident, true, `value ${v}`);
      assert.equal(h.calls.warm.length, 1, `value ${v}`);
      assert.deepEqual(seen, [0], `value ${v}: the gate must be given requiredMb 0`);
    }
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_MODEL_LOAD_MB; else process.env.AGENT_MANAGER_MODEL_LOAD_MB = prev;
  }
});
