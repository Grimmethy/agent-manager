'use strict';

// Fail-closed grounded-value gate: a failed grounding build must produce a visible unverified finding, not a silent [].
// execFileSync is stubbed so the real get-grounding-source.js never runs. review-grounding.js destructures execFileSync at load
// time, so the stub is installed BEFORE that module is required.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const realExecFileSync = cp.execFileSync;
cp.execFileSync = () => { throw new Error('stubbed get-grounding-source failure'); };
const grounding = require('../src/review-grounding.js');
cp.execFileSync = realExecFileSync;
const { checkGroundedValues } = require('../src/fact-checker.js');

const DRAFT = 'Nothing cited here.';
const FABRICATED_DRAFT = 'See https://example.invalid/fabricated-page-for-gate-test for the details.';

function tempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'grounded-value-gate-'));
}

test('a throwing grounding build makes checkGroundedValues return one unverified finding, not []', () => {
  const flags = checkGroundedValues(DRAFT, '', tempRepo(), null, undefined, undefined, undefined, { groundingFailed: true });
  assert.equal(flags.length, 1);
  assert.equal(flags[0].type, 'ungrounded-field');
  assert.match(flags[0].detail, /grounding build failed/);
});

test('grounding not requested returns []', () => {
  assert.deepEqual(checkGroundedValues(DRAFT, '', tempRepo(), null, undefined, undefined, undefined, {}), []);
  assert.deepEqual(checkGroundedValues(DRAFT, '', tempRepo(), null, undefined, undefined, undefined), []);
});

test('a successful build leaves existing grounded-value findings unchanged', () => {
  const repoRoot = tempRepo();
  const source = 'unrelated grounding source text with no cited link';
  const without = checkGroundedValues(FABRICATED_DRAFT, source, repoRoot, null, undefined, undefined, undefined);
  const withFlagFalse = checkGroundedValues(FABRICATED_DRAFT, source, repoRoot, null, undefined, undefined, undefined, { groundingFailed: false });
  assert.deepEqual(withFlagFalse, without);
  assert.ok(without.some((f) => f.type === 'ungrounded-url'), 'the fabricated URL is still flagged');
});

test('buildGroundingText returns null on failure, not an empty string', () => {
  const task = { id: 'grounded-value-gate-null-check', domain: 'default', implementResponse: DRAFT };
  assert.strictEqual(grounding.buildGroundingText(task), null);
  assert.ok(!fs.existsSync(path.join(os.tmpdir(), `review-grounding-${task.id}.json`)), 'no temp file left behind');
});
