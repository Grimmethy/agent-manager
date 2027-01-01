'use strict';
require('../test-tmp-cleanup');

// A test of drafted code is handed what it needs and nothing of the caller's own environment.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { testEnv, withTestEnv } = require('./test-env.js');
const { childEnv } = require('../scoped-test-runner.js');
const { runAcceptanceCommand } = require('../acceptance-command-gate.js');

const NAMES = ['AGENT_MANAGER_APPLY_REPO_ROOT', 'AGENT_MANAGER_PIPELINE_DIR', 'AGENT_MANAGER_REPO_ROOT', 'HOME', 'LANG', 'OLLAMA_URL', 'PATH', 'TMPDIR'];
function withCaller(fn) {
  const before = process.env.PROBE_SETTING;
  process.env.PROBE_SETTING = 'harmless';
  try { return fn(); } finally { if (before === undefined) delete process.env.PROBE_SETTING; else process.env.PROBE_SETTING = before; }
}

test('a test environment holds only the names a test needs, all under its scratch home', () => {
  withCaller(() => withTestEnv((env) => {
    assert.deepStrictEqual(Object.keys(env).sort(), NAMES);
    for (const k of ['HOME', 'TMPDIR', 'AGENT_MANAGER_REPO_ROOT', 'AGENT_MANAGER_APPLY_REPO_ROOT', 'AGENT_MANAGER_PIPELINE_DIR']) assert.ok(env[k].startsWith(env.HOME), k);
    assert.ok(fs.existsSync(path.join(env.HOME, '.gitconfig')) && fs.existsSync(env.TMPDIR));
  }));
  assert.deepStrictEqual(Object.keys(testEnv()).sort(), ['LANG', 'OLLAMA_URL', 'PATH']);
});

test('the covering-test runner and the acceptance command pass nothing else of the caller', () => {
  withCaller(() => {
    assert.strictEqual(childEnv('/no-such-sandbox').PROBE_SETTING, undefined);
    let seen = null;
    runAcceptanceCommand({ repoRoot: __dirname, command: 'true', exec: (file, args, opts) => { seen = opts.env; return ''; } });
    assert.ok(seen, 'the command was started with an environment of its own');
    assert.strictEqual(seen.PROBE_SETTING, undefined);
  });
});
