'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { detectInPlan, detectInDiff, checkP5, checkP5Diff } = require('./visible-state-detector.js');

test('plan: new state is flagged', () => {
  const cases = {
    ledger: '2. Create a new ledger file that appends one row per retry.',
    'state-file': '2. Add a new file under ~/.local/state/agent-manager/ for the counters.',
    queue: '2. Create a new queue folder, queue/parked, for stalled tasks.',
    'record-field': '2. Add a lastSeenAt field to the lane record.',
  };
  for (const [kind, line] of Object.entries(cases)) {
    assert.ok(detectInPlan(`1. Open the module.\n${line}\n3. Run the tests.`).some((h) => h.kind === kind), kind);
  }
  assert.ok(detectInPlan('2. Write each event to a new events.jsonl file.').some((h) => h.kind === 'ledger'));
});

test('plan: plain code, docs, tests and existing state are not flagged', () => {
  assert.deepEqual(detectInPlan('1. Change the cache update so it records the new value.\n2. Add a focused test for it.'), []);
  assert.deepEqual(detectInPlan('1. Update the README section about retries.'), []);
  assert.deepEqual(detectInPlan('1. Add a case to src/ledger.test.js for the new ledger reader.'), []);
  assert.deepEqual(detectInPlan('1. Read the existing ledger and add a new filter to the report.'), []);
});

test('checkP5: accepted and rejected answers', () => {
  const hits = [{ kind: 'ledger', evidence: 'new ledger' }];
  assert.equal(checkP5([], undefined).ok, true);
  assert.equal(checkP5(hits, 'shows in the Queue tab, one card line').ok, true);
  assert.equal(checkP5(hits, 'no person would ask: internal retry bookkeeping').ok, true);
  for (const bad of [undefined, '', 'not applicable', 'shows in', 'shows in somewhere nice']) {
    const r = checkP5(hits, bad);
    assert.equal(r.ok, false, String(bad));
    assert.match(r.message, /P-5: shows in/);
  }
});

test('checkP5Diff: the named place must be added by the diff', () => {
  const hits = [{ kind: 'ledger', evidence: 'x' }];
  const answer = 'shows in the Lanes tab strip line';
  assert.equal(checkP5Diff(hits, answer, { addedUiLines: ['+<div>Lanes tab strip line</div>'] }).ok, true);
  assert.equal(checkP5Diff(hits, answer, { addedUiLines: [] }).ok, false);
  assert.equal(checkP5Diff(hits, answer, { addedUiLines: [], uiHasLabel: () => true }).ok, false);
  assert.equal(checkP5Diff([], undefined).ok, true);
});

// These six diffs are repo-history changes that added state with no UI. They stand in for the
// replay and are NOT sweep proposals.
test('diffs: the six repo-history diffs are all flagged', () => {
  const dir = path.join(__dirname, '..', 'test', 'fixtures', 'p5-history');
  const files = fs.readdirSync(dir).filter((f) => /^state-\d+\.diff$/.test(f));
  assert.equal(files.length, 6);
  for (const f of files) {
    assert.ok(detectInDiff(fs.readFileSync(path.join(dir, f), 'utf8')).length > 0, f);
  }
});

test('diff: tests, docs and plain code are not flagged; a new status key is', () => {
  const plain = 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@\n-const x = 1;\n+const x = 2;\n';
  assert.deepEqual(detectInDiff(plain), []);
  const test = 'diff --git a/src/a.test.js b/src/a.test.js\nnew file mode 100644\n--- /dev/null\n+++ b/src/a.test.js\n@@\n+fs.appendFileSync(\'x.jsonl\', y);\n';
  assert.deepEqual(detectInDiff(test), []);
  const field = 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@\n   const r = {\n+    retryCount: 0,\n   };\n';
  assert.deepEqual(detectInDiff(field).map((h) => h.kind), ['record-field']);
  const old = field.replace('   const r = {', '   retryCount: 1,');
  assert.deepEqual(detectInDiff(old), []);
});

test('module has no timers', () => {
  const src = fs.readFileSync(path.join(__dirname, 'visible-state-detector.js'), 'utf8');
  assert.doesNotMatch(src, /setInterval|setTimeout/);
});
