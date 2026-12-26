'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rederiveChange } = require('./stacked-rederive');

test('clean: identical base and task content resolves to the task content', () => {
  const content = 'line one\nline two\n';
  const result = rederiveChange({
    basePath: 'docs/notes.txt',
    baseContent: content,
    taskContent: content,
  });
  assert.deepEqual(result, { resolvedContent: content, unresolved: false });
});

test('same-file-changed-differently: differing content is reported unresolved', () => {
  const result = rederiveChange({
    basePath: 'src/config.txt',
    baseContent: 'mode=fast\n',
    taskContent: 'mode=safe\n',
  });
  assert.equal(result.unresolved, true);
  assert.equal(result.resolvedContent, '');
});

test('unresolvable: a differing pair never resolves to the base content', () => {
  const base = 'base version\n';
  const task = 'task version\n';
  const result = rederiveChange({
    basePath: 'src/tracked.txt',
    baseContent: base,
    taskContent: task,
  });
  assert.equal(result.unresolved, true);
  assert.notEqual(result.resolvedContent, base);
  assert.notEqual(result.resolvedContent, task);
});

test('non-string inputs throw a TypeError', () => {
  assert.throws(
    () => rederiveChange({ basePath: 'a.txt', baseContent: undefined, taskContent: 'x' }),
    TypeError,
  );
});
