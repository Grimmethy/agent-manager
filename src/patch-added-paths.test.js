'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { addedPaths } = require('./patch-added-paths.js');

const NEW = 'diff --git a/python/dashboard/tests/test_row_project.py b/python/dashboard/tests/test_row_project.py\nnew file mode 100644\n--- /dev/null\n+++ b/python/dashboard/tests/test_row_project.py\n@@ -0,0 +1,2 @@\n+a\n+b\n';
const MOD = 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-x\n+y\n';

test('a new file diff reports its path as added', () => {
  assert.ok(addedPaths(NEW).has('python/dashboard/tests/test_row_project.py'));
});

test('a modified file diff reports nothing as added', () => {
  assert.strictEqual(addedPaths(MOD).size, 0);
});
