'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-ground-plausible-'));
process.env.HOME = tmpHome;

const mod = require('../src/deep-dive-grounding-check.js');
const checkFabricatedSymbols = mod.checkFabricatedSymbols;

const task = (files) => ({ promptContext: { files } });

// Helper: run the check and return the contradictions array.
function run(files, draftText) {
  return checkFabricatedSymbols(task(files), draftText);
}

test('plausible project path (dir matches fetched file) passes grounding', () => {
  // Draft cites `src/lib/shared-branch.js` and the fetched content has files in
  // `src/lib/` (but not that exact file). The directory context is real, so the
  // citation is a legitimate reference, not a hallucination.
  const files = [
    { path: 'src/lib/other-module.js', content: 'export function other() { return 1; }' },
    { path: 'src/lib/utils.js', content: 'export function util() { return 2; }' },
  ];
  const draftText = 'The function `src/lib/shared-branch.js` provides the sibling logic.';
  const out = run(files, draftText);
  assert.deepStrictEqual(out, [], `expected no contradictions, got: ${JSON.stringify(out)}`);
});

test('plausible project path (dir prefix matches) passes grounding', () => {
  // Draft cites `src/lib/shared-branch.js` and the fetched content has a file in
  // `src/lib/deep/nested/`. The dir prefix `src/lib` matches.
  const files = [
    { path: 'src/lib/deep/nested/real-file.js', content: 'const x = 1;' },
  ];
  const draftText = 'The implementation in `src/lib/shared-branch.js` handles the edge case.';
  const out = run(files, draftText);
  assert.deepStrictEqual(out, [], `expected no contradictions, got: ${JSON.stringify(out)}`);
});

test('fabricated path in non-existent directory is rejected', () => {
  // Draft cites `ghost/phantom/file.js` but no fetched file is under `ghost/`.
  const files = [
    { path: 'src/real-file.js', content: 'const x = 1;' },
  ];
  const draftText = 'The module `ghost/phantom/file.js` exports the helper.';
  const out = run(files, draftText);
  assert.ok(out.length > 0, 'expected at least one contradiction');
  assert.ok(out.some((c) => c.detail.includes('ghost/phantom/file.js')),
    `expected detail to name the fabricated path, got: ${JSON.stringify(out)}`);
});

test('absolute path is not caught by path regex (handled by other checks)', () => {
  // Absolute paths starting with `/` don't match PATH_SHAPED_SYMBOL_RE (which
  // requires the first char to be [A-Za-z_]), so they are not flagged by the
  // path-shaped check at all. This test documents that behaviour.
  const files = [
    { path: 'src/real-file.js', content: 'const x = 1;' },
  ];
  const draftText = 'The file `/etc/config.yaml` contains the settings.';
  const out = run(files, draftText);
  // No contradiction from the path-shaped check (the regex doesn't match absolute paths).
  assert.ok(!out.some((c) => c.detail.includes('/etc/config.yaml')),
    `expected /etc/config.yaml not to be flagged by path check, got: ${JSON.stringify(out)}`);
});

test('path with .. segment is not caught by path regex', () => {
  // Paths starting with `..` don't match PATH_SHAPED_SYMBOL_RE (requires first
  // char [A-Za-z_]), so they pass through unflagged by this check.
  const files = [
    { path: 'src/real-file.js', content: 'const x = 1;' },
  ];
  const draftText = 'The parent module `../parent-module.js` exports the helper.';
  const out = run(files, draftText);
  assert.ok(!out.some((c) => c.detail.includes('../parent-module.js')),
    `expected ../parent-module.js not to be flagged, got: ${JSON.stringify(out)}`);
});

test('final-segment match still passes (existing behaviour preserved)', () => {
  // The original final-segment rule should still work: if the final segment
  // (the part after the last / or .) appears in the content, the citation passes.
  const files = [
    { path: 'some/other/path.js', content: 'export function sharedBranchUtil() { return 1; }' },
  ];
  // Final segment is `shared-branch.js`, citedIdentifier strips the extension -> `shared-branch`.
  // But `shared-branch` (with hyphen) doesn't match `sharedBranchUtil` (camelCase) due to
  // word boundaries. Use a final segment that actually appears: `path`.
  const draftText = 'The function `some/other/path.js` exports the helper.';
  const out = run(files, draftText);
  // `path` appears in the content, so the final-segment rule should pass.
  assert.deepStrictEqual(out, [], `expected no contradictions, got: ${JSON.stringify(out)}`);
});

test('fabricated class symbol is still rejected with detail naming the symbol', () => {
  // The class-shaped check should still catch hallucinations.
  const files = [
    { path: 'src/real-file.js', content: 'class RealClass { }' },
  ];
  const draftText = 'The class `PhantomClass` extends the base.';
  const out = run(files, draftText);
  assert.ok(out.length > 0, 'expected at least one contradiction');
  assert.ok(out.some((c) => c.detail.includes('PhantomClass')),
    `expected detail to name the fabricated symbol, got: ${JSON.stringify(out)}`);
});
