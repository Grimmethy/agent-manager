'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const concerns = require('../src/concern.js');
const { writeJsonAtomicSync } = require('../src/atomic-write.js');
const { run } = require('./ceo-daily-check.js');

const SCRIPT = path.join(__dirname, 'ceo-daily-check.js');
const LEDGER = 'ceo-daily-check.ledger.jsonl';
const T_BEFORE = '2026-12-10T09:00:00.000Z';
const T_LEDGER = '2026-12-20T00:00:00.000Z';
const T_AFTER = '2026-12-21T09:00:00.000Z';
const T_RUN = '2026-12-21T12:00:00.000Z';
const T_NEXT = '2026-12-22T12:00:00.000Z';

// A scratch pipeline and state folder. Filing goes to a stub, never the live queue.
function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ceo-daily-'));
  const box = { root, pipeline: path.join(root, 'pipeline'), state: path.join(root, 'state'), queued: [] };
  fs.mkdirSync(path.join(box.pipeline, 'queue', 'pending'), { recursive: true });
  fs.mkdirSync(box.state, { recursive: true });
  box.cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  box.opts = {
    pipelineDir: box.pipeline,
    stateDir: box.state,
    enqueue: (record) => box.queued.push(record.id),
    dequeue: () => {},
  };
  return box;
}

function study(box, { id, title, note, noteAt, daily = true }) {
  const record = concerns.newRecord({ id, title: title || `Study ${id}`, body: 'the study', premium: false, now: T_BEFORE });
  if (daily) concerns.decide(record, { action: 'daily', on: true }, { by: 'owner', now: T_BEFORE });
  if (note) concerns.decide(record, { action: 'note', note }, { by: 'owner', now: noteAt });
  writeJsonAtomicSync(path.join(box.pipeline, 'queue', 'pending', `${id}.json`), record);
  return record;
}

function writeLedger(box, at) {
  fs.writeFileSync(path.join(box.state, LEDGER), `${JSON.stringify({ at, checked: 0, moved: 0, stalled: 0 })}\n`);
}

function ledgerLines(box) {
  const file = path.join(box.state, LEDGER);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
}

function pendingRecords(box) {
  const dir = path.join(box.pipeline, 'queue', 'pending');
  return fs.readdirSync(dir)
    .filter((n) => n.startsWith('concern-') && n.endsWith('.json'))
    .map((n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')));
}

function raisedFrom(box, id) {
  return pendingRecords(box).filter((r) => r.raisedFrom === id);
}

function cli(box, args = []) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_MANAGER_PIPELINE_DIR: box.pipeline, AGENT_MANAGER_STATE_DIR: box.state },
  });
}

test('a concern with a note since the last check is moved and files nothing', () => {
  const box = sandbox();
  try {
    writeLedger(box, T_LEDGER);
    study(box, { id: 'concern-alpha-1', note: 'drafted the plan', noteAt: T_AFTER });
    const r = run({ ...box.opts, now: T_RUN });
    assert.deepStrictEqual([r.checked, r.moved, r.stalled], [1, 1, 0]);
    assert.deepStrictEqual(r.filed, []);
    assert.strictEqual(pendingRecords(box).length, 1);
  } finally {
    box.cleanup();
  }
});

test('with no ledger yet, a concern with any note counts as moved', () => {
  const box = sandbox();
  try {
    study(box, { id: 'concern-iota-8', note: 'first note', noteAt: T_BEFORE });
    const r = run({ ...box.opts, now: T_RUN });
    assert.deepStrictEqual([r.checked, r.moved, r.stalled], [1, 1, 0]);
  } finally {
    box.cleanup();
  }
});

