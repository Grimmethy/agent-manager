'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { classifyBlocker, attemptFingerprint } = require('../src/attempt-blocker.js');

// Every test runs with a temp HOME. The module does no I/O, so this only guards against a stray write. Nothing here reaches 127.0.0.1:11434.
let savedEnv;
let tempHome;
beforeEach(() => {
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'attempt-blocker-home-'));
  savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = tempHome;
  process.env.USERPROFILE = tempHome;
});
afterEach(() => {
  for (const k of Object.keys(savedEnv)) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fs.rmSync(tempHome, { recursive: true, force: true });
});

// Recorded stop texts, copied from real task records (2026-12-24).
const FIXTURE_LAYOUT = 'The code this task needs to change is not on this branch. The task assumes a writer that produces `truncated HUB WORKER ESCALATION` and `redraft-different-approach` in `src/local-tool-client.js`. Neither string exists in `src`.';
const LAYOUT_CRITERIA = ['`src/local-tool-client.js` writes the escalation through `buildDecisionFirst`.', 'The tests pass.'];

const FIXTURE_MISSING = 'The recorded stop texts for the three blocker categories, each with the acceptance-criterion line it quotes, are not in this checkout or in `agent-manager-pipeline-ops`, which is readable now. To finish, someone needs to point to where those recorded attempts are stored.';
const MISSING_CRITERIA = ['`src/attempt-blocker.js` exports `classifyBlocker` and `attemptFingerprint`.', 'Each fixture made from the recorded stop texts yields its category.'];

const FIXTURE_DESIGN = "I'm stopping here for a human decision rather than finishing. The edit to `resetToMain` is in place, but it breaks an existing test whose expectation conflicts with the task's requested behaviour.";
const DESIGN_CRITERIA = ['`src/git-runner.test.js` contains a test that writes a tracked change and an untracked `notes.txt`.', 'The existing test `resetToMain resets a clean working tree onto origin with no stash created` is present and unchanged in `src/git-runner.test.js`.'];

const FIXTURE_OTHER = 'The worker ran out of turns before finishing the writes.';

test('fixture 1 (layout-mismatch) gives its category and the first criterion verbatim', () => {
  assert.deepEqual(classifyBlocker(FIXTURE_LAYOUT, LAYOUT_CRITERIA), { category: 'layout-mismatch', conflictingCriterion: LAYOUT_CRITERIA[0] });
});

test('fixture 2 (missing-data-source) gives its category and the second criterion verbatim', () => {
  assert.deepEqual(classifyBlocker(FIXTURE_MISSING, MISSING_CRITERIA), { category: 'missing-data-source', conflictingCriterion: MISSING_CRITERIA[1] });
});

test('fixture 3 (unresolved-design) gives its category and the second criterion verbatim', () => {
  assert.deepEqual(classifyBlocker(FIXTURE_DESIGN, DESIGN_CRITERIA), { category: 'unresolved-design', conflictingCriterion: DESIGN_CRITERIA[1] });
});

test('a stop text fitting no category gives other and a null criterion', () => {
  assert.deepEqual(classifyBlocker(FIXTURE_OTHER, LAYOUT_CRITERIA), { category: 'other', conflictingCriterion: null });
});

test('a null stop text and null criteria do not throw and give other', () => {
  assert.deepEqual(classifyBlocker(null, null), { category: 'other', conflictingCriterion: null });
});

test('attemptFingerprint is equal for equal input', () => {
  assert.equal(attemptFingerprint('spec A', 'abc123'), attemptFingerprint('spec A', 'abc123'));
});

test('attemptFingerprint differs when the spec text changes', () => {
  assert.notEqual(attemptFingerprint('spec A', 'abc123'), attemptFingerprint('spec B', 'abc123'));
});

test('attemptFingerprint differs when the repo head changes', () => {
  assert.notEqual(attemptFingerprint('spec A', 'abc123'), attemptFingerprint('spec A', 'def456'));
});

test('attemptFingerprint differs on every call when the repo head is null', () => {
  assert.notEqual(attemptFingerprint('spec A', null), attemptFingerprint('spec A', null));
});

test('attemptFingerprint returns a sha256 hex digest', () => {
  assert.match(attemptFingerprint('spec A', 'abc123'), /^[0-9a-f]{64}$/);
  assert.match(attemptFingerprint('spec A', null), /^[0-9a-f]{64}$/);
});

test('attemptFingerprint rejects a non-string spec with a TypeError', () => {
  assert.throws(() => attemptFingerprint(null, 'abc123'), TypeError);
});
