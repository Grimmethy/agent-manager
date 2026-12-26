'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { findImporters, stripComments } = require('./review-callers.js');

const JS_MODULE = 'src/util/parse.js';
const PY_MODULE = 'src/util/parse.py';

// In-memory repo: { path: source }. No git, no disk.
function repo(files) {
  return {
    listCandidates: () => Object.keys(files),
    readFile: (file) => files[file],
  };
}

test('an import-only file matches', () => {
  const r = findImporters(JS_MODULE, '/unused', repo({
    'src/app.js': "import { parse } from './util/parse.js';\nparse('x');\n",
  }));
  assert.deepStrictEqual(r, ['src/app.js']);
});

test('a file that mentions the module only in comments does not match', () => {
  const r = findImporters(JS_MODULE, '/unused', repo({
    'src/notes.js': "// import { parse } from './util/parse.js';\n/* const p = require('./util/parse.js'); */\nconst x = 1;\n",
  }));
  assert.deepStrictEqual(r, []);
});

test('a require file matches', () => {
  const r = findImporters(JS_MODULE, '/unused', repo({
    'src/old.js': "const { parse } = require('./util/parse.js');\n",
  }));
  assert.deepStrictEqual(r, ['src/old.js']);
});

test('a Python from-import matches', () => {
  const r = findImporters(PY_MODULE, '/unused', repo({
    'src/main.py': 'from util.parse import parse\n',
  }));
  assert.deepStrictEqual(r, ['src/main.py']);
});

test('a Python comment mention does not match', () => {
  const r = findImporters(PY_MODULE, '/unused', repo({
    'src/main.py': '# from util.parse import parse\nx = 1\n',
  }));
  assert.deepStrictEqual(r, []);
});

test('a // inside a string literal does not hide a real import', () => {
  const r = findImporters(JS_MODULE, '/unused', repo({
    'src/s.js': "const u = 'https://example.com'; const { parse } = require('./util/parse.js');\n",
  }));
  assert.deepStrictEqual(r, ['src/s.js']);
});

test('the module does not count as its own importer', () => {
  const r = findImporters(JS_MODULE, '/unused', repo({
    'src/util/parse.js': "import x from './parse.js';\n",
  }));
  assert.deepStrictEqual(r, []);
});

test('stripComments blanks comments and keeps string contents', () => {
  const out = stripComments("const u = 'a//b'; // gone\n", false);
  assert.ok(out.includes("'a//b'"));
  assert.ok(!out.includes('gone'));
});
