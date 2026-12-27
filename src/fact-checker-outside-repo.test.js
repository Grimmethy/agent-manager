'use strict';
// Step 2 of 4: an existing absolute outside-repo path is not a missing-file flag.
// Temp directories only; nothing here touches real repos or live systems.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkDraft } = require('./fact-checker.js');

function mkTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function missingFlagsFor(draft, repoRoot) {
  return checkDraft(draft, repoRoot, '', []).flags.filter((f) => f.type === 'missing-file');
}

test('an existing absolute outside-repo file produces no missing-file flag', () => {
  const repo = mkTemp('fc-repo-');
  const outside = mkTemp('fc-outside-');
  const file = path.join(outside, 'script.sh');
  fs.writeFileSync(file, 'echo hi\n');
  const missing = missingFlagsFor(`Files: ${file}`, repo);
  assert.deepEqual(missing, [], JSON.stringify(missing));
});

test('a non-existent absolute outside-repo file still produces a missing-file flag', () => {
  const repo = mkTemp('fc-repo-');
  const outside = mkTemp('fc-outside-');
  const file = path.join(outside, 'no-such-script.sh');
  const missing = missingFlagsFor(`Files: ${file}`, repo);
  assert.equal(missing.length, 1, JSON.stringify(missing));
});

test('a non-existent repo-relative path still produces a missing-file flag', () => {
  const repo = mkTemp('fc-repo-');
  const missing = missingFlagsFor('Files: src/definitely-not-here.js', repo);
  assert.equal(missing.length, 1, JSON.stringify(missing));
});
