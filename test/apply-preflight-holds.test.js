'use strict';

// Apply preflight holds: tracked runtime data gets a named one-line fix, a repo with no
// origin remote gets one 'no origin remote' record, and non-runtime dirt stays generic.
// Uses node:test. No git is run: the helpers take parsed porcelain text or a fake run().

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  classifyDirtyPaths,
  buildRuntimeDataHoldText,
  buildNoOriginHoldText,
  hasOriginRemote,
} = require('../src/lib/apply-clone-dirt.js');
const { setRepoApplyHold, getRepoApplyHold } = require('../src/lib/repo-apply-hold.js');

function tempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-preflight-holds-'));
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}

test('storyforge stories/enough.json is classified as runtime data, not unattributable', () => {
  const r = classifyDirtyPaths(' M stories/enough.json\n', 'storyforge');
  assert.deepEqual(r.runtimeData, ['stories/enough.json']);
  assert.deepEqual(r.unattributable, []);
});

test('runtime-data hold text names the file and the one-line fix, not the generic error', () => {
  const text = buildRuntimeDataHoldText(['stories/enough.json'], '/repo');
  assert.ok(text.includes('stories/enough.json'));
  assert.ok(text.includes('git update-index --assume-unchanged stories/enough.json'));
  assert.ok(!text.includes('uncommitted tracked changes'));
});

test('a non-runtime tracked dirty file stays unattributable (generic dirty-clone error path)', () => {
  const r = classifyDirtyPaths(' M src/hooks/useTour.ts\n', 'storyforge');
  assert.deepEqual(r.unattributable, ['src/hooks/useTour.ts']);
  assert.deepEqual(r.runtimeData, []);
});

test('mixed runtime data plus real dirt: real dirt still decides, runtime file is not the only reason', () => {
  const r = classifyDirtyPaths(' M stories/enough.json\n M src/app.js\n', 'storyforge');
  assert.deepEqual(r.runtimeData, ['stories/enough.json']);
  assert.deepEqual(r.unattributable, ['src/app.js']);
});

test('no-origin hold text says "no origin remote"', () => {
  assert.ok(buildNoOriginHoldText('/repo').includes('no origin remote'));
});

test('two apply tasks on one no-origin repo produce exactly one hold record', () => {
  const repo = tempRepo();
  try {
    const text = buildNoOriginHoldText(repo);
    const first = setRepoApplyHold(repo, { reason: 'no-origin-remote', files: [], at: '2026-01-01T00:00:00.000Z', hold: text });
    const second = setRepoApplyHold(repo, { reason: 'no-origin-remote', files: [], at: '2026-01-02T00:00:00.000Z', hold: text });
    assert.equal(second.at, first.at, 'second call must return the first record unchanged');
    const stored = getRepoApplyHold(repo);
    assert.equal(stored.reason, 'no-origin-remote');
    assert.ok(stored.hold.includes('no origin remote'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('hasOriginRemote is false when git fails or prints nothing, true when a URL is printed', () => {
  assert.equal(hasOriginRemote(() => { throw new Error('No such remote'); }), false);
  assert.equal(hasOriginRemote(() => ''), false);
  assert.equal(hasOriginRemote(() => 'https://example.invalid/x.git\n'), true);
});

test('recoverable known path stays out of unattributable and runtimeData', () => {
  const r = classifyDirtyPaths(' M Docs/CHANGE_REVIEW_CANDIDATES.md\n', 'storyforge');
  assert.deepEqual(r.recoverable, ['Docs/CHANGE_REVIEW_CANDIDATES.md']);
  assert.deepEqual(r.unattributable, []);
  assert.deepEqual(r.runtimeData, []);
});

test('runtime file with no repo key is unattributable and the runtime map is never consulted', () => {
  const rtPath = require.resolve('../src/lib/runtime-data-paths.js');
  const acPath = require.resolve('../src/lib/apply-clone-dirt.js');
  const saved = require.cache[rtPath];
  const calls = [];
  const fake = { RUNTIME_DATA_PATHS: {}, isRuntimeDataPath: (k, p) => { calls.push([k, p]); return true; } };
  require.cache[rtPath] = { id: rtPath, filename: rtPath, loaded: true, exports: fake };
  delete require.cache[acPath];
  try {
    const mod = require(acPath);
    const r = mod.classifyDirtyPaths(' M stories/enough.json\n');
    assert.deepEqual(calls, []);
    assert.deepEqual(r.unattributable, ['stories/enough.json']);
    assert.deepEqual(r.runtimeData, []);
  } finally {
    delete require.cache[acPath];
    if (saved) require.cache[rtPath] = saved; else delete require.cache[rtPath];
  }
});

test('runtime file under a repo key that does not list it is unattributable', () => {
  const r = classifyDirtyPaths(' M stories/enough.json\n', 'books');
  assert.deepEqual(r.unattributable, ['stories/enough.json']);
  assert.deepEqual(r.runtimeData, []);
});

test('quoted porcelain path is unquoted before classification', () => {
  const r = classifyDirtyPaths(' M "stories/enough.json"\n', 'storyforge');
  assert.deepEqual(r.runtimeData, ['stories/enough.json']);
});

test('hold text names every runtime file given, not only the first', () => {
  const text = buildRuntimeDataHoldText(['stories/enough.json', 'stories/other.json'], '/repo');
  assert.ok(text.includes('stories/enough.json'));
  assert.ok(text.includes('stories/other.json'));
});

test('whitespace-only origin output counts as no origin remote', () => {
  assert.equal(hasOriginRemote(() => ' \n'), false);
});

test('classifying and building runtime-data hold text issues no child_process call', () => {
  const cp = require('child_process');
  const names = ['execFileSync', 'spawnSync', 'execSync', 'exec', 'execFile', 'spawn'];
  const saved = {};
  const hits = [];
  for (const n of names) {
    saved[n] = cp[n];
    cp[n] = () => { hits.push(n); throw new Error('no child_process call allowed on the hold-text path'); };
  }
  try {
    const r = classifyDirtyPaths(' M stories/enough.json\n', 'storyforge');
    buildRuntimeDataHoldText(r.runtimeData, '/repo');
    assert.deepEqual(hits, []);
  } finally {
    for (const n of names) cp[n] = saved[n];
  }
});
