'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { cleanApplyStderr } = require('./apply-stderr-filter.js');

const NOTICE = 'Auto packing the repository in background for optimum performance.\nSee "git help gc" for manual housekeeping.';

test('stderr made only of the auto-pack notice is not stored', () => {
  const out = cleanApplyStderr(NOTICE, 128);
  assert.strictEqual(out, 'apply failed with no error text (exit 128)');
  assert.ok(!out.includes('Auto packing'));
});

test('real error lines are kept verbatim next to the notice', () => {
  const err = 'error: patch failed: src/a.js:3\nerror: src/a.js: patch does not apply';
  assert.strictEqual(cleanApplyStderr(NOTICE + '\n' + err, 1), err);
});

test('empty stderr reports the exit code', () => {
  assert.strictEqual(cleanApplyStderr('', 2), 'apply failed with no error text (exit 2)');
});
