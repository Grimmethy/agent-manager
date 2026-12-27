'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { extractAnchors, relocateTarget } = require('./decompose-anchor.js');

test('extractAnchors returns backticked and double-quoted spans, unique, in order', () => {
  const text = 'Use `fooBar` and "baz", again `fooBar`, empty "" here, don\'t add quotes.';
  assert.deepEqual(extractAnchors(text), ['fooBar', 'baz']);
});

test('extractAnchors ignores apostrophe-only prose', () => {
  assert.deepEqual(extractAnchors("It doesn't match anything here."), []);
});

test('extractAnchors throws on non-string input', () => {
  assert.throws(() => extractAnchors(null), TypeError);
});

test('relocateTarget returns 1-indexed line and matched anchor', () => {
  assert.deepEqual(relocateTarget('a\nfoo bar\nc', ['bar']), { line: 2, anchor: 'bar' });
});

test('relocateTarget returns null for no match, empty list, or only empty anchors', () => {
  assert.equal(relocateTarget('a', []), null);
  assert.equal(relocateTarget('a', ['zzz']), null);
  assert.equal(relocateTarget('a\nb', ['', '']), null);
});

test('relocateTarget handles CRLF and reports the correct line', () => {
  assert.deepEqual(relocateTarget('one\r\ntwo\r\nthree', ['three']), { line: 3, anchor: 'three' });
});

test('relocateTarget throws on bad argument types', () => {
  assert.throws(() => relocateTarget(null, ['x']), TypeError);
  assert.throws(() => relocateTarget('a', 'x'), TypeError);
});

test('module has no I/O, timer or model-call requires', () => {
  const src = fs.readFileSync(path.join(__dirname, 'decompose-anchor.js'), 'utf8');
  for (const banned of ['fs', 'child_process', 'http', 'setTimeout', 'setInterval']) {
    assert.equal(src.includes(`require('${banned}')`) || src.includes(`require("${banned}")`), false, banned);
  }
});
