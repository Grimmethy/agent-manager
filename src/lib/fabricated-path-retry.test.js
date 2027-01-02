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

// Kills the mutant at line 178: `||` -> `&&` in `String(err && err.message || err)`.
// Without the mutant, an Error records just its message; with the mutant,
// the Error object itself is stringified (e.g. "[Error: down]").
test('runGroundedRedraft records exact error message when localCall throws', async () => {
  const root = makeRepo(['src/real.js']);
  const task = { implementResponse: 'Edit `src/fake.js`.', history: [] };
  const attempts = [];
  const result = await mod.runGroundedRedraft(task, { localCall: () => { throw new Error('down'); }, repoRoot: root, attempts });
  assert.strictEqual(result, true);
  assert.strictEqual(attempts[0].outcome, 'call-failed');
  assert.strictEqual(attempts[0].error, 'down');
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

// HOME points at a fresh temp directory so nothing here reaches live state.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fpr-home-'));

test('runUnverifiedPathRevision puts every unverified path name in the prompt', async () => {
  const paths = ['src/health-ledger-backfill.js', 'docs/design-notes/models-and-config-map.md', 'src/apply-retry-check.js', 'facts.knownFixed', 'siblings.count'];
  const seen = [];
  const attempts = [];
  const task = { history: [] };
  const result = await mod.runUnverifiedPathRevision(task, 'draft text', paths, { localCall: (p) => { seen.push(p); return 'revised'; }, attempts });
  assert.strictEqual(seen.length, 1);
  for (const p of paths) assert.ok(seen[0].includes(p), `prompt missing ${p}`);
  assert.deepStrictEqual(result, { failed: false, revision: 'revised' });
  assert.strictEqual(attempts[0].outcome, 'revised');
  assert.strictEqual(task.history.length, 1);
});

test('runUnverifiedPathRevision makes no localCall when the unverified list is empty', async () => {
  let calls = 0;
  const attempts = [];
  const task = { history: [] };
  const result = await mod.runUnverifiedPathRevision(task, 'draft', [], { localCall: () => { calls++; return 'x'; }, attempts });
  assert.deepStrictEqual(result, { failed: false, revision: null });
  assert.strictEqual(calls, 0);
  assert.strictEqual(attempts.length, 0);
});

test('runUnverifiedPathRevision returns a failure and records it when localCall throws', async () => {
  const attempts = [];
  const task = { history: [] };
  const result = await mod.runUnverifiedPathRevision(task, 'draft', ['src/ghost.js'], { localCall: () => { throw new Error('down'); }, attempts });
  assert.strictEqual(result.failed, true);
  assert.strictEqual(attempts.length, 1);
  assert.strictEqual(attempts[0].outcome, 'call-failed');
  assert.strictEqual(task.history.length, 1);
});

// Kills the mutant at line 185: `&&` -> `||` in `String(err && err.message || err)`.
// Without the mutant, a thrown Error records just its message; with the mutant,
// the Error object itself is stringified (e.g. "[Error: down]").
test('runUnverifiedPathRevision records exact error value for Error and string throws', async () => {
  const attempts1 = [];
  const task1 = { history: [] };
  await mod.runUnverifiedPathRevision(task1, 'draft', ['src/ghost.js'], { localCall: () => { throw new Error('down'); }, attempts: attempts1 });
  assert.strictEqual(attempts1[0].outcome, 'call-failed');
  assert.strictEqual(attempts1[0].error, 'down');

  const attempts2 = [];
  const task2 = { history: [] };
  await mod.runUnverifiedPathRevision(task2, 'draft', ['src/ghost.js'], { localCall: () => { throw 'plain'; }, attempts: attempts2 });
  assert.strictEqual(attempts2[0].outcome, 'call-failed');
  assert.strictEqual(attempts2[0].error, 'plain');
});

// Kills the mutant at line 178: `||` -> `&&` in `String(draft || '')`.
// Without the mutant, a truthy draft appears in the prompt; with the mutant,
// `String(draft && '')` always returns '' for truthy drafts.
test('runUnverifiedPathRevision includes the draft in the prompt', async () => {
  const seen = [];
  const attempts = [];
  const task = { history: [] };
  await mod.runUnverifiedPathRevision(task, 'my custom draft text', ['src/ghost.js'], { localCall: (p) => { seen.push(p); return 'revised'; }, attempts });
  assert.strictEqual(seen.length, 1);
  assert.ok(seen[0].includes('my custom draft text'), `prompt missing draft: ${seen[0]}`);
});

test('recoverFabricatedPaths makes exactly one redraft call and names the path still cited', async () => {
  const root = makeRepo(['src/real.js']);
  const task = { implementResponse: 'Edit `src/QuestForge.js`.', history: [] };
  const attempts = [];
  let calls = 0;
  const result = await mod.recoverFabricatedPaths(task, { localCall: () => { calls++; return 'Edit `src/QuestForge.js` again.'; }, repoRoot: root, attempts });
  assert.strictEqual(calls, 1);
  assert.ok(result.fabricated.some((p) => p.includes('QuestForge.js')), JSON.stringify(result));
  assert.strictEqual(result.attempts, attempts);
  assert.strictEqual(attempts.length, 1);
});

test('recoverFabricatedPaths returns an empty list when the redraft is clean', async () => {
  const root = makeRepo(['src/real.js']);
  const task = { implementResponse: 'Edit `src/QuestForge.js`.', history: [] };
  const attempts = [];
  const result = await mod.recoverFabricatedPaths(task, { localCall: () => 'Edit `src/real.js` only.', repoRoot: root, attempts });
  assert.deepStrictEqual(result, { fabricated: [] });
  assert.strictEqual(task.implementResponse, 'Edit `src/real.js` only.');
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

// Kills a mutant that drops SKIP_DIRS handling: node_modules and .git must not be listed.
test('listRealPaths skips node_modules and .git', () => {
  const root = makeRepo(['node_modules/x/a.js', '.git/HEAD', 'src/b.js']);
  assert.deepStrictEqual(mod.listRealPaths(root), ['src/b.js']);
});

// Kills a mutant that drops or inverts the candidate hint branch when there is one near match.
test('runGroundedRedraft hints the likely intended path when there is one near match', async () => {
  const root = makeRepo(['lib/near.js']);
  const task = { implementResponse: 'Edit `src/near.js`.', history: [] };
  const seen = [];
  await mod.runGroundedRedraft(task, { localCall: (p) => { seen.push(p); return 'Edit `lib/near.js` only.'; }, repoRoot: root, attempts: [] });
  assert.strictEqual(seen.length, 1);
  assert.ok(seen[0].includes('- src/near.js (likely intended: lib/near.js)'), seen[0]);
});

// Kills a mutant that adds a likely-intended hint when several files match.
test('runGroundedRedraft gives no likely-intended hint when several files match', async () => {
  const root = makeRepo(['a/dup.js', 'b/dup.js']);
  const task = { implementResponse: 'Edit `x/dup.js`.', history: [] };
  const seen = [];
  await mod.runGroundedRedraft(task, { localCall: (p) => { seen.push(p); return 'Edit `a/dup.js` only.'; }, repoRoot: root, attempts: [] });
  assert.strictEqual(seen.length, 1);
  assert.ok(seen[0].split('\n').includes('- x/dup.js'), seen[0]);
  assert.ok(!seen[0].includes('likely intended'), seen[0]);
});

// Kills a mutant that drops the still-fabricated attempt record or its fabricated list.
test('runGroundedRedraft records still-fabricated with the paths it still cites', async () => {
  const root = makeRepo(['src/real.js']);
  const task = { implementResponse: 'Edit `src/fake.js`.', history: [] };
  const attempts = [];
  await mod.runGroundedRedraft(task, { localCall: () => 'Edit `src/ghost.js`.', repoRoot: root, attempts });
  assert.strictEqual(attempts[0].stage, 'grounded-redraft');
  assert.strictEqual(attempts[0].outcome, 'still-fabricated');
  assert.ok(attempts[0].fabricated.some((p) => p.includes('ghost.js')), JSON.stringify(attempts[0]));
  assert.strictEqual(task.history[0].outcome, 'still-fabricated');
});

// Kills a mutant that drops the call-failed attempt record or its error message.
test('runGroundedRedraft records call-failed with the error message', async () => {
  const root = makeRepo(['src/real.js']);
  const task = { implementResponse: 'Edit `src/fake.js`.', history: [] };
  const attempts = [];
  const result = await mod.runGroundedRedraft(task, { localCall: () => { throw new Error('down'); }, repoRoot: root, attempts });
  assert.strictEqual(result, true);
  assert.strictEqual(attempts.length, 1);
  assert.strictEqual(attempts[0].stage, 'grounded-redraft');
  assert.strictEqual(attempts[0].outcome, 'call-failed');
  assert.ok(attempts[0].error.includes('down'), attempts[0].error);
});

// Pins the typeof-string fallback: a non-string redraft counts as still fabricated and is not applied.
test('runGroundedRedraft treats a non-string redraft as still fabricated', async () => {
  const root = makeRepo(['src/real.js']);
  const task = { implementResponse: 'Edit `src/fake.js`.', history: [] };
  const attempts = [];
  const result = await mod.runGroundedRedraft(task, { localCall: () => undefined, repoRoot: root, attempts });
  assert.strictEqual(result, true);
  assert.strictEqual(attempts.length, 1);
  assert.strictEqual(attempts[0].outcome, 'still-fabricated');
  assert.strictEqual(task.implementResponse, 'Edit `src/fake.js`.');
});

// Kills a mutant that drops the clean attempt record or the clean history entry.
test('runGroundedRedraft records a clean redraft in attempts and history', async () => {
  const root = makeRepo(['src/real.js']);
  const task = { implementResponse: 'Edit `src/fake.js`.', history: [] };
  const attempts = [];
  await mod.runGroundedRedraft(task, { localCall: () => 'Edit `src/real.js` only.', repoRoot: root, attempts });
  assert.strictEqual(attempts[0].outcome, 'clean');
  assert.strictEqual(task.history[0].stage, 'grounded-redraft');
  assert.strictEqual(task.history[0].outcome, 'clean');
});

// Pins recordHistory's Array.isArray guard: a task without history gets one created.
test('runGroundedRedraft creates task.history when it is absent', async () => {
  const root = makeRepo(['src/real.js']);
  const task = { implementResponse: 'Edit `src/real.js` only.' };
  const result = await mod.runGroundedRedraft(task, { localCall: () => '', repoRoot: root, attempts: [] });
  assert.strictEqual(result, false);
  assert.ok(Array.isArray(task.history));
  assert.strictEqual(task.history.length, 1);
  assert.strictEqual(task.history[0].outcome, 'not-needed');
});

// Kills mutants that drop the degenerate or call-failed attempt records of runDegenerateRetry.
test('runDegenerateRetry records degenerate and call-failed outcomes', async () => {
  const attempts = [];
  const task = { implementResponse: 'orig', history: [] };
  await mod.runDegenerateRetry(task, { localCall: () => 'Please fix it somewhat.', attempts });
  assert.strictEqual(attempts[0].outcome, 'degenerate');
  const failed = [];
  const task2 = { implementResponse: 'orig', history: [] };
  const r = await mod.runDegenerateRetry(task2, { localCall: () => { throw new Error('down'); }, attempts: failed });
  assert.strictEqual(r, true);
  assert.strictEqual(failed[0].outcome, 'call-failed');
  assert.ok(failed[0].error.includes('down'), failed[0].error);
});

// Kills a mutant that drops the attempt summary from the block reason.
test('blockWithFabricatedPath names each attempt outcome in the block reason', () => {
  const task = { history: [], priorRejectionFeedback: [] };
  mod.blockWithFabricatedPath(task, 'src/ghost.js', [{ stage: 'grounded-redraft', outcome: 'still-fabricated' }]);
  assert.ok(task.blockedReason.includes('1:grounded-redraft=still-fabricated'), task.blockedReason);
});
