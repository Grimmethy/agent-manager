// Covering-test note on write_file / edit_file (buildWriteToolHandlers). Fixture repos live in a fresh temp folder; no network, no model.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { buildWriteToolHandlers } = require('./local-tool-client.js');
const { selectCoveringTests, pythonTestArgs } = require('./review-verify.js');

function git(root, args) {
  return execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
}

function seedFiles(root) {
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'mod.js'), 'exports.value = 1;\n');
  fs.writeFileSync(path.join(root, 'src', 'widget-spec.test.js'),
    "const { value } = require('./mod.js');\nconsole.log(value);\n");
}

function makeRepoWith(seed) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'covering-tests-')));
  seed(root);
  git(root, ['init', '-q']);
  git(root, ['add', '-A']);
  git(root, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base']);
  return root;
}

function makeRepo() {
  return makeRepoWith(seedFiles);
}

function makePlainFolder() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'covering-tests-plain-')));
  seedFiles(root);
  return root;
}

function handlersFor(root) {
  return buildWriteToolHandlers([root], path.join(root, 'pipeline'), [], {});
}

// The names listed in a coveringTests field, in the order they appear.
function namesOf(r) {
  const prefix = 'Review will run these tests for your changes: ';
  assert.ok(typeof r.coveringTests === 'string', 'coveringTests should be set');
  assert.ok(r.coveringTests.startsWith(prefix), r.coveringTests);
  return r.coveringTests.split('\n')[0].slice(prefix.length).split(', ');
}

