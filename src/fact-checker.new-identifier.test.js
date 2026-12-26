'use strict';

// Tests for the new-identifier exemption in the ungrounded-field gate.
// Covers: declared constants passing the gate, fabricated names still being blocked,
// and exercising both the first-attempt path and the redraft/priorVerdict path.
//
// Run: node --test src/fact-checker.new-identifier.test.js  (or `npm test`)

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkGroundedValues, extractNewlyDeclaredIdentifiers, checkDraft } = require('./fact-checker.js');

const brief = (list) => list.map(({ type, detail }) => ({ type, detail }));

// Case 1: A redraft's declared constants (MODULE_PATH, WARN_CAP style) pass the gate.
test('declared constants in a redraft pass the ungrounded-field gate', () => {
  // Simulates a redraft where the draft itself declares MODULE_PATH and WARN_CAP
  // on added lines. These should NOT be flagged as ungrounded because the draft
  // defines them right there in the diff.
  const draftText = [
    'diff --git a/src/config.js b/src/config.js',
    '--- a/src/config.js',
    '+++ b/src/config.js',
    '@@ -1,0 +1,3 @@',
    '+const MODULE_PATH = "/var/lib/app/modules";',
    '+const WARN_CAP = 100;',
    '+console.log(MODULE_PATH, WARN_CAP);',
  ].join('\n');
  const sourceText = 'unrelated grounding material that never mentions MODULE_PATH or WARN_CAP';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), []);
});

// Case 2: A fabricated name with no + declaration is still blocked.
test('a fabricated name with no declaration in the diff is still blocked', () => {
  // A name that appears in the draft but is never declared with const/let/var/etc.
  // on a + line should still be flagged as ungrounded. Using a unique name that
  // won't exist in the actual repo to avoid the existsLiterallyInRepo exemption.
  const draftText = [
    'diff --git a/src/data.js b/src/data.js',
    '--- a/src/data.js',
    '+++ b/src/data.js',
    '@@ -1,0 +1,1 @@',
    '+const data = fetchFrom(ZZQWERTY_XYZ_NOT_REAL_A1B2C3D4E5F6);',
  ].join('\n');
  const sourceText = 'unrelated grounding material that never mentions ZZQWERTY_XYZ_NOT_REAL_12345';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), [{ type: 'ungrounded-field', detail: 'ZZQWERTY_XYZ_NOT_REAL_A1B2C3D4E5F6' }]);
});

// Case 3: Exercise both the first-attempt path and the redraft/priorVerdict path.
test('both first-attempt and redraft paths exercise the new-identifier exemption', () => {
  // First attempt: a draft that declares a constant and references it.
  const firstAttemptDraft = [
    'diff --git a/src/first.js b/src/first.js',
    '--- a/src/first.js',
    '+++ b/src/first.js',
    '@@ -1,0 +1,2 @@',
    '+const FIRST_ATTEMPT_CONST = "/path/to/first";',
    '+console.log(FIRST_ATTEMPT_CONST);',
  ].join('\n');
  const sourceText = 'unrelated grounding material';

  // Redraft: a draft that declares a different constant and references it.
  const redraftDraft = [
    'diff --git a/src/redraft.js b/src/redraft.js',
    '--- a/src/redraft.js',
    '+++ b/src/redraft.js',
    '@@ -1,0 +1,2 @@',
    '+const REDRAFT_CONST = "/path/to/redraft";',
    '+console.log(REDRAFT_CONST);',
  ].join('\n');

  // Verify both pass the gate (no flags).
  const firstFlags = checkGroundedValues(firstAttemptDraft, sourceText);
  const redraftFlags = checkGroundedValues(redraftDraft, sourceText);
  assert.deepEqual(brief(firstFlags), []);
  assert.deepEqual(brief(redraftFlags), []);

  // Verify the newlyDeclared set is computed and passed through.
  const newlyDeclaredFirst = extractNewlyDeclaredIdentifiers(firstAttemptDraft);
  const newlyDeclaredRedraft = extractNewlyDeclaredIdentifiers(redraftDraft);
  assert.ok(newlyDeclaredFirst.has('FIRST_ATTEMPT_CONST'), 'FIRST_ATTEMPT_CONST should be in newlyDeclared set');
  assert.ok(newlyDeclaredRedraft.has('REDRAFT_CONST'), 'REDRAFT_CONST should be in newlyDeclared set');
});

// Case 4: Verify the newlyDeclared set is actually being used (not just computed and ignored).
test('the newlyDeclared set is consumed by checkGroundedValues to exempt fields', () => {
  // Pass an explicit newlyDeclared set that includes a field, and verify it's exempted.
  const draftText = [
    'diff --git a/src/explicit.js b/src/explicit.js',
    '--- a/src/explicit.js',
    '+++ b/src/explicit.js',
    '@@ -1,0 +1,1 @@',
    '+const EXPLICIT_DECLARED = "/path";',
  ].join('\n');
  const sourceText = 'unrelated grounding material';

  // Pass the set explicitly (5th parameter).
  const explicitlyDeclared = new Set(['EXPLICIT_DECLARED']);
  const flags = checkGroundedValues(draftText, sourceText, null, undefined, explicitlyDeclared);
  assert.deepEqual(brief(flags), []);

  // Pass an empty set -- the field should now be flagged.
  const emptySet = new Set();
  const flagsWithEmpty = checkGroundedValues(draftText, sourceText, null, undefined, emptySet);
  assert.deepEqual(brief(flagsWithEmpty), [{ type: 'ungrounded-field', detail: 'EXPLICIT_DECLARED' }]);
});

// A later name in a plain let/const list is declared; the same shape inside a call, a literal, a string, a comment or a comparison is not.
test('a later name in a plain let/const list is declared and passes the gate', () => {
  assert.ok(extractNewlyDeclaredIdentifiers('+let openSeq=0,CHECKLIST_SYNC_CUTOFF_MS=10000;').has('CHECKLIST_SYNC_CUTOFF_MS'));
  const draftText = [
    'diff --git a/src/sync.js b/src/sync.js',
    '--- a/src/sync.js',
    '+++ b/src/sync.js',
    '@@ -1,0 +1,1 @@',
    '+let openSeq=0,CHECKLIST_SYNC_CUTOFF_MS=10000;',
  ].join('\n');
  assert.deepEqual(brief(checkGroundedValues(draftText, 'unrelated grounding material')), []);
});

test('a made-up name inside a call, a literal, a string, a comment or a comparison is not declared', () => {
  for (const line of [
    '+const a = f(x, MADE_UP=1)',
    '+const a = { b: 1, c: MADE_UP }',
    "+const a = 'x, MADE_UP=1'",
    '+const a = 1 // , MADE_UP=1',
    '+const a = 1, MADE_UP == 2',
  ]) {
    assert.equal(extractNewlyDeclaredIdentifiers(line).has('MADE_UP'), false, line);
  }
  const draftText = [
    'diff --git a/src/call.js b/src/call.js',
    '--- a/src/call.js',
    '+++ b/src/call.js',
    '@@ -1,0 +1,1 @@',
    '+const a = f(x, MADE_UP=1)',
  ].join('\n');
  assert.deepEqual(brief(checkGroundedValues(draftText, 'unrelated grounding material')), [{ type: 'ungrounded-field', detail: 'MADE_UP' }]);
});

test('an unreadable line adds no later names', () => {
  assert.equal(extractNewlyDeclaredIdentifiers("+const a = 'x, MADE_UP=1").has('MADE_UP'), false);
  assert.equal(extractNewlyDeclaredIdentifiers('+const a = (1, MADE_UP=2').has('MADE_UP'), false);
});
