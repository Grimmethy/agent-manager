'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { matchCodebaseMap } = require('../src/codebase-map-grounding.js');

function makeRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'map-thresh-'));
  for (const rel of Object.keys(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, files[rel]);
  }
  return root;
}

// FF-3/3c: a row whose only overlap is one basename token (score=1, no label hit) no longer matches.
test('FF-3/3c: one shared word, no label hit -> row excluded', () => {
  const repoRoot = makeRepo({
    'docs/agents/codebase-map.md': '| Unrelated thing | `src/anchor.js` |\n',
    'src/anchor.js': 'function anchor() {}',
  });
  try {
    const out = matchCodebaseMap({ repoRoot, taskText: 'Fix the anchor function' });
    assert.deepStrictEqual(out, [], `got ${JSON.stringify(out)}`);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});

// FF-3/3c: a row whose basename shares two task tokens (score=2) matches.
test('FF-3/3c: two shared words -> row matches', () => {
  const repoRoot = makeRepo({
    'docs/agents/codebase-map.md': '| Unrelated label | `src/fix_anchor.js` |\n',
    'src/fix_anchor.js': 'function fixAnchor() {}',
  });
  try {
    const out = matchCodebaseMap({ repoRoot, taskText: 'Fix the anchor function' });
    assert.deepStrictEqual(out, ['src/fix_anchor.js']);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});

// FF-3/3c: a row whose label hits on a task token (score=1, but labelHits>0) still matches.
test('FF-3/3c: label hit on one word -> row matches despite score=1', () => {
  const repoRoot = makeRepo({
    'docs/agents/codebase-map.md': '| anchor | `src/random_thing.js` |\n',
    'src/random_thing.js': 'const x = 1;',
  });
  try {
    const out = matchCodebaseMap({ repoRoot, taskText: 'Fix the anchor function' });
    assert.deepStrictEqual(out, ['src/random_thing.js']);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});

function runWith(files, args) {
  const repoRoot = makeRepo(files);
  try {
    return matchCodebaseMap(Object.assign({ repoRoot }, args));
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
}

test('ordering: higher score first, equal scores keep map row order', () => {
  const out = runWith({
    'docs/agents/codebase-map.md': '| Anchor | `src/zz_anchor.js` |\n| Anchor | `src/yy_anchor.js` |\n| Anchor | `src/fix_anchor.js` |\n',
    'src/zz_anchor.js': 'x',
    'src/yy_anchor.js': 'x',
    'src/fix_anchor.js': 'x',
  }, { taskText: 'Fix the anchor function' });
  assert.deepStrictEqual(out, ['src/fix_anchor.js', 'src/zz_anchor.js', 'src/yy_anchor.js']);
});

test('cap: maxFiles limits the output length', () => {
  const out = runWith({
    'docs/agents/codebase-map.md': '| Anchor | `src/a_anchor.js` |\n| Anchor | `src/b_anchor.js` |\n| Anchor | `src/c_anchor.js` |\n',
    'src/a_anchor.js': 'x',
    'src/b_anchor.js': 'x',
    'src/c_anchor.js': 'x',
  }, { taskText: 'Fix the anchor function', maxFiles: 2 });
  assert.deepStrictEqual(out, ['src/a_anchor.js', 'src/b_anchor.js']);
});

test('dedupe: a path cited by two rows appears once', () => {
  const out = runWith({
    'docs/agents/codebase-map.md': '| Anchor | `src/fix_anchor.js` |\n| Anchor two | `src/fix_anchor.js` |\n',
    'src/fix_anchor.js': 'x',
  }, { taskText: 'Fix the anchor function' });
  assert.deepStrictEqual(out, ['src/fix_anchor.js']);
});

test('withCitations: range and symbol suffixes are returned, plain output is path strings', () => {
  const files = {
    'docs/agents/codebase-map.md': '| Anchor | `src/fix_anchor.js:10-20` |\n',
    'src/fix_anchor.js': 'x',
  };
  const cited = runWith(files, { taskText: 'Fix the anchor function', withCitations: true });
  assert.deepStrictEqual(cited, [{ path: 'src/fix_anchor.js', range: { start: 10, end: 20 }, symbol: null }]);
  const plain = runWith(files, { taskText: 'Fix the anchor function' });
  assert.deepStrictEqual(plain, ['src/fix_anchor.js']);
  const sym = runWith({
    'docs/agents/codebase-map.md': '| Anchor | `src/fix_anchor.js#anchorFn` |\n',
    'src/fix_anchor.js': 'x',
  }, { taskText: 'Fix the anchor function', withCitations: true });
  assert.deepStrictEqual(sym, [{ path: 'src/fix_anchor.js', range: null, symbol: 'anchorFn' }]);
});

test('empty results: missing map file, no task tokens, and missing repoRoot each return []', () => {
  assert.deepStrictEqual(runWith({ 'src/fix_anchor.js': 'x' }, { taskText: 'Fix the anchor function' }), []);
  assert.deepStrictEqual(runWith({
    'docs/agents/codebase-map.md': '| Anchor | `src/fix_anchor.js` |\n',
    'src/fix_anchor.js': 'x',
  }, { taskText: 'the and for' }), []);
  assert.deepStrictEqual(matchCodebaseMap({ taskText: 'Fix the anchor function' }), []);
});
