'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Isolate state: temp HOME and temp state paths. The module reads no state, but pin them anyway.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-scope-'));
process.env.HOME = path.join(tmp, 'home');
process.env.XDG_STATE_HOME = path.join(tmp, 'state');
fs.mkdirSync(process.env.HOME, { recursive: true });

const { listRepoFiles } = require('../src/grounding-scope.js');

const FIXTURE_FILES = [
  'python/dashboard/chat_sessions.py',
  'src/local-draft.js',
  'docs/agents/workflow-graph.md',
];

function makeFixture() {
  const root = path.join(tmp, 'repo');
  for (const rel of FIXTURE_FILES) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, '// fixture\n');
  }
  return root;
}

test('lists every fixture file as a sorted repo-relative forward-slash path', () => {
  const root = makeFixture();
  const result = listRepoFiles(root);
  assert.deepEqual(result.files, [...FIXTURE_FILES].sort());
});

test('count matches the fixture and scope has no filters', () => {
  const root = makeFixture();
  const result = listRepoFiles(root);
  assert.equal(result.count, FIXTURE_FILES.length);
  assert.equal(result.count, result.files.length);
  assert.deepEqual(result.scope.filters, []);
  assert.equal(result.scope.root, path.resolve(root));
});

test('elapsedMs is a non-negative number', () => {
  const root = makeFixture();
  const result = listRepoFiles(root);
  assert.equal(typeof result.elapsedMs, 'number');
  assert.ok(result.elapsedMs >= 0);
});
