'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runLegacySweep } = require('./chain-custody-legacy-sweep');

function makeRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-sweep-')); }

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

const handedIds = (calls) => calls.flatMap((c) => c.taskIds);

test('a missing handOff rejects before any scan', async () => {
  const root = makeRoot();
  try {
    const file = put(root, 'blocked', 'T-1', { blockedReason: 'blocked' });
    const stub = recorder();
    let result;
    await assert.rejects(
      async () => { result = await runLegacySweep(root, { handOff: undefined, stubHandOff: stub.handOff }); },
      /handOff/
    );
    assert.equal(stub.calls.length, 0);
    assert.equal(result, undefined);
    assert.ok(fs.existsSync(file));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('invalid JSON goes to unclassified and the valid records are still handed off', async () => {
  const root = makeRoot();
  try {
    put(root, 'blocked', 'T-good', { blockedReason: 'blocked' });
    put(root, 'blocked', 'T-bad', '{not json');
    const { calls, handOff } = recorder();
    const out = await runLegacySweep(root, { handOff });
    assert.deepEqual(out.unclassified, ['T-bad']);
    assert.deepEqual(handedIds(calls), ['T-good']);
    assert.deepEqual(out.failed, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a throwing or false hand-off puts its taskIds in failed and leaves files in place', async () => {
  const root = makeRoot();
  try {
    const files = [
      put(root, 'blocked', 'T-A1', { blockedReason: 'blocked alpha' }),
      put(root, 'blocked', 'T-A2', { blockedReason: 'blocked alpha' }),
      put(root, 'blocked', 'T-B1', { blockedReason: 'blocked beta' }),
      put(root, 'blocked', 'T-C1', { blockedReason: 'blocked gamma' }),
    ];
    const { handOff } = recorder((c) => {
      if (c.taskIds.includes('T-A1')) throw new Error('boom');
      if (c.taskIds.includes('T-B1')) return false;
      return true;
    });
    const out = await runLegacySweep(root, { handOff });
    assert.deepEqual([...out.failed].sort(), ['T-A1', 'T-A2', 'T-B1']);
    for (const f of files) assert.ok(fs.existsSync(f), f);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('level is feature-developer, general-developer or design-gap by the shared fields', async () => {
  const root = makeRoot();
  try {
    put(root, 'blocked', 'T-F1', { blockedReason: 'blocked feat', featureSlug: 'feat-x', module: 'm1' });
    put(root, 'blocked', 'T-F2', { blockedReason: 'blocked feat', featureSlug: 'feat-x', module: 'm2' });
    put(root, 'blocked', 'T-G1', { blockedReason: 'blocked gen', module: 'm3' });
    put(root, 'blocked', 'T-G2', { blockedReason: 'blocked gen', module: 'm3' });
    put(root, 'blocked', 'T-D1', { blockedReason: 'blocked design', featureSlug: 'a', module: 'm4' });
    put(root, 'blocked', 'T-D2', { blockedReason: 'blocked design', featureSlug: 'b', module: 'm5' });
    const { handOff } = recorder();
    const out = await runLegacySweep(root, { handOff });
    const levelOf = (id) => out.cases.find((c) => c.taskIds.includes(id)).level;
    assert.equal(levelOf('T-F1'), 'feature-developer');
    assert.equal(levelOf('T-F2'), 'feature-developer');
    assert.equal(levelOf('T-G1'), 'general-developer');
    assert.equal(levelOf('T-D1'), 'design-gap');
    assert.equal(levelOf('T-D2'), 'design-gap');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a null needsClarification reads as no clarification, so the sweep does not throw', async () => {
  const root = makeRoot();
  try {
    put(root, 'blocked', 'SYN-N1', { needsClarification: null, blockedReason: 'task stalled' });
    const { handOff } = recorder();
    const out = await runLegacySweep(root, { handOff });
    assert.equal(out.cases.length, 1);
    assert.deepEqual(out.cases[0].taskIds, ['SYN-N1']);
    assert.equal(out.before.stalled, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('skipped state folders are never read', async () => {
  const root = makeRoot();
  try {
    put(root, 'done', 'T-DONE', { blockedReason: 'blocked' });
    put(root, 'worklogs', 'T-WL', { blockedReason: 'blocked' });
    put(root, 'pending_verdicts', 'T-PV', { blockedReason: 'blocked' });
    put(root, '_archived_no_action', 'T-ARC', { blockedReason: 'blocked' });
    put(root, 'blocked', 'T-LIVE', { blockedReason: 'blocked' });
    const { calls, handOff } = recorder();
    const out = await runLegacySweep(root, { handOff });
    assert.deepEqual(handedIds(calls), ['T-LIVE']);
    assert.deepEqual(out.unclassified, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('result has exactly the six keys and no record text', async () => {
  const root = makeRoot();
  try {
    put(root, 'needs-clarification', 'T-S1', {
      needsClarification: { reason: 'SECRET-REASON-1', openQuestions: 'SECRET-Q-2' },
      blockedReason: 'SECRET-BLK-3',
    });
    const { handOff } = recorder();
    const out = await runLegacySweep(root, { handOff });
    assert.deepEqual(Object.keys(out).sort(), ['after', 'before', 'cases', 'durationMs', 'failed', 'unclassified']);
    const text = JSON.stringify(out);
    for (const marker of ['SECRET-REASON-1', 'SECRET-Q-2', 'SECRET-BLK-3']) assert.ok(!text.includes(marker), marker);
    assert.equal(typeof out.durationMs, 'number');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
