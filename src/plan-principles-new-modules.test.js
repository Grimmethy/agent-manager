'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { taskNamedNewModules } = require('./plan-principles.js');

// A fresh, empty repo folder: every named module reads as new (it does not exist on disk).
const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-principles-new-modules-'));
after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));

test('taskNamedNewModules: no repo root or no task gives an empty list', () => {
  assert.deepEqual(taskNamedNewModules({ files: ['src/new-widget.js'] }, undefined), []);
  assert.deepEqual(taskNamedNewModules({ files: ['src/new-widget.js'] }, null), []);
  assert.deepEqual(taskNamedNewModules(null, repoRoot), []);
});

test('taskNamedNewModules: only string entries of task.files count', () => {
  const task = { files: [42, null, 'src/new-widget.js'] };
  assert.deepEqual(taskNamedNewModules(task, repoRoot), ['src/new-widget.js']);
});

test('taskNamedNewModules: empty, absolute, bare-name, non-source and repeated entries are skipped', () => {
  const task = { files: ['', '/abs/src/new-widget.js', 'new-widget.js', 'src/notes.md', 'src/new-widget.js'] };
  assert.deepEqual(taskNamedNewModules(task, repoRoot), ['src/new-widget.js']);
});
