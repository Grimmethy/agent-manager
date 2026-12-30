'use strict';
// Run: node --test python/dashboard/static/js/branches-joblist-hardware-tabs.test.js
// Static checks: the merge confirm strings must use the branch's main-branch value, not a hardcoded 'master'.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, 'branches-joblist-hardware-tabs.js'), 'utf8');
const dialogSrc = fs.readFileSync(path.join(__dirname, 'branch-confirm-dialog.js'), 'utf8');

// Returns the full template literal (including its backticks) that contains `phrase`,
// searching first in branch-confirm-dialog.js (where the pure builders live) then in
// the caller. The merge confirm strings were extracted to branch-confirm-dialog.js so
// they can be unit-tested without a DOM, but the static checks still need to find them.
function templateLiteralContaining(phrase, fileLabel = 'branch-confirm-dialog.js') {
  const srcToSearch = fileLabel === 'branches-joblist-hardware-tabs.js' ? src : dialogSrc;
  const idx = srcToSearch.indexOf(phrase);
  assert.ok(idx >= 0, `could not find "${phrase}" in ${fileLabel}; the merge confirm string is missing`);
  const start = srcToSearch.lastIndexOf('`', idx);
  assert.ok(start >= 0, `no opening backtick before "${phrase}"; the confirm string is not a template literal`);
  const end = srcToSearch.indexOf('`', idx);
  assert.ok(end > idx, `no closing backtick after "${phrase}"; the confirm string is not a complete template literal`);
  return srcToSearch.slice(start, end + 1);
}

test('the merge button carries the main-branch value and the handler reads it into target', () => {
  assert.ok(src.includes('data-main-branch'), 'the merge button must render data-main-branch');
  assert.ok(src.includes('dataset.mainBranch'), 'the merge handler must read dataset.mainBranch');
  assert.ok(src.includes('const target = '), 'the merge handler must define a const target from dataset.mainBranch');
});

test('the WILL CONFLICT confirm interpolates target and never hardcodes master', () => {
  // The pure builder lives in branch-confirm-dialog.js now (extracted so it can be
  // unit-tested without a DOM). The static check still verifies the interpolation.
  const literal = templateLiteralContaining('WILL CONFLICT with', 'branch-confirm-dialog.js');
  assert.ok(literal.includes('${target}'), `the WILL CONFLICT confirm must interpolate \${target}; found: ${literal}`);
  assert.ok(!literal.includes('master'), `the WILL CONFLICT confirm must not contain the literal 'master'; found: ${literal}`);
});

test('the into confirm interpolates target and never hardcodes master', () => {
  const literal = templateLiteralContaining('sync the live dashboard', 'branch-confirm-dialog.js');
  assert.ok(literal.includes(' into '), `the into confirm must contain 'into'; found: ${literal}`);
  assert.ok(literal.includes('${target}'), `the into confirm must interpolate \${target}; found: ${literal}`);
  assert.ok(!literal.includes('master'), `the into confirm must not contain the literal 'master'; found: ${literal}`);
});

test('the merge press sends the owner marker, the shown head and the shown verdict', () => {
  assert.ok(src.includes("'X-Agent-Manager-Ui': 'merge-button'"));
  assert.ok(src.includes("headSha: mergeBtn.dataset.headSha || '', seenVerdict"));
  assert.ok(src.includes('buildHeldWarning(seenVerdict, mergeBtn.dataset.verdictWhy)'));
});
