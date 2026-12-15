'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// runBashTool must hand the sandboxed shell an explicit PATH (bash does not export its default one) and must not leak
// the parent's secrets into it. Run: node --test src/run-bash-path.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { runBashTool } = require('./local-tool-fs-tools.js');

let hasBwrap = false;
try { execFileSync('which', ['bwrap'], { stdio: 'pipe' }); hasBwrap = true; } catch (e) { /* skip below */ }

function bash(command) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-bash-path-'));
  return runBashTool([dir], { command, readOnly: false });
}

test('runBashTool gives the sandboxed shell an explicit PATH that includes /usr/bin', { skip: !hasBwrap && 'bwrap not installed on this host' }, () => {
  const r = bash('node -e "console.log(process.env.PATH)"');
  assert.match(r.stdout || '', /\/usr\/bin/, `stdout was: ${r.stdout} stderr: ${r.stderr}`);
});

test('runBashTool does not leak ANTHROPIC/CLAUDE/OPENAI variables into the sandbox', { skip: !hasBwrap && 'bwrap not installed on this host' }, () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'dummy-test-value';
  try {
    // grep -c exits 1 when the count is 0, so the exit code is not checked; only the printed count is.
    const r = bash('env | grep -c -E "^(ANTHROPIC|CLAUDE|OPENAI)"');
    assert.equal(String(r.stdout || '').trim(), '0', `stdout was: ${r.stdout} stderr: ${r.stderr}`);
  } finally {
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved;
  }
});
