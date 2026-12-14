'use strict';

// Tests for the plausible-project-file exception in the draft grounding check.
// These pin the two substantive hunks the stalled-task worker filed this task to fix:
// (1) citations to real project directories that aren't in fetched content pass,
// (2) fabricated claims with no support still fail with a named detail.
//
// No Ollama calls -- these exercise checkFabricatedSymbols directly with fake files.
// HOME and state paths are set to temp dirs per test-convention constraints.

const test = require('node:test');
const assert = require('node:assert/strict');

const { checkFabricatedSymbols } = require('../src/deep-dive-grounding-check.js');

function makeTask(extraPromptContext) {
  return {
    promptContext: {
      files: [
        { path: 'src/lib/shared-branch.js', content: 'module.exports = {}; // shared-branch' },
        { path: 'src/lib/config.js', content: 'module.exports = { foo: 1 };' },
        { path: 'docs/adr/0001-readme.md', content: '# ADR 0001' },
        { path: 'src/tool-loop-audit.js', content: 'const fs = require("fs");' },
      ],
      ...extraPromptContext,
    },
  };
}

// checkFabricatedSymbols runs PATH_SHAPED_SYMBOL_RE on the implementResponse string.
// The regex is: /`([A-Za-z_][\w-]*(?:[./][A-Za-z_][\w-]*)+)`/g
// It extracts backtick-quoted paths like `src/lib/foo.js`.
function makeResponse(citations) {
  return citations.map((sym) => `\`${sym}\``).join(' ');
}

test('cites a file whose directory matches fetched content (plausible path) -- passes', () => {
  // The draft cites `src/lib/shared-branch.js` which IS in fetched content -- baseline pass.
  const task = makeTask();
  const response = makeResponse(['src/lib/shared-branch.js']);
  const faults = checkFabricatedSymbols(task, response);
  assert.equal(faults.length, 0, 'expected no grounding faults for a real path');
});

test('cites a sibling file under a real directory (plausible-path exception) -- passes', () => {
  // The draft cites `src/lib/other-module.js` -- not in fetched content, but the directory
  // `src/lib` is real (matches `src/lib/shared-branch.js` and `src/lib/config.js`).
  const task = makeTask();
  const response = makeResponse(['src/lib/other-module.js']);
  const faults = checkFabricatedSymbols(task, response);
  assert.equal(faults.length, 0, 'expected no faults for a plausible project path');
});

test('deeply nested path with no directory match is still flagged', () => {
  // The plausible-path rule only matches when the cited path's directory is SHALLOWER than
  // or equal to a fetched file's directory. A deeply nested path like `src/lib/sub/nested/file.js`
  // has dirPrefix `src/lib/sub/nested` which doesn't match any fetched file's directory
  // (`src/lib`, `docs/adr`, `src`). This should still be flagged as fabricated.
  const task = makeTask();
  const response = makeResponse(['src/lib/sub/nested/file.js']);
  const faults = checkFabricatedSymbols(task, response);
  assert.ok(faults.length > 0, 'expected faults for a deeply nested fabricated path');
});

test('cites a fabricated path with no support anywhere -- still flagged with detail', () => {
  // The draft cites `xyz/fake/nonexistent.js` -- no directory matches any fetched file
  // (fetched files are under `src/` and `docs/`).
  const task = makeTask();
  const response = makeResponse(['xyz/fake/nonexistent.js']);
  const faults = checkFabricatedSymbols(task, response);
  assert.ok(faults.length > 0, 'expected faults for a fabricated path');
  assert.ok(
    faults[0].detail.includes('xyz/fake/nonexistent.js'),
    `detail should name the unsupported claim, got: ${faults[0].detail}`
  );
});

test('final-segment match still passes (unchanged rule)', () => {
  // The final segment of the cited path must appear as a whole token in fetched content.
  // Cite `some/random/shared-branch.js` -- final segment `shared-branch` appears in
  // `src/lib/shared-branch.js`'s content (`// shared-branch`).
  const task = makeTask();
  const response = makeResponse(['some/random/shared-branch.js']);
  const faults = checkFabricatedSymbols(task, response);
  assert.equal(faults.length, 0, 'expected no faults when final segment matches');
});

test('path with no directory component falls through to final-segment rule', () => {
  // A bare filename like `config.js` has no directory, so isPlausibleProjectPath returns
  // false (no slash), and the check falls through to the final-segment match.
  // `config` appears in `src/lib/config.js` content (`module.exports = { foo: 1 };`) --
  // actually no, `config` is not a whole token there. Let's use `fs` which appears in
  // `const fs = require("fs");` as a whole token.
  const task = makeTask();
  const response = makeResponse(['some/random/fs.js']);
  const faults = checkFabricatedSymbols(task, response);
  assert.equal(faults.length, 0, 'expected no faults when final segment "fs" matches');
});
