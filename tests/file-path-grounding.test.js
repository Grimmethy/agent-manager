'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkDraftGrounding, extractFilePaths, isPathFound } = require('../src/file-path-grounding.js');
const { classifyBlockedTask, hasFabricatedFilePath, UNGROUNDED_PATH_TEMPLATE, formatUngroundedPathMessage } = require('../src/blocked-task-classifiers.js');

test('extractFilePaths: returns unique paths from draft', () => {
  const draft = 'Edit src/foo.js and also update src/bar.py in the implementation of src/foo.js';
  const paths = extractFilePaths(draft);
  assert.deepEqual(paths, ['src/foo.js', 'src/bar.py']);
});

test('extractFilePaths: handles empty draft', () => {
  assert.deepEqual(extractFilePaths(''), []);
  assert.deepEqual(extractFilePaths('   '), []);
});

test('extractFilePaths: ignores line-number citations', () => {
  const paths = extractFilePaths('See src/foo.js:42 for details');
  assert.deepEqual(paths, []);
});

test('extractFilePaths: ignores function-call citations', () => {
  const paths = extractFilePaths('Call src/foo.js() to start');
  assert.deepEqual(paths, []);
});

test('isPathFound: returns true when path is in results', () => {
  assert.equal(isPathFound('src/foo.js', ['src/foo.js', 'src/bar.py']), true);
});

test('isPathFound: returns false when path is not in results', () => {
  assert.equal(isPathFound('src/baz.js', ['src/foo.js', 'src/bar.py']), false);
});

test('isPathFound: exact match is preserved', () => {
  assert.equal(isPathFound('src/foo.js', ['src/foo.js']), true);
});

test('isPathFound: bare basename cited, full repo-relative path found', () => {
  assert.equal(isPathFound('foo.js', ['src/foo.js']), true);
});

test('isPathFound: full repo-relative path cited, bare basename found', () => {
  assert.equal(isPathFound('src/foo.js', ['foo.js']), true);
});

test('isPathFound: same basename in a different directory does not match', () => {
  assert.equal(isPathFound('other/foo.js', ['src/bar/foo.js']), false);
  assert.equal(isPathFound('src/bar/foo.js', ['other/foo.js']), false);
});

test('isPathFound: suffix must sit on a / boundary', () => {
  assert.equal(isPathFound('foo.js', ['src/xfoo.js']), false);
});

test('checkDraftGrounding: basename-only citation is grounded by full harness path', () => {
  const unfound = checkDraftGrounding('Edit foo.js now', ['src/foo.js']);
  assert.deepEqual(unfound, []);
});

test('checkDraftGrounding: returns unfound paths', () => {
  const draft = 'Edit src/foo.js and src/bar.py';
  const searchResults = ['src/foo.js'];
  const unfound = checkDraftGrounding(draft, searchResults);
  assert.deepEqual(unfound, ['src/bar.py']);
});

test('checkDraftGrounding: deduplicates paths', () => {
  const draft = 'Edit src/foo.js and also src/foo.js again';
  const searchResults = [];
  const unfound = checkDraftGrounding(draft, searchResults);
  assert.deepEqual(unfound, ['src/foo.js']);
});

test('checkDraftGrounding: returns empty when all paths found', () => {
  const draft = 'Edit src/foo.js and src/bar.py';
  const searchResults = ['src/foo.js', 'src/bar.py'];
  const unfound = checkDraftGrounding(draft, searchResults);
  assert.deepEqual(unfound, []);
});

test('formatUngroundedPathMessage: formats message with path', () => {
  const msg = formatUngroundedPathMessage('src/foo.js');
  assert.equal(msg, 'Ungrounded draft: the draft cites `src/foo.js` as a real file, but that path is not among the files the harness search actually found');
});

test('classifyBlockedTask: recognizes ungrounded draft from checkDraftGrounding', () => {
  const task = {
    blockedReason: '',
    draft: 'Edit src/foo.js and src/bar.py',
    promptContext: { searchResults: ['src/foo.js'] },
  };
  const result = classifyBlockedTask(task);
  assert.equal(result.category, 'fabricated-file-path');
  assert.equal(result.retryable, false);
});

test('classifyBlockedTask: does not block when all paths found', () => {
  const task = {
    blockedReason: '',
    draft: 'Edit src/foo.js and src/bar.py',
    promptContext: { searchResults: ['src/foo.js', 'src/bar.py'] },
  };
  const result = classifyBlockedTask(task);
  assert.notEqual(result.category, 'fabricated-file-path');
});

test('hasFabricatedFilePath: returns true when checkDraftGrounding finds unfound paths', () => {
  const task = {
    blockedReason: '',
    draft: 'Edit src/foo.js and src/bar.py',
    promptContext: { searchResults: ['src/foo.js'] },
  };
  assert.equal(hasFabricatedFilePath(task), true);
});

test('hasFabricatedFilePath: returns false when all paths found', () => {
  const task = {
    blockedReason: '',
    draft: 'Edit src/foo.js',
    promptContext: { searchResults: ['src/foo.js'] },
  };
  assert.equal(hasFabricatedFilePath(task), false);
});

test('extractFilePaths: keeps a longer extension whole (.jsx, .json)', () => {
  assert.deepEqual(extractFilePaths('Open src/foo.jsx and config/app.json'), ['src/foo.jsx', 'config/app.json']);
});

test('extractFilePaths: keeps hyphenated path segments whole', () => {
  assert.deepEqual(extractFilePaths('Edit my-app/src/foo-bar.js now'), ['my-app/src/foo-bar.js']);
});

test('extractFilePaths: keeps backslash-separated paths whole', () => {
  assert.deepEqual(extractFilePaths('Edit src\\foo.js now'), ['src\\foo.js']);
});
