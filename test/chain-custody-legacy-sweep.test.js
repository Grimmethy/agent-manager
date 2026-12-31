'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runLegacySweep, watchRules } = require('../src/chain-custody-legacy-sweep');

function makeRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-sweep-test-')); }

function put(root, state, id, body) {
  const dir = path.join(root, 'queue', state);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.json');
  fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  return file;
}

function recorder(fn) {
  const calls = [];
  const handOff = async (c) => { calls.push(c); return fn ? fn(c) : true; };
  return { calls, handOff };
}

const STUCK = {
  'done-pointing ledger row': 'ledger row points at done',
  'needs-clarification': 'needs clarification on scope',
  'parked': 'parked waiting on owner',
  'stalled': 'task stalled',
  'blocked': 'blocked by upstream',
};

test('before and after counts for the five stuck categories; after is not above before', async () => {
  const root = makeRoot();
  try {
    let n = 0;
    for (const [cause, text] of Object.entries(STUCK)) {
      n += 1;
      const body = cause === 'needs-clarification'
        ? { needsClarification: { reason: text } }
        : { blockedReason: text };
      put(root, 'blocked', `SYN-${n}`, body);
    }
    const { handOff } = recorder();
    const out = await runLegacySweep(root, { handOff });
    for (const cause of Object.keys(STUCK)) {
      assert.equal(out.before[cause], 1, `before ${cause}`);
      assert.ok((out.after[cause] || 0) <= out.before[cause], `after ${cause}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('three records of one cause plus one of another give exactly two cases', async () => {
  const root = makeRoot();
  try {
    put(root, 'blocked', 'SYN-A1', { blockedReason: 'parked waiting on owner' });
    put(root, 'blocked', 'SYN-A2', { blockedReason: 'parked waiting on owner' });
    put(root, 'blocked', 'SYN-A3', { blockedReason: 'parked waiting on owner' });
    put(root, 'blocked', 'SYN-B1', { blockedReason: 'task stalled' });
    const { handOff } = recorder();
    const out = await runLegacySweep(root, { handOff });
    assert.equal(out.cases.length, 2);
    const parked = out.cases.find((c) => c.causeClass === 'parked');
    assert.deepEqual(parked.taskIds, ['SYN-A1', 'SYN-A2', 'SYN-A3']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an unparseable record lands in unclassified and the run still returns', async () => {
  const root = makeRoot();
  try {
    put(root, 'blocked', 'SYN-OK', { blockedReason: 'blocked by upstream' });
    put(root, 'blocked', 'SYN-BAD', '{not json');
    const { handOff } = recorder();
    const out = await runLegacySweep(root, { handOff });
    assert.deepEqual(out.unclassified, ['SYN-BAD']);
    assert.equal(out.before.blocked, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('drain records where every run failed are counted and grouped by cause', async () => {
  const root = makeRoot();
  try {
    put(root, 'blocked', 'SYN-D1', { runs: [{ ok: false }, { ok: false }] });
    put(root, 'blocked', 'SYN-D2', { runs: [{ ok: false }] });
    const { handOff } = recorder(() => { throw new Error('hand-off refused'); });
    const out = await runLegacySweep(root, { handOff });
    assert.equal(out.before['drain-failing-every-run'], 2);
    const drain = out.cases.find((c) => c.causeClass === 'drain-failing-every-run');
    assert.deepEqual(drain.taskIds, ['SYN-D1', 'SYN-D2']);
    assert.deepEqual([...out.failed].sort(), ['SYN-D1', 'SYN-D2']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Fake fs for watchRules: readFileSync returns the current content; watch captures the listener and the error handler.
function fakeFs(content) {
  const state = { content, listener: null, errorFn: null, watchCalls: 0, closed: 0 };
  const watcher = {
    on(ev, fn) { if (ev === 'error') state.errorFn = fn; },
    close() { state.closed += 1; },
  };
  state.fs = {
    readFileSync: () => state.content,
    watch: (_p, fn) => { state.watchCalls += 1; state.listener = fn; return watcher; },
  };
  return state;
}

const FAKE_RULES = '/nonexistent-synthetic/rules.json';

test('two unchanged events give one run', () => {
  const st = fakeFs('rules v1');
  const calls = [];
  const h = watchRules(FAKE_RULES, (p) => calls.push(p), { fs: st.fs, log: () => {} });
  st.listener('change');
  st.listener('change');
  assert.equal(calls.length, 1);
  assert.equal(h.status, 'up');
});

test('changed content gives one more run', () => {
  const st = fakeFs('rules v1');
  const calls = [];
  watchRules(FAKE_RULES, (p) => calls.push(p), { fs: st.fs, log: () => {} });
  st.listener('change');
  st.content = 'rules v2';
  st.listener('change');
  assert.equal(calls.length, 2);
});

test('events during a run give exactly one re-check after it', () => {
  const st = fakeFs('a');
  let runs = 0;
  watchRules(FAKE_RULES, () => {
    runs += 1;
    if (runs === 1) { st.content = 'b'; st.listener('change'); }
  }, { fs: st.fs, log: () => {} });
  st.listener('change');
  assert.equal(runs, 2);
});

test('a watch error is reported without throwing, and nothing is closed or re-armed', () => {
  const st = fakeFs('rules v1');
  const logs = [];
  const h = watchRules(FAKE_RULES, () => {}, { fs: st.fs, log: (m) => logs.push(m) });
  assert.doesNotThrow(() => st.errorFn(new Error('EPERM')));
  assert.equal(h.status, 'down');
  assert.ok(logs.some((m) => m.includes('rules watch down')));
  assert.equal(st.closed, 0);
  assert.equal(st.watchCalls, 1);
});

test('the watch stays open after it fires', () => {
  const st = fakeFs('rules v1');
  const calls = [];
  const h = watchRules(FAKE_RULES, (p) => calls.push(p), { fs: st.fs, log: () => {} });
  st.listener('change');
  assert.equal(calls.length, 1);
  assert.equal(st.closed, 0);
  assert.equal(st.watchCalls, 1);
  assert.equal(h.status, 'up');
});
