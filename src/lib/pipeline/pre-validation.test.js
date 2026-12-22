const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'preval-home-'));
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'preval-repo-'));
fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
fs.writeFileSync(path.join(repo, 'src', 'real.js'), '// real\n');

const { preValidateDraft, MAX_PRE_VALIDATION_RETRIES } = require('./pre-validation.js');

test('clean draft: no retries and no regeneration', async () => {
  const task = { id: 't-clean' };
  let calls = 0;
  const r = await preValidateDraft({
    task, draft: 'Fix `src/real.js` only.', repoRoot: repo,
    regenerate: async () => { calls += 1; return ''; },
  });
  assert.equal(r.status, 'ok');
  assert.equal(calls, 0);
  assert.equal(task.metadata.preValidationRetries, 0);
});

test('fabricated path after 2 retries: blocked, names the path and the count', async () => {
  const task = { id: 't-block' };
  const seen = [];
  const bad = 'Edit `src/ghost.js` and `src/real.js`.';
  const r = await preValidateDraft({
    task, draft: bad, repoRoot: repo,
    regenerate: async (args) => { seen.push(args); return bad; },
  });
  assert.equal(MAX_PRE_VALIDATION_RETRIES, 2);
  assert.equal(seen.length, 2);
  assert.equal(r.status, 'blocked');
  assert.match(r.blockedReason, /src\/ghost\.js/);
  assert.match(r.blockedReason, /2/);
  assert.equal(task.metadata.preValidationRetries, 2);
  assert.equal(task.metadata.lastFabricatedPath, 'src/ghost.js');
  assert.deepEqual(seen[0].grounding, ['src/real.js']);
  assert.deepEqual(seen[0].fabricated, ['src/ghost.js']);
});

test('fabricated path fixed on first regeneration: ok after 1 retry', async () => {
  const task = { id: 't-fix' };
  let calls = 0;
  const r = await preValidateDraft({
    task, draft: 'Edit `src/ghost.js`.', repoRoot: repo,
    regenerate: async () => { calls += 1; return 'Edit `src/real.js`.'; },
  });
  assert.equal(r.status, 'ok');
  assert.equal(r.draft, 'Edit `src/real.js`.');
  assert.equal(calls, 1);
  assert.equal(task.metadata.preValidationRetries, 1);
  assert.equal(task.metadata.lastFabricatedPath, 'src/ghost.js');
});
