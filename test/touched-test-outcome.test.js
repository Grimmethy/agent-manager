'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Keep HOME and state paths inside a temp folder so nothing touches the real home or state.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'touched-outcome-home-'));
process.env.HOME = tmpHome;
process.env.XDG_STATE_HOME = path.join(tmpHome, 'state');
process.env.XDG_CONFIG_HOME = path.join(tmpHome, 'config');

const { classifyTouchedTests } = require('../src/lib/touched-test-outcome.js');

test('cargo did not run -> not-checked, never the fail-on-the-branch reason', () => {
  const r = classifyTouchedTests({
    cargoRan: false,
    branchFailures: [{ file: 'tests/a.rs', name: 'a_test' }],
    mainFailures: [],
  });
  assert.equal(r.status, 'not-checked');
  assert.ok(r.reason.includes('did not run'));
  assert.ok(!r.reason.includes('fail on the branch'));
});

test('test fails on branch but passes on origin/main -> regression with the regression reason', () => {
  const r = classifyTouchedTests({
    cargoRan: true,
    branchFailures: [{ file: 'tests/a.rs', name: 'a_test' }],
    mainFailures: [],
  });
  assert.equal(r.status, 'regression');
  assert.equal(r.reason, '1 touched test(s) fail on the branch and not on origin/main');
});

test('all touched tests pass -> pass', () => {
  const r = classifyTouchedTests({
    cargoRan: true,
    branchFailures: [],
    mainFailures: [],
  });
  assert.equal(r.status, 'pass');
});
