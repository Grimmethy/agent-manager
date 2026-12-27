'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mod = require('./fabricated-path-retry.js');

function makeRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fpr-test-'));
  for (const rel of files) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, '// fixture\n');
  }
  return root;
}

test('findCorrectionCandidate returns the single basename match', () => {
  const root = makeRepo(['lib/near.js', 'src/other.js']);
  assert.strictEqual(mod.findCorrectionCandidate('old/near.js', root), 'lib/near.js');
});

test('findCorrectionCandidate returns null for zero or several matches', () => {
  const root = makeRepo(['a/dup.js', 'b/dup.js']);
  assert.strictEqual(mod.findCorrectionCandidate('x/dup.js', root), null);
  assert.strictEqual(mod.findCorrectionCandidate('x/missing.js', root), null);
});

test('runGroundedRedraft returns false without calling localCall when nothing is fabricated', async () => {
  const root = makeRepo(['src/real.js']);
  const task = { implementResponse: 'Edit `src/real.js` only.', history: [] };
  let calls = 0;
  const attempts = [];
  const result = await mod.runGroundedRedraft(task, { localCall: () => { calls++; return ''; }, repoRoot: root, attempts });
  assert.strictEqual(result, false);
  assert.strictEqual(calls, 0);
  assert.strictEqual(task.history.length, 1);
});

test('runGroundedRedraft returns false when the redraft is clean', async () => {
  const root = makeRepo(['src/real.js']);
  const task = { implementResponse: 'Edit `src/fake.js`.', history: [] };
  const attempts = [];
  const result = await mod.runGroundedRedraft(task, { localCall: () => 'Edit `src/real.js` only.', repoRoot: root, attempts });
  assert.strictEqual(result, false);
  assert.strictEqual(task.implementResponse, 'Edit `src/real.js` only.');
  assert.strictEqual(task.history.length, 1);
});

test('runGroundedRedraft returns true when the redraft is still fabricated', async () => {
  const root = makeRepo(['src/real.js']);
  const task = { implementResponse: 'Edit `src/fake.js`.', history: [] };
  const attempts = [];
  const result = await mod.runGroundedRedraft(task, { localCall: () => 'Edit `src/ghost.js`.', repoRoot: root, attempts });
  assert.strictEqual(result, true);
  assert.strictEqual(attempts.length, 1);
  assert.strictEqual(task.history.length, 1);
});

test('runGroundedRedraft returns true when localCall throws', async () => {
  const root = makeRepo(['src/real.js']);
  const task = { implementResponse: 'Edit `src/fake.js`.', history: [] };
  const result = await mod.runGroundedRedraft(task, { localCall: () => { throw new Error('down'); }, repoRoot: root, attempts: [] });
  assert.strictEqual(result, true);
  assert.strictEqual(task.history.length, 1);
});

test('isDegenerateRevision flags empty, unchanged and prose-only revisions', () => {
  assert.strictEqual(mod.isDegenerateRevision('', 'orig'), true);
  assert.strictEqual(mod.isDegenerateRevision('   \n ', 'orig'), true);
  assert.strictEqual(mod.isDegenerateRevision('same', 'same'), true);
  assert.strictEqual(mod.isDegenerateRevision('Please fix it somewhat.', 'orig'), true);
});

test('isDegenerateRevision accepts a revision with a concrete edit', () => {
  assert.strictEqual(mod.isDegenerateRevision('Change:\n```json\n{"a": 1}\n```', 'orig'), false);
  assert.strictEqual(mod.isDegenerateRevision('{"name": "x"}', 'orig'), false);
});

test('runDegenerateRetry calls localCall once and returns true when still degenerate', async () => {
  const task = { implementResponse: 'orig', critiqueFeedback: 'fix it', history: [] };
  let calls = 0;
  const result = await mod.runDegenerateRetry(task, { localCall: () => { calls++; return ''; }, attempts: [] });
  assert.strictEqual(result, true);
  assert.strictEqual(calls, 1);
  assert.strictEqual(task.history.length, 1);
});

test('runDegenerateRetry returns false and keeps a clean revision on history', async () => {
  const task = { implementResponse: 'orig', history: [] };
  const result = await mod.runDegenerateRetry(task, { localCall: () => '```js\nx\n```', attempts: [] });
  assert.strictEqual(result, false);
  assert.strictEqual(task.history[0].revision, '```js\nx\n```');
});

test('blockWithFabricatedPath sets the block fields and records the path', () => {
  const task = { history: [], priorRejectionFeedback: [] };
  mod.blockWithFabricatedPath(task, 'src/ghost.js', [{ stage: 'grounded-redraft', outcome: 'still-fabricated' }]);
  assert.strictEqual(task.critiqueOutcome, 'fabricated-path');
  assert.strictEqual(task.blockedStage, 'review');
  assert.ok(task.blockedReason.includes('src/ghost.js'));
  assert.strictEqual(task.priorRejectionFeedback.length, 1);
  assert.strictEqual(task.history.length, 1);
});