test('a stalled concern files one premium CEO concern titled with the study, holding its last note, date and next step', () => {
  const box = sandbox();
  try {
    writeLedger(box, T_LEDGER);
    study(box, { id: 'concern-beta-2', title: 'Beta study', note: 'waiting on the API key, next: ask ops', noteAt: T_BEFORE });
    const r = run({ ...box.opts, now: T_RUN });
    assert.deepStrictEqual([r.checked, r.moved, r.stalled], [1, 0, 1]);
    assert.strictEqual(r.filed.length, 1);
    const [ceo] = raisedFrom(box, 'concern-beta-2');
    assert.strictEqual(ceo.title, 'Beta study');
    assert.strictEqual(ceo.premiumPriority, true);
    assert.strictEqual(ceo.concern.role, 'ceo');
    const body = ceo.promptContext.rawText;
    assert.ok(body.includes('waiting on the API key, next: ask ops'));
    assert.ok(body.includes(T_BEFORE));
  } finally {
    box.cleanup();
  }
});

test('a stalled concern that already has an open CEO concern files no second one', () => {
  const box = sandbox();
  try {
    writeLedger(box, T_LEDGER);
    study(box, { id: 'concern-gamma-3', note: 'stuck', noteAt: T_BEFORE });
    const first = run({ ...box.opts, now: T_RUN });
    const second = run({ ...box.opts, now: T_NEXT });
    assert.strictEqual(first.filed.length, 1);
    assert.strictEqual(second.stalled, 1);
    assert.strictEqual(second.filed.length, 0);
    assert.strictEqual(raisedFrom(box, 'concern-gamma-3').length, 1);
    assert.strictEqual(box.queued.length, 1);
  } finally {
    box.cleanup();
  }
});

test('with nothing marked for a daily check, nothing is counted or filed', () => {
  const box = sandbox();
  try {
    writeLedger(box, T_LEDGER);
    study(box, { id: 'concern-delta-4', note: 'old', noteAt: T_BEFORE, daily: false });
    const r = run({ ...box.opts, now: T_RUN });
    assert.deepStrictEqual([r.checked, r.moved, r.stalled], [0, 0, 0]);
    assert.deepStrictEqual(r.filed, []);
  } finally {
    box.cleanup();
  }
});

test('an unreadable concern record is named, and the CLI exits 1', () => {
  const box = sandbox();
  try {
    fs.writeFileSync(path.join(box.pipeline, 'queue', 'pending', 'concern-broken-5.json'), '{not json');
    const r = run({ ...box.opts, now: T_RUN });
    assert.deepStrictEqual(r.unreadable.map((u) => u.id), ['concern-broken-5']);
    const out = cli(box);
    assert.strictEqual(out.status, 1);
    assert.ok(out.stdout.includes('concern-broken-5'));
  } finally {
    box.cleanup();
  }
});

test('a dry run prints the counts and the concern it would file, and writes no ledger line and no concern file', () => {
  const box = sandbox();
  try {
    writeLedger(box, T_LEDGER);
    study(box, { id: 'concern-epsilon-6', note: 'old', noteAt: T_BEFORE });
    const before = ledgerLines(box);
    const r = run({ ...box.opts, now: T_RUN, dryRun: true });
    assert.deepStrictEqual([r.checked, r.moved, r.stalled], [1, 0, 1]);
    assert.strictEqual(r.wouldFile.length, 1);
    assert.deepStrictEqual(ledgerLines(box), before);
    assert.strictEqual(pendingRecords(box).length, 1);
    assert.deepStrictEqual(box.queued, []);
    const out = cli(box, ['--dry-run']);
    assert.strictEqual(out.status, 0);
    assert.ok(out.stdout.includes('dry run: checked 1, moved 0, stalled 1'));
    assert.deepStrictEqual(ledgerLines(box), before);
  } finally {
    box.cleanup();
  }
});

test('each run appends one ledger line with the time, checked, moved and stalled counts', () => {
  const box = sandbox();
  try {
    writeLedger(box, T_LEDGER);
    study(box, { id: 'concern-zeta-7', note: 'done a bit', noteAt: T_AFTER });
    run({ ...box.opts, now: T_RUN });
    const lines = ledgerLines(box);
    assert.strictEqual(lines.length, 2);
    const last = JSON.parse(lines[1]);
    assert.deepStrictEqual(Object.keys(last).sort(), ['at', 'checked', 'moved', 'stalled']);
    assert.deepStrictEqual(last, { at: T_RUN, checked: 1, moved: 1, stalled: 0 });
  } finally {
    box.cleanup();
  }
});
