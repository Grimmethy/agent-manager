'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');

const mod = require('./candidate-path-grounding.js');
const REPO_ROOT = path.join(__dirname, '..');
const CLIENT_PATH = require.resolve('./local-client.js');

// Replace local-client.js in the require cache with a stub that records each call.
function stubClient(impl) {
  const calls = [];
  const stub = (...args) => {
    calls.push(args[0]);
    return impl(...args);
  };
  const previous = require.cache[CLIENT_PATH];
  require.cache[CLIENT_PATH] = {
    id: CLIENT_PATH,
    filename: CLIENT_PATH,
    loaded: true,
    exports: { callOnce: stub },
  };
  return {
    calls,
    restore() {
      if (previous) require.cache[CLIENT_PATH] = previous;
      else delete require.cache[CLIENT_PATH];
    },
  };
}

test('module exports listGroundingCandidates and regroundOnce', () => {
  assert.equal(typeof mod.listGroundingCandidates, 'function');
  assert.equal(typeof mod.regroundOnce, 'function');
});

test('listGroundingCandidates returns deduplicated, existing, repo-relative paths', () => {
  const got = mod.listGroundingCandidates(REPO_ROOT, 'candidate path grounding');
  assert.ok(Array.isArray(got));
  assert.ok(got.includes('src/candidate-path-grounding.js'));
  assert.equal(new Set(got).size, got.length, 'no duplicates');
  for (const p of got) {
    assert.ok(!path.isAbsolute(p), `repo-relative: ${p}`);
    assert.ok(fs.existsSync(path.join(REPO_ROOT, p)), `exists: ${p}`);
  }
});

test('listGroundingCandidates returns [] when no keyword matches', () => {
  assert.deepEqual(mod.listGroundingCandidates(REPO_ROOT, 'zzqqxxnomatchtokenzz'), []);
});

test('regroundOnce makes exactly one call with only the prompt key', async () => {
  const stub = stubClient(async () => 'Files: src/candidate-path-grounding.js');
  try {
    const out = await mod.regroundOnce(['src/nope-missing.js'], { draft: 'd', repoRoot: REPO_ROOT });
    assert.equal(stub.calls.length, 1);
    assert.deepEqual(Object.keys(stub.calls[0]), ['prompt']);
    assert.equal(typeof stub.calls[0].prompt, 'string');
    assert.equal(out, 'Files: src/candidate-path-grounding.js');
  } finally {
    stub.restore();
  }
});

test('regroundOnce returns null after one call when the client throws', async () => {
  const stub = stubClient(async () => { throw new Error('boom'); });
  try {
    const out = await mod.regroundOnce(['src/nope-missing.js'], { draft: 'd', repoRoot: REPO_ROOT });
    assert.equal(out, null);
    assert.equal(stub.calls.length, 1);
  } finally {
    stub.restore();
  }
});

test('regroundOnce returns null after one call when the reply is empty', async () => {
  const stub = stubClient(async () => '   ');
  try {
    const out = await mod.regroundOnce(['src/nope-missing.js'], { draft: 'd', repoRoot: REPO_ROOT });
    assert.equal(out, null);
    assert.equal(stub.calls.length, 1);
  } finally {
    stub.restore();
  }
});
