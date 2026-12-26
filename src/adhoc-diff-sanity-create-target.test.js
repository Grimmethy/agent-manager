'use strict';
// Rule 7 of extractDeclaredTargets: create/write/generate/author <path> must yield a declared create target.
// Regression: createTargets() built its RegExp from template literals, so \s and \b lost their backslashes
// and "Create `src/newthing.js`" was never recognised as a create target.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { extractDeclaredTargets } = require('./adhoc-diff-sanity.js');

function declared(sentence) {
  const task = { title: 'helper task', promptContext: { rawText: sentence } };
  return extractDeclaredTargets(task, '', { includeCreated: true });
}

test('"Create `path` ..." declares the new file as a target', () => {
  assert.ok(declared('Create `src/newthing.js` with a helper.').includes('src/newthing.js'));
});

test('"write" declares the new file as a target', () => {
  assert.ok(declared('Write `src/writer.js` with the parser.').includes('src/writer.js'));
});

test('"generate" declares the new file as a target', () => {
  assert.ok(declared('Generate `src/gen.js` from the schema.').includes('src/gen.js'));
});

test('"author" declares the new file as a target', () => {
  assert.ok(declared('Author `docs/notes.md` as a short guide.').includes('docs/notes.md'));
});

test('includeCreated:false does not add create targets', () => {
  const task = { title: 'helper task', promptContext: { rawText: 'Create `src/newthing.js` with a helper.' } };
  assert.ok(!extractDeclaredTargets(task, '', { includeCreated: false }).includes('src/newthing.js'));
});
