'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'sweep-chain-links.js');

function step(id, n, total, parent, dependsOn) {
  const rec = {
    id,
    title: `task ${id}`,
    history: [],
    promptContext: {
      rawText: `Do part ${n}.\n\nStep ${n} of ${total} of a chain.`,
      decomposedFrom: parent,
    },
  };
  if (dependsOn) rec.dependsOn = dependsOn;
  return rec;
}

// Every mkdtemp pipeline; nothing here touches a real queue.
function seedPipeline(records) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-chain-links-'));
  for (const r of records) {
    const dir = path.join(root, 'queue', 'pending');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${r.id}.json`), JSON.stringify(r, null, 2));
  }
  return root;
}

// Byte snapshot of every file under root, for before/after comparison.
function snapshot(root) {
  const out = new Map();
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else out.set(p, fs.readFileSync(p));
    }
  };
  walk(root);
  return out;
}

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

test('dry run prints the link and leaves every queue file byte-for-byte unchanged', (t) => {
  const root = seedPipeline([
    step('adhoc-a-1', 1, 3, 'parent-1'),
    step('adhoc-b-2', 2, 3, 'parent-1', ['adhoc-a-1']),
    step('adhoc-c-3', 3, 3, 'parent-1'),
  ]);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const before = snapshot(root);

  const res = run([root]);

  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /^adhoc-c-3 would wait for adhoc-b-2$/m);
  assert.deepEqual(snapshot(root), before);
});

test('no pipelineDir prints usage to stderr and exits 2', () => {
  const res = run([]);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /usage: node scripts\/sweep-chain-links\.js <pipelineDir>/);
});

test('an unreadable record path is printed to stderr and counted; the run continues', (t) => {
  const root = seedPipeline([
    step('adhoc-a-1', 1, 3, 'parent-1'),
    step('adhoc-b-2', 2, 3, 'parent-1', ['adhoc-a-1']),
    step('adhoc-c-3', 3, 3, 'parent-1'),
  ]);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bad = path.join(root, 'queue', 'pending', 'adhoc-bad.json');
  fs.writeFileSync(bad, '{not json');

  const res = run([root]);

  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stderr.includes(bad), 'bad file path on stderr');
  assert.match(res.stderr, /unreadable records: 1/);
  assert.match(res.stdout, /^adhoc-c-3 would wait for adhoc-b-2$/m);
});

test('--apply sets dependsOn and a history entry on the linked step; a step with no sibling is byte-for-byte unchanged', (t) => {
  const root = seedPipeline([
    step('adhoc-a-1', 1, 3, 'parent-1'),
    step('adhoc-b-2', 2, 3, 'parent-1'),
    step('adhoc-x-3', 3, 3, 'parent-2'),
  ]);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pending = path.join(root, 'queue', 'pending');
  const orphanFile = path.join(pending, 'adhoc-x-3.json');
  const orphanBefore = fs.readFileSync(orphanFile);

  const res = run([root, '--apply']);

  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /^adhoc-b-2 now waits for adhoc-a-1$/m);
  const linked = JSON.parse(fs.readFileSync(path.join(pending, 'adhoc-b-2.json'), 'utf8'));
  assert.deepEqual(linked.dependsOn, ['adhoc-a-1']);
  assert.equal(linked.history.length, 1);
  assert.equal(linked.history[0].stage, 'chain-link');
  assert.ok(fs.readFileSync(orphanFile).equals(orphanBefore), 'record with no sibling unchanged');
});

test('step 1 of a chain is never linked; the later step is linked to it', (t) => {
  const root = seedPipeline([
    step('adhoc-a-1', 1, 2, 'parent-1'),
    step('adhoc-b-2', 2, 2, 'parent-1'),
  ]);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const res = run([root]);

  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /^adhoc-b-2 would wait for adhoc-a-1$/m);
  assert.doesNotMatch(res.stdout, /^adhoc-a-1 /m);
});
