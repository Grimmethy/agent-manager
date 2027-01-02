'use strict';
// Tests for scripts/publish-node-code.sh and its wiring in scripts/queue-watcher.sh.
// Everything runs in a temp tree with a stub src/live-checkout-sync.js: the real module, git remotes
// and the real checkout are never touched.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_SCRIPTS = __dirname;
const PUBLISH_SRC = path.join(REPO_SCRIPTS, 'publish-node-code.sh');

const STUB_SRC = `'use strict';
const fs = require('fs');
exports.publishFromSweep = async function (repoDir, pipelineDir) {
  fs.appendFileSync(process.env.STUB_CALL_LOG, JSON.stringify({ repoDir, pipelineDir }) + '\\n');
  const mode = process.env.STUB_MODE;
  if (mode === 'throw') throw new Error('stub boom\\nsecond line');
  if (mode === 'nothing') return { action: 'skipped', reason: 'no-change' };
  if (mode === 'blocked') return { action: 'blocked', reason: 'dirty-checkout' };
  if (mode === 'publish-error') return { action: 'publish-error', error: 'disk full' };
  return { action: 'publish', reason: 'stub-sha' };
};
`;

// Builds <tmp>/scripts/publish-node-code.sh and <tmp>/src/live-checkout-sync.js (the stub).
function makeTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-node-code-test-'));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.copyFileSync(PUBLISH_SRC, path.join(root, 'scripts', 'publish-node-code.sh'));
  fs.writeFileSync(path.join(root, 'src', 'live-checkout-sync.js'), STUB_SRC);
  const repoDir = path.join(root, 'repo');
  const pipelineDir = path.join(root, 'pipeline');
  fs.mkdirSync(repoDir);
  fs.mkdirSync(pipelineDir);
  return { root, repoDir, pipelineDir, callLog: path.join(root, 'calls.jsonl') };
}

function runScript(t, mode) {
  const env = {
    PATH: process.env.PATH,
    HOME: t.root,
    AGENT_MANAGER_REPO_ROOT: t.repoDir,
    AGENT_MANAGER_PIPELINE_DIR: t.pipelineDir,
    STUB_CALL_LOG: t.callLog,
    STUB_MODE: mode || 'publish',
  };
  return spawnSync('bash', [path.join(t.root, 'scripts', 'publish-node-code.sh')], { env, encoding: 'utf8' });
}

function readCalls(t) {
  if (!fs.existsSync(t.callLog)) return [];
  return fs.readFileSync(t.callLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function withTree(fn) {
  const t = makeTree();
  try { fn(t); } finally { fs.rmSync(t.root, { recursive: true, force: true }); }
}

test('calls publishFromSweep exactly once for the active project and prints the result line', () => {
  withTree((t) => {
    const r = runScript(t, 'publish');
    assert.equal(r.status, 0, r.stderr);
    const calls = readCalls(t);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].repoDir, t.repoDir);
    assert.equal(calls[0].pipelineDir, t.pipelineDir);
    assert.match(r.stdout, /^publish stub-sha$/m);
  });
});

test('a throwing publish prints the publish-error line and exits non-zero', () => {
  withTree((t) => {
    const r = runScript(t, 'throw');
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /^publish-error stub boom$/m);
  });
});

test('a throwing publish does not stop the calling shell from running the next line', () => {
  withTree((t) => {
    const script = path.join(t.root, 'scripts', 'publish-node-code.sh');
    const env = {
      PATH: process.env.PATH,
      HOME: t.root,
      AGENT_MANAGER_REPO_ROOT: t.repoDir,
      AGENT_MANAGER_PIPELINE_DIR: t.pipelineDir,
      STUB_CALL_LOG: t.callLog,
      STUB_MODE: 'throw',
    };
    const r = spawnSync('bash', ['-c', `bash "${script}" >/dev/null 2>&1; echo after-publish`], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /after-publish/);
  });
});

test('a nothing-to-publish result writes no audit line', () => {
  withTree((t) => {
    const r = runScript(t, 'nothing');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^skipped no-change$/m);
    const audit = fs.readdirSync(t.pipelineDir).filter((n) => n.endsWith('.audit.jsonl'));
    assert.deepEqual(audit, []);
  });
});

test('an action other than skipped or publish prints the action and exits non-zero', () => {
  withTree((t) => {
    const r = runScript(t, 'blocked');
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /^blocked dirty-checkout$/m);
  });
});

test('a publish-error result with no reason prints publish-error and the error and exits non-zero', () => {
  withTree((t) => {
    const r = runScript(t, 'publish-error');
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /^publish-error disk full$/m);
  });
});

test('queue-watcher.sh starts publish-node-code.sh through start_singleton_bg with a lock other than READMIT_SWEEPS_LOCK', () => {
  const watcher = fs.readFileSync(path.join(REPO_SCRIPTS, 'queue-watcher.sh'), 'utf8');
  const line = watcher.split('\n').find((l) => l.includes('start_singleton_bg') && l.includes('publish-node-code.sh'));
  assert.ok(line, 'no start_singleton_bg call for publish-node-code.sh');
  const m = line.match(/start_singleton_bg "\$(\w+)"/);
  assert.ok(m, 'lock argument is not a "$VAR" reference');
  const lockVar = m[1];
  assert.notEqual(lockVar, 'READMIT_SWEEPS_LOCK');
  assert.ok(new RegExp(`^${lockVar}=`, 'm').test(watcher), `${lockVar} is not defined`);
  assert.ok(watcher.includes('start_singleton_bg "$READMIT_SWEEPS_LOCK"'), 'readmit call missing');
});
