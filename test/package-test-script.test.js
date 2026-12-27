'use strict';
// Guards the `scripts.test` glob list in package.json. Reads package.json and
// file names only; never runs npm or `node --test` (that would recurse).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PKG = path.join(ROOT, 'package.json');

function loadTestScript() {
  assert.ok(fs.existsSync(PKG), 'package.json is missing');
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(PKG, 'utf8'));
  } catch (e) {
    assert.fail(`package.json is unparseable: ${e.message}`);
  }
  const script = pkg && pkg.scripts && pkg.scripts.test;
  assert.equal(typeof script, 'string', 'scripts.test is absent from package.json');
  return script;
}

// Glob tokens that select test files: any whitespace-separated token ending in .test.js.
function testTokens(script) {
  return script.split(/\s+/).filter((t) => t.endsWith('.test.js'));
}

// Convert a token to an anchored regex over repo-relative, forward-slash paths.
// `**/` matches zero or more directories; `*` matches a run of non-slash chars.
function tokenToRegex(token) {
  let re = '';
  for (let i = 0; i < token.length; ) {
    if (token.startsWith('**/', i)) {
      re += '(?:.*/)?';
      i += 3;
    } else if (token[i] === '*') {
      re += '[^/]*';
      i += 1;
    } else {
      re += token[i].replace(/[.+?^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  return new RegExp(`^${re}$`);
}

// Collect every *.test.js under the scopes npm test is meant to cover.
// Scopes: repo-root files, and the trees src/, scripts/, test/.
function collectTestFiles() {
  const found = [];
  for (const f of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (f.isFile() && f.name.endsWith('.test.js')) found.push(f.name);
  }
  const walk = (rel) => {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) return;
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const childRel = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(childRel);
      else if (e.isFile() && e.name.endsWith('.test.js')) found.push(childRel);
    }
  };
  for (const dir of ['src', 'scripts', 'test']) walk(dir);
  return found;
}

const script = () => loadTestScript();

test('every glob token in scripts.test matches at least one existing file', () => {
  const tokens = testTokens(script());
  assert.ok(tokens.length > 0, 'scripts.test selects no *.test.js files');
  const files = collectTestFiles();
  const dead = tokens.filter((t) => {
    const re = tokenToRegex(t);
    return !files.some((f) => re.test(f));
  });
  assert.deepEqual(dead, [], `glob tokens match no file: ${dead.join(', ')}`);
});

test('every *.test.js under the repo test scopes is selected by a glob token', () => {
  const regexes = testTokens(script()).map(tokenToRegex);
  const uncovered = collectTestFiles().filter((f) => !regexes.some((re) => re.test(f)));
  assert.deepEqual(
    uncovered,
    [],
    `test files not selected by scripts.test (npm test would skip them): ${uncovered.join(', ')}`,
  );
});

test('scripts.test explicitly selects the search and adapter test directories', () => {
  const tokens = testTokens(script());
  for (const required of ['test/search/*.test.js', 'test/search/adapters/*.test.js']) {
    assert.ok(tokens.includes(required), `scripts.test is missing token ${required}`);
  }
});

test('the token-to-regex conversion handles **, *, and literal dots', () => {
  assert.ok(tokenToRegex('src/**/*.test.js').test('src/a.test.js'));
  assert.ok(tokenToRegex('src/**/*.test.js').test('src/config/x.test.js'));
  assert.ok(!tokenToRegex('src/*.test.js').test('src/config/x.test.js'));
  assert.ok(!tokenToRegex('test/*.test.js').test('test/search/x.test.js'));
  assert.ok(!tokenToRegex('test/*.test.js').test('testXjs/a.test.js'));
});
