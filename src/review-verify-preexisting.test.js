'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// End to end, with a real temporary git repository: a covering test that is ALREADY red on the base must not be counted against a diff that does not cause it.
// (2026-11-21 to 2026-11-28 it was: capFailureMessages turned each failing test name into an object, the comparison with the base's names never matched, and
// every diff whose covering tests held one red test was blocked with '[object Object]'.)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { verifyDiff } = require('./review-verify.js');

// The gate runs `node --test` itself. Under a parent `node --test` the child would inherit NODE_TEST_CONTEXT and report in the parent's wire format instead of TAP,
// so no failing name could be read; the gate's own callers (review-task.js) never run under a test runner.
delete process.env.NODE_TEST_CONTEXT;

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function repoWithRedTest(withRed = true) {
  // Not under /dev/shm: the gate's sandbox does not show that directory to the tests it runs, and the base run then names no test at all.
  const tmpBase = os.tmpdir().startsWith('/dev/shm') ? '/tmp' : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(tmpBase, 'rv-preexisting-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.invalid');
  git(dir, 'config', 'user.name', 't');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), "'use strict';\nconst one = () => 1;\nmodule.exports = { one };\n");
  fs.writeFileSync(path.join(dir, 'src', 'a.test.js'), [
    "'use strict';", "const test = require('node:test');", "const assert = require('node:assert/strict');", "const a = require('./a.js');",
    ...(withRed ? ["test('already red on the base', () => { assert.equal(1, 2); });"] : []), "test('one is one', () => { assert.equal(a.one(), 1); });", ''].join('\n'));
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'base');
  // The gate fetches origin/<main> before it builds its worktree, so the repository needs a real remote: a bare one beside it.
  const remote = `${dir}.origin.git`;
  git(tmpBase, 'init', '-q', '--bare', '-b', 'main', remote);
  git(dir, 'remote', 'add', 'origin', remote);
  git(dir, 'push', '-q', 'origin', 'main');
  return dir;
}

function diffOf(dir, newText) {
  const file = path.join(dir, 'src', 'a.js');
  const old = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, newText);
  const d = git(dir, 'diff');
  fs.writeFileSync(file, old);
  return d;
}

const BREAKING = "'use strict';\nconst one = () => 2;\nmodule.exports = { one };\n";
const cleanup = (dir) => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(`${dir}.origin.git`, { recursive: true, force: true }); };

// Can the gate run at all here? A repository whose tests are all green plus a diff that breaks one must come back 'failed'. Where it cannot (a host whose temp
// directory the gate's sandbox does not show, a sandbox inside a sandbox), these tests say so and skip instead of reporting a failure the code did not cause.
function gateRunsHere() {
  const dir = repoWithRedTest(false);
  try { return verifyDiff({ taskId: `rv-pre-probe-${process.pid}`, rawDiff: diffOf(dir, BREAKING), repoRoot: dir, mainBranch: 'main' }).status === 'failed'; } catch { return false; } finally { cleanup(dir); }
}
const skip = gateRunsHere() ? false : 'the gate cannot run its sandbox in this environment';

test('a covering test that already fails on the base is listed as pre-existing and does not block a harmless diff', { skip }, () => {
  const dir = repoWithRedTest();
  try {
    const rawDiff = diffOf(dir, "'use strict';\nconst one = () => 1;\nconst two = () => 2;\nmodule.exports = { one, two };\n");
    const r = verifyDiff({ taskId: `rv-pre-ok-${process.pid}`, rawDiff, repoRoot: dir, mainBranch: 'main' });
    assert.notEqual(r.status, 'failed', JSON.stringify(r.reasons));
    assert.deepEqual(r.tests.failures, []);
    assert.deepEqual(r.tests.preexisting, ['already red on the base']);
    assert.ok(!r.reasons.some((x) => /covering js tests failed$/.test(x)), JSON.stringify(r.reasons));
  } finally { cleanup(dir); }
});

test('a test the diff really breaks still fails the gate, named as a plain string, next to the pre-existing one', { skip }, () => {
  const dir = repoWithRedTest();
  try {
    const rawDiff = diffOf(dir, BREAKING);
    const r = verifyDiff({ taskId: `rv-pre-bad-${process.pid}`, rawDiff, repoRoot: dir, mainBranch: 'main' });
    assert.equal(r.status, 'failed', JSON.stringify(r.reasons));
    assert.deepEqual(r.tests.failures, ['one is one']);
    assert.deepEqual(r.tests.preexisting, ['already red on the base']);
  } finally { cleanup(dir); }
});
