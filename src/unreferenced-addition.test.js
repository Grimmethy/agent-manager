'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Keep every state path in a temp dir; this rule touches no state, but the test sets them anyway.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unref-add-'));
process.env.HOME = tmp;

const { inertAdditionBlock } = require('./review-inert-addition.js');

function newFileDiff(file, body) {
  return `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,1 @@\n+${body}\n`;
}

const UNIT = 'src/new-unit.js';
const CALLER = 'src/caller.js';
const unitDiff = newFileDiff(UNIT, 'module.exports = { newUnit: () => 1 };');
const callerDiff = newFileDiff(CALLER, "const { newUnit } = require('./new-unit.js'); newUnit();");

test('a new unit with a declared consumer is not blocked', () => {
  const task = { rawDiff: unitDiff, promptContext: { consumer: 'src/dashboard/panel.js' } };
  const exempted = [];
  const reason = inertAdditionBlock(task, {
    addedFiles: [UNIT], findCallers: () => [], env: {},
    onDeclaredConsumer: (consumer, units) => exempted.push({ consumer, units }),
  });
  assert.equal(reason, '');
  assert.doesNotMatch(reason, /Blocked: unreferenced addition/);
  assert.deepEqual(exempted, [{ consumer: 'src/dashboard/panel.js', units: [UNIT] }]);
});

test('a new unit plus a caller in the same diff passes', () => {
  const task = { rawDiff: unitDiff + callerDiff };
  // The caller is itself reached from an entry point, so only the new unit's own caller is under test.
  const findCallers = (file) => (file === UNIT ? [CALLER] : file === CALLER ? ['src/index.js'] : []);
  const reason = inertAdditionBlock(task, { addedFiles: [UNIT, CALLER], findCallers, env: {} });
  assert.equal(reason, '');
});

test('a genuinely unused unit with no declared consumer is flagged, naming the unit', () => {
  const task = { rawDiff: unitDiff };
  const reason = inertAdditionBlock(task, { addedFiles: [UNIT], findCallers: () => [], env: {} });
  assert.match(reason, /^Blocked: unreferenced addition with no caller/);
  assert.ok(reason.includes(UNIT), 'the message must name the unit');
  assert.ok(reason.includes(`unit ${UNIT} is added but nothing calls it and no consumer is declared`));
});

test('a unit whose only caller is a test file is still unreferenced', () => {
  const task = { rawDiff: unitDiff };
  const reason = inertAdditionBlock(task, { addedFiles: [UNIT], findCallers: () => ['src/new-unit.test.js'], env: {} });
  assert.match(reason, /^Blocked: unreferenced addition with no caller/);
  assert.ok(reason.includes(UNIT), 'the message must name the unit');
});

test('a unit whose only caller is a markdown file is still unreferenced', () => {
  const task = { rawDiff: unitDiff };
  const reason = inertAdditionBlock(task, { addedFiles: [UNIT], findCallers: () => ['docs/new-unit.md'], env: {} });
  assert.match(reason, /^Blocked: unreferenced addition with no caller/);
  assert.ok(reason.includes(UNIT), 'the message must name the unit');
});
