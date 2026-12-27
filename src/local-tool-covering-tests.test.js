// Covering-test note on write_file / edit_file (buildWriteToolHandlers). Fixture repos live in a fresh temp folder; no network, no model.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { buildWriteToolHandlers } = require('./local-tool-client.js');

function git(root, args) {
  return execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
}

function seedFiles(root) {
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'mod.js'), 'exports.value = 1;\n');
  fs.writeFileSync(path.join(root, 'src', 'widget-spec.test.js'),
    "const { value } = require('./mod.js');\nconsole.log(value);\n");
}

function makeRepo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'covering-tests-')));
  seedFiles(root);
  git(root, ['init', '-q']);
  git(root, ['add', '-A']);
  git(root, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base']);
  return root;
}

function makePlainFolder() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'covering-tests-plain-')));
  seedFiles(root);
  return root;
}

function handlersFor(root) {
  return buildWriteToolHandlers([root], path.join(root, 'pipeline'), [], {});
}

test('an edit of a module names the test file that requires it', () => {
  const root = makeRepo();
  const h = handlersFor(root);
  const r = h.edit_file({ path: 'src/mod.js', find: 'value = 1', replace: 'value = 2' });
  assert.strictEqual(r.edited, true);
  assert.ok(typeof r.coveringTests === 'string', 'coveringTests should be set');
  assert.ok(r.coveringTests.startsWith('Review will run these tests for your changes: '), r.coveringTests);
  assert.ok(r.coveringTests.includes('widget-spec.test.js'), r.coveringTests);
});

test('a second edit with the same covering tests has no coveringTests field', () => {
  const root = makeRepo();
  const h = handlersFor(root);
  const first = h.edit_file({ path: 'src/mod.js', find: 'value = 1', replace: 'value = 2' });
  assert.ok(first.coveringTests, 'first edit should show the note');
  const second = h.edit_file({ path: 'src/mod.js', find: 'value = 2', replace: 'value = 3' });
  assert.strictEqual(second.edited, true);
  assert.strictEqual('coveringTests' in second, false);
});

test('a failed edit has no coveringTests field', () => {
  const root = makeRepo();
  const h = handlersFor(root);
  const r = h.edit_file({ path: 'src/mod.js', find: 'text that is not in the file', replace: 'x' });
  assert.notStrictEqual(r.edited, true);
  assert.strictEqual('coveringTests' in r, false);
});

test('when the selection cannot run, the edit is still done and the field explains why', () => {
  const root = makePlainFolder();
  const h = handlersFor(root);
  const r = h.edit_file({ path: 'src/mod.js', find: 'value = 1', replace: 'value = 2' });
  assert.strictEqual(r.edited, true);
  assert.ok(typeof r.coveringTests === 'string', 'coveringTests should be set');
  assert.ok(r.coveringTests.startsWith('covering tests not listed: '), r.coveringTests);
});
