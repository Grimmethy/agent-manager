'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { preValidateCitedPaths } = require('./fact-checker.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'web-addresses-'));

test('a path-like tail of a web address is not a fabricated file path', () => {
  const draft = 'See https://github.com/o/r/blob/main/zz/nothing.js and //github.com/o/r/other-zz.js for it.';
  assert.deepStrictEqual(preValidateCitedPaths(draft, root).failures, []);
});

test('a missing path written after or beside a web address is still flagged', () => {
  const draft = 'From https://example.com/a,src/not-there.js and also src/gone.js.';
  assert.deepStrictEqual(preValidateCitedPaths(draft, root).failures.sort(), ['fabricated path: src/gone.js', 'fabricated path: src/not-there.js']);
});
