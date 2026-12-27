'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { inertAdditionBlock } = require('./review-inert-addition');

const MODULE = 'src/new-thing.js';
const DIR_MODULE = 'src/checks/alpha.js';

function newFile(file, lines) {
  return ['diff --git a/' + file + ' b/' + file, 'new file mode 100644', '--- /dev/null', '+++ b/' + file, '@@ -0,0 +1,' + lines.length + ' @@', ...lines.map((l) => '+' + l)].join('\n') + '\n';
}

const modDiff = newFile(MODULE, ['function run() { return 1; }', 'module.exports = { run };']);
const dirModDiff = newFile(DIR_MODULE, ['function alpha() { return 2; }', 'module.exports = { alpha };']);
const existingDiff = ['diff --git a/src/old.js b/src/old.js', 'index 1111111..2222222 100644', '--- a/src/old.js', '+++ b/src/old.js', '@@ -1 +1 @@', '-const a = 1;', '+const a = 2;', ''].join('\n');

const task = (...diffs) => ({ rawDiff: diffs.join('') });

test('new module with no caller is blocked', () => {
  const reason = inertAdditionBlock(task(modDiff), { addedFiles: [MODULE], hubChild: false, findCallers: () => [], env: {} });
  assert.ok(reason.includes(MODULE));
  assert.ok(reason.includes('no caller'));
});

test('hubChild true returns empty', () => {
  const reason = inertAdditionBlock(task(modDiff), { addedFiles: [MODULE], hubChild: true, findCallers: () => [], env: {} });
  assert.equal(reason, '');
});

test('existing file importing the new module returns empty', () => {
  const reason = inertAdditionBlock(task(modDiff), { addedFiles: [MODULE], hubChild: false, findCallers: () => ['src/existing.js'], env: {} });
  assert.equal(reason, '');
});

test('diff modifying an existing production file returns empty', () => {
  const reason = inertAdditionBlock(task(modDiff, existingDiff), { addedFiles: [MODULE], hubChild: false, findCallers: () => [], env: {} });
  assert.equal(reason, '');
});

test('findCallers throwing yields a search-failed reason', () => {
  const reason = inertAdditionBlock(task(modDiff), {
    addedFiles: [MODULE],
    hubChild: false,
    findCallers: () => { throw new Error('git grep exploded'); },
    env: {},
  });
  assert.ok(reason.startsWith('caller search failed for ' + MODULE + ': git grep exploded'));
});

test('kill switch set to false returns empty', () => {
  const reason = inertAdditionBlock(task(modDiff), {
    addedFiles: [MODULE],
    hubChild: false,
    findCallers: () => [],
    env: { AGENT_MANAGER_INERT_ADDITION_BLOCK: 'false' },
  });
  assert.equal(reason, '');
});

test('directory-scanned module with no caller is blocked', () => {
  const reason = inertAdditionBlock(task(dirModDiff), { addedFiles: [DIR_MODULE], hubChild: false, findCallers: () => [], env: {} });
  assert.ok(reason.includes(DIR_MODULE));
  assert.ok(reason.includes('no caller'));
});

test('directory-scanned module with a non-test loader caller returns empty', () => {
  const reason = inertAdditionBlock(task(dirModDiff), { addedFiles: [DIR_MODULE], hubChild: false, findCallers: () => ['src/loader.js'], env: {} });
  assert.equal(reason, '');
});
