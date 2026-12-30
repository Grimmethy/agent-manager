'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { verifySymbolClaims, extractSymbolFromClaim } = require('../src/lib/symbol-claim-verifier.js');

function fixtureRepo(fileBody) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'symclaim-'));
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('init', '-q', '-b', 'master');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'client.py'), fileBody);
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  return dir;
}

test('A: claim that a defined method is missing is dropped', () => {
  const dir = fixtureRepo('class C:\n    def foo(self, x):\n        return x\n');
  const r = verifySymbolClaims(['references a non-existent `foo` method on the client'], dir, 'master');
  assert.deepStrictEqual(r.verifiedReasons, []);
  assert.strictEqual(r.droppedClaims.length, 1);
  assert.strictEqual(r.droppedClaims[0].symbol, 'foo');
});

test('B: claim that a truly missing symbol is still a block', () => {
  const dir = fixtureRepo('class C:\n    def bar(self):\n        return 1\n');
  const reason = 'references a non-existent `foo` method on the client';
  const r = verifySymbolClaims([reason], dir, 'master');
  assert.deepStrictEqual(r.verifiedReasons, [reason]);
  assert.strictEqual(r.droppedClaims.length, 0);
});

test('B2: a bare mention of the name does not count as a definition', () => {
  const dir = fixtureRepo('# we never call foo here\nx = 1\n');
  const reason = 'references a non-existent `foo` method';
  const r = verifySymbolClaims([reason], dir, 'master');
  assert.deepStrictEqual(r.verifiedReasons, [reason]);
});

test('D: a sentence about a file or path is never a symbol claim', () => {
  const dir = fixtureRepo('x = 1\n');
  for (const reason of ['file does not exist in the repo', 'the files and tests do not exist', 'src/x.js does not exist in index']) {
    assert.strictEqual(extractSymbolFromClaim(reason), null, reason);
    const r = verifySymbolClaims([reason], dir, 'master');
    assert.deepStrictEqual(r.verifiedReasons, [reason]);
    assert.strictEqual(r.droppedClaims.length, 0);
  }
});

test('E: names written as code are extracted', () => {
  assert.strictEqual(extractSymbolFromClaim('the function `add` does not exist'), 'add');
  assert.strictEqual(extractSymbolFromClaim('parseThing() does not exist'), 'parseThing');
  assert.strictEqual(extractSymbolFromClaim('function add does not exist'), 'add');
});

test('D: a refusal naming a data field with "is missing" is kept, not dropped', () => {
  const dir = fixtureRepo('function changedFiles(files) {\n  return files;\n}\n');
  const reason = 'The task requires a test that asserts `_check_sibling_conflict` is called when `changedFiles` is missing; the draft does not add this test, so criterion 3 is unmet.';
  const r = verifySymbolClaims([reason], dir, 'master');
  assert.deepStrictEqual(r.verifiedReasons, [reason]);
  assert.strictEqual(r.droppedClaims.length, 0);
});

test('F: "file does not exist in the repo" yields no symbol and the reason is kept', () => {
  const dir = fixtureRepo('x = 1\n');
  const reason = 'file does not exist in the repo';
  assert.strictEqual(extractSymbolFromClaim(reason), null);
  const r = verifySymbolClaims([reason], dir, 'master');
  assert.deepStrictEqual(r.verifiedReasons, [reason]);
  assert.strictEqual(r.droppedClaims.length, 0);
});

test('G: "the files and tests do not exist" yields no symbol and the reason is kept', () => {
  const dir = fixtureRepo('x = 1\n');
  const reason = 'the files and tests do not exist';
  assert.strictEqual(extractSymbolFromClaim(reason), null);
  const r = verifySymbolClaims([reason], dir, 'master');
  assert.deepStrictEqual(r.verifiedReasons, [reason]);
  assert.strictEqual(r.droppedClaims.length, 0);
});

test('C: prompt carries the standing no-timer rule sentence', () => {
  const { REVIEW_LINES } = require('../src/lib/poll-avoidance-lines.js');
  const text = Array.isArray(REVIEW_LINES) ? REVIEW_LINES.join(' ') : String(REVIEW_LINES);
  assert.match(text, /"Prefer a trigger over a poll or timer" is a STANDING system rule/);
});
