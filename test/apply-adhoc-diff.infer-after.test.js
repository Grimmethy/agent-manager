'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { inferMissingAfterLinks } = require('../src/apply-adhoc-diff.js');

test('a passing prose mention of a created file does not link', () => {
  const subs = [
    { title: 'Create the guard', rawText: 'Create src/draft-file-guard.js with the guard logic.' },
    { title: 'Add a comment', rawText: 'Add a comment; see draft-file-guard.js for the pattern.' },
  ];
  const out = inferMissingAfterLinks(subs);
  assert.equal(out[1].after, undefined);
});

test('a require() of the created file links to its creator', () => {
  const subs = [
    { title: 'Create the guard', rawText: 'Create src/draft-file-guard.js with the guard logic.' },
    { title: 'Wire the guard', rawText: "Wire it in with require('./draft-file-guard.js') in the caller." },
  ];
  const out = inferMissingAfterLinks(subs);
  assert.equal(out[1].after, 0);
});

test('a path assignment of the created file links to its creator', () => {
  const subs = [
    { title: 'Create the guard', rawText: 'Create src/draft-file-guard.js with the guard logic.' },
    { title: 'Point at the guard', rawText: "Set file: 'src/draft-file-guard.js' in the config." },
  ];
  const out = inferMissingAfterLinks(subs);
  assert.equal(out[1].after, 0);
});

test('a sub-task with an existing integer after is returned unchanged', () => {
  const sub = { title: 'Wire the guard', rawText: "require('./draft-file-guard.js')", after: 5 };
  const subs = [
    { title: 'Create the guard', rawText: 'Create src/draft-file-guard.js with the guard logic.' },
    sub,
  ];
  const out = inferMissingAfterLinks(subs);
  assert.equal(out[1], sub);
  assert.equal(out[1].after, 5);
});