// The selector's own answer for the current working tree, computed the same way the handler does.
function expectedNames(root, files) {
  const diff = git(root, ['diff']).toString('utf8');
  const sel = selectCoveringTests(root, files, diff);
  return [...sel.js, ...sel.py].sort();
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

test('the names in coveringTests equal selectCoveringTests for the same repo, files and diff', () => {
  const root = makeRepo();
  const h = handlersFor(root);
  const r = h.edit_file({ path: 'src/mod.js', find: 'value = 1', replace: 'value = 2' });
  assert.strictEqual(r.edited, true);
  assert.deepStrictEqual([...namesOf(r)].sort(), expectedNames(root, ['src/mod.js']));
});

test('a second file with its own covering test shows a new list that covers both files', () => {
  const root = makeRepoWith((r) => {
    seedFiles(r);
    fs.writeFileSync(path.join(r, 'src', 'other.js'), 'exports.other = 1;\n');
    fs.writeFileSync(path.join(r, 'src', 'other-spec.test.js'),
      "const { other } = require('./other.js');\nconsole.log(other);\n");
  });
  const h = handlersFor(root);
  const first = h.edit_file({ path: 'src/mod.js', find: 'value = 1', replace: 'value = 2' });
  assert.ok(first.coveringTests, 'first edit should show the note');
  const second = h.edit_file({ path: 'src/other.js', find: 'other = 1', replace: 'other = 2' });
  assert.strictEqual(second.edited, true);
  const names = namesOf(second);
  assert.ok(names.includes('src/widget-spec.test.js'), names.join(', '));
  assert.ok(names.includes('src/other-spec.test.js'), names.join(', '));
  assert.deepStrictEqual([...names].sort(), expectedNames(root, ['src/mod.js', 'src/other.js']));
});

test('a covering test file the pass itself wrote is named', () => {
  const root = makeRepo();
  const h = handlersFor(root);
  const edit = h.edit_file({ path: 'src/mod.js', find: 'value = 1', replace: 'value = 2' });
  assert.ok(edit.coveringTests, 'the edit should show the note');
  const w = h.write_file({ path: 'src/mod-extra.test.js', content: "const { value } = require('./mod.js');\nconsole.log(value);\n" });
  assert.strictEqual(w.written, true);
  assert.ok(namesOf(w).includes('src/mod-extra.test.js'), w.coveringTests);
});

test('a Python source file names its Python test file', () => {
  const root = makeRepoWith((r) => {
    fs.mkdirSync(path.join(r, 'python'), { recursive: true });
    fs.writeFileSync(path.join(r, 'python', 'mod.py'), 'def value():\n    return 1\n');
    fs.writeFileSync(path.join(r, 'python', 'test_mod.py'),
      'import unittest\nfrom mod import value\n\nclass T(unittest.TestCase):\n    def test_value(self):\n        self.assertEqual(value(), 1)\n');
  });
  const h = handlersFor(root);
  const r = h.edit_file({ path: 'python/mod.py', find: 'return 1', replace: 'return 2' });
  assert.strictEqual(r.edited, true);
  const names = namesOf(r);
  assert.ok(names.includes('python/test_mod.py'), names.join(', '));
  assert.deepStrictEqual([...names].sort(), expectedNames(root, ['python/mod.py']));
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

test('run listed tests: the note orders the run and gives one command per listed file', () => {
  const root = makeRepoWith((r) => {
    seedFiles(r);
    fs.writeFileSync(path.join(r, 'src', 'other.test.js'), "require('./mod.js');\n");
  });
  const r = handlersFor(root).edit_file({ path: 'src/mod.js', find: 'value = 1', replace: 'value = 2' });
  const [, order, ...commands] = r.coveringTests.split('\n');
  assert.match(order, /After your last edit, run each listed test/);
  assert.match(order, /fix it, or say why it already fails without your change/);
  assert.deepStrictEqual([...commands].sort(), namesOf(r).map((f) => `node --test ${f}`).sort());
});

test('run listed tests: with many covering files the note lists all the review will run, one command each', () => {
  const count = 25;
  const root = makeRepoWith((r) => {
    seedFiles(r);
    for (let i = 1; i < count; i += 1) fs.writeFileSync(path.join(r, 'src', `cover${i}.test.js`), "require('./mod.js');\n");
  });
  const r = handlersFor(root).edit_file({ path: 'src/mod.js', find: 'value = 1', replace: 'value = 2' });
  const commands = r.coveringTests.split('\n').filter((l) => l.startsWith('node --test '));
  const reviewed = expectedNames(root, ['src/mod.js']);
  assert.ok(reviewed.length > 2, `the fixture must select more than two files, got ${reviewed.length}`);
  assert.deepStrictEqual(namesOf(r).sort(), reviewed);
  assert.deepStrictEqual(commands.sort(), reviewed.map((f) => `node --test ${f}`).sort());
});

test('run listed tests: a Python test gets the reviewer command from pythonTestArgs', () => {
  const root = makeRepoWith((r) => {
    fs.mkdirSync(path.join(r, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(r, 'pkg', 'thing.py'), 'VALUE = 1\n');
    fs.writeFileSync(path.join(r, 'pkg', 'test_thing.py'), 'import unittest\nimport thing\n\n\nclass T(unittest.TestCase):\n    pass\n');
  });
  const r = handlersFor(root).edit_file({ path: 'pkg/thing.py', find: 'VALUE = 1', replace: 'VALUE = 2' });
  const expected = `python3 ${pythonTestArgs(['pkg/test_thing.py']).join(' ')}`;
  assert.ok(r.coveringTests.split('\n').includes(expected), r.coveringTests);
});

test('an edit to a file no test requires adds no covering-test note', () => {
  const root = makeRepoWith((r) => {
    seedFiles(r);
    fs.writeFileSync(path.join(r, 'src', 'lonely.js'), 'exports.lonely = 1;\n');
  });
  const h = handlersFor(root);
  const r = h.edit_file({ path: 'src/lonely.js', find: 'lonely = 1', replace: 'lonely = 2' });
  assert.strictEqual(r.edited, true);
  assert.deepStrictEqual(expectedNames(root, ['src/lonely.js']), []);
  assert.strictEqual('coveringTests' in r, false, r.coveringTests);
});

test('a second identical write in the same session shows no covering-test note', () => {
  const root = makeRepo();
  const h = handlersFor(root);
  const content = 'exports.value = 2;\n';
  const first = h.write_file({ path: 'src/mod.js', content });
  assert.strictEqual(first.written, true);
  assert.ok(first.coveringTests, 'the first write should show the note');
  const second = h.write_file({ path: 'src/mod.js', content });
  assert.strictEqual(second.written, true);
  assert.strictEqual('coveringTests' in second, false, second.coveringTests);
});

test('a diff touching a JS and a Python module gives one command per covering file, each with its own runner', () => {
  const pyTest = 'import unittest\nfrom mod import value\n\nclass T(unittest.TestCase):\n    def test_value(self):\n        self.assertEqual(value(), 1)\n';
  const root = makeRepoWith((r) => {
    seedFiles(r);
    fs.mkdirSync(path.join(r, 'python'), { recursive: true });
    fs.writeFileSync(path.join(r, 'python', 'mod.py'), 'def value():\n    return 1\n');
    fs.writeFileSync(path.join(r, 'python', 'test_mod.py'), pyTest);
  });
  const h = handlersFor(root);
  h.edit_file({ path: 'src/mod.js', find: 'value = 1', replace: 'value = 2' });
  const r = h.edit_file({ path: 'python/mod.py', find: 'return 1', replace: 'return 2' });
  assert.strictEqual(r.edited, true);
  assert.deepStrictEqual([...namesOf(r)].sort(), ['python/test_mod.py', 'src/widget-spec.test.js']);
  const commands = r.coveringTests.split('\n').filter((l) => l.startsWith('node --test ') || l.includes(' -m unittest '));
  assert.deepStrictEqual(commands.sort(), [
    'node --test src/widget-spec.test.js',
    `python3 ${pythonTestArgs(['python/test_mod.py'], () => pyTest).join(' ')}`,
  ].sort());
});
