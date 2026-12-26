'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { codeLinesFor, CODE_CHARS } = require('./stall-code-lines.js');

// Each test builds its own throwaway git repo in the OS temp folder and removes it afterwards.
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function git(cwd, args) {
  return execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// A repo whose base branch is 'main', with the given files committed on it.
function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-code-lines-'));
  dirs.push(dir);
  git(dir, ['init', '-q']);
  git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  return dir;
}

const rows = Array.from({ length: 60 }, (_, i) => `const row${i + 1} = ${i + 1};`).join('\n') + '\n';
const fnSrc = ['function alpha(x) {', '  if (x) {', '    return 1;', '  }', '  return 2;', '}', '', 'function beta() {', "  return 'beta';", '}', ''].join('\n');
const pad = `  const pad = '${'x'.repeat(60)}';`;
const bigSrc = ['function small1() {', "  return 'small';", '}', '', 'function big1() {', ...Array.from({ length: 120 }, () => pad), '}', ''].join('\n');

test('a stop text naming line 40 returns the lines around 40 from the base branch', () => {
  const repo = makeRepo({ 'src/lines.js': rows });
  const r = codeLinesFor({ stopText: 'blocked at src/lines.js:40', namedFiles: [] }, repo, { baseBranch: 'main' });
  assert.deepEqual(r.errors, []);
  assert.ok(r.text.includes('20: const row20 = 20;'), r.text);
  assert.ok(r.text.includes('40: const row40 = 40;'), r.text);
  assert.ok(r.text.includes('60: const row60 = 60;'), r.text);
  assert.ok(!r.text.includes('19: const row19 = 19;'), r.text);
});

test('a named function returns its body from the base branch', () => {
  const repo = makeRepo({ 'src/fn.js': fnSrc });
  const r = codeLinesFor({ stopText: 'alpha() fails in src/fn.js', namedFiles: ['src/fn.js'] }, repo, { baseBranch: 'main' });
  assert.ok(r.text.includes('function alpha(x) {'), r.text);
  assert.ok(r.text.includes('return 2;'), r.text);
  assert.ok(!r.text.includes("return 'beta'"), r.text);
});

test('when the working copy differs from the base, the base lines are returned', () => {
  const repo = makeRepo({ 'src/lines.js': rows });
  fs.writeFileSync(path.join(repo, 'src/lines.js'), rows.replace('const row40 = 40;', 'const row40 = "WORKING";'));
  const r = codeLinesFor({ stopText: 'src/lines.js:40', namedFiles: [] }, repo, { baseBranch: 'main' });
  assert.ok(r.text.includes('40: const row40 = 40;'), r.text);
  assert.ok(!r.text.includes('WORKING'), r.text);
});

test('text over the length limit lists the references that did not fit by name', () => {
  const repo = makeRepo({ 'src/big.js': bigSrc });
  const r = codeLinesFor({ stopText: 'function big1 and function small1 in src/big.js', namedFiles: ['src/big.js'] }, repo, { baseBranch: 'main' });
  assert.ok(r.included.includes('function small1 in src/big.js'), JSON.stringify(r.included));
  assert.deepEqual(r.notFit, ['function big1 in src/big.js']);
  assert.ok(r.text.length <= CODE_CHARS, String(r.text.length));
});

test('a named file absent from the base branch is listed as not found, not thrown', () => {
  const repo = makeRepo({ 'src/lines.js': rows });
  const r = codeLinesFor({ stopText: 'src/gone.js:3 fails', namedFiles: ['src/gone.js'] }, repo, { baseBranch: 'main' });
  assert.deepEqual(r.notFound, ['src/gone.js']);
  assert.equal(r.text, '');
  assert.deepEqual(r.errors, []);
});

test('a git failure is an explicit error entry, never an empty result', () => {
  const repo = makeRepo({ 'src/lines.js': rows });
  const r = codeLinesFor({ stopText: 'src/lines.js:40', namedFiles: [] }, repo, { baseBranch: 'no-such-branch' });
  assert.ok(r.errors.length > 0, JSON.stringify(r));
  assert.equal(r.text, '');
});
