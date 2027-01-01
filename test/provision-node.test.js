'use strict';
// Runs scripts/provision-node.sh in a sandbox: every path is a temp dir, systemctl is a recording stub on PATH,
// and the heartbeat wait is skipped. Never touches the real ~/.config/systemd/user.
const { test, after } = require('node:test');

// Every sandbox root is removed when this file finishes, so no temp dir or HOME is left behind.
const createdRoots = [];
after(() => { for (const d of createdRoots) fs.rmSync(d, { recursive: true, force: true }); });
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(PACKAGE_ROOT, 'scripts', 'provision-node.sh');
const GIT_ID = ['-c', 'user.name=test', '-c', 'user.email=test@example.com'];

function git(args, cwd) {
  const r = spawnSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

// Builds a sandbox: a node repo with one commit on master, optionally with an origin pointing at a bare repo.
function sandbox({ withOrigin }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pn-test-'));
  createdRoots.push(root);
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  const pipeline = path.join(root, 'pipeline');
  const unitDir = path.join(root, 'units');
  const nodesDir = path.join(root, 'nodes');
  const stubDir = path.join(root, 'stubs');
  const systemctlLog = path.join(root, 'systemctl.log');
  for (const d of [home, repo, nodesDir, stubDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), 'node repo\n');
  git(['init', '-q', '-b', 'master'], repo);
  git(['add', '.'], repo);
  git(['commit', '-q', '-m', 'init'], repo);
  if (withOrigin) {
    const bare = path.join(root, 'origin.git');
    git(['init', '-q', '--bare', bare], root);
    git(['remote', 'add', 'origin', bare], repo);
    git(['push', '-q', 'origin', 'master'], repo);
  }
  // Recording systemctl stub: any call (enable, start, --now ...) is logged; the script must make none.
  const stub = path.join(stubDir, 'systemctl');
  fs.writeFileSync(stub, `#!/bin/sh\necho "$@" >> '${systemctlLog}'\n`, { mode: 0o755 });
  return { root, home, repo, pipeline, unitDir, nodesDir, stubDir, systemctlLog };
}

function runScript(sb, extraEnv = {}) {
  const nodeDir = path.dirname(process.execPath);
  const env = {
    PATH: `${sb.stubDir}:${nodeDir}:/usr/local/bin:/usr/bin:/bin`,
    HOME: sb.home,
    AGENT_MANAGER_NODES_DIR: sb.nodesDir,
    SKIP_HEARTBEAT_WAIT: '1',
    ...extraEnv,
  };
  return spawnSync('bash', [SCRIPT, 'grimm', sb.pipeline, sb.repo, sb.unitDir], { env, encoding: 'utf8' });
}

function systemctlCalls(sb) {
  return fs.existsSync(sb.systemctlLog) ? fs.readFileSync(sb.systemctlLog, 'utf8').trim() : '';
}

test('lanes are written as valid entries with enabled: false', () => {
  const sb = sandbox({ withOrigin: true });
  const r = runScript(sb);
  assert.equal(r.status, 0, r.stderr);
  const lanes = JSON.parse(fs.readFileSync(path.join(sb.pipeline, 'lanes.json'), 'utf8'));
  assert.ok(Array.isArray(lanes));
  assert.equal(lanes.length, 1);
  for (const lane of lanes) assert.equal(lane.enabled, false);
});

test('no units are enabled or started (only written)', () => {
  const sb = sandbox({ withOrigin: true });
  const r = runScript(sb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(systemctlCalls(sb), '', 'systemctl must not be called');
  const units = fs.readdirSync(sb.unitDir).filter((f) => f.startsWith('am-node-'));
  assert.ok(units.includes('am-node-pull.service'));
  assert.ok(units.includes('am-node-send.path'));
});

test('the mirror is set up from origin and recorded in node.env', () => {
  const sb = sandbox({ withOrigin: true });
  const r = runScript(sb);
  assert.equal(r.status, 0, r.stderr);
  const mirror = `${sb.repo}.mirror.git`;
  assert.equal(git(['rev-parse', '--is-bare-repository'], mirror).trim(), 'true');
  assert.ok(git(['for-each-ref', 'refs/heads/master'], mirror).includes('refs/heads/master'));
  const nodeEnv = fs.readFileSync(path.join(sb.pipeline, 'node.env'), 'utf8');
  assert.ok(nodeEnv.split('\n').includes(`AGENT_MANAGER_NODE_MIRROR=${mirror}`), nodeEnv);
});

test('the sudo commands are printed to stdout', () => {
  const sb = sandbox({ withOrigin: true });
  const r = runScript(sb);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /sudo useradd --system/);
  assert.match(r.stdout, /sudo chown -R /);
  assert.match(r.stdout, /sudo chmod -R u\+rwX,go-rwx /);
});

test('the script never runs sudo itself (only prints it)', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.equal(src.split('\n').filter((l) => /^\s*sudo /.test(l)).length, 0);
});

test('a missing origin with no source env var exits non-zero and creates no mirror', () => {
  const sb = sandbox({ withOrigin: false });
  const r = runScript(sb);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no origin/);
  assert.equal(fs.existsSync(`${sb.repo}.mirror.git`), false);
});

test('AGENT_MANAGER_NODE_MIRROR_SOURCE is used when the repo has no origin', () => {
  const sb = sandbox({ withOrigin: true });
  const origin = path.join(sb.root, 'origin.git');
  // Drop the origin so the fallback source is the only route.
  git(['remote', 'remove', 'origin'], sb.repo);
  const r = runScript(sb, { AGENT_MANAGER_NODE_MIRROR_SOURCE: origin });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(git(['rev-parse', '--is-bare-repository'], `${sb.repo}.mirror.git`).trim(), 'true');
});

// Runs the script with exactly these arguments (no defaults added), so usage and validation refusals can be asserted.
function runArgs(sb, args) {
  const nodeDir = path.dirname(process.execPath);
  const env = {
    PATH: `${sb.stubDir}:${nodeDir}:/usr/local/bin:/usr/bin:/bin`,
    HOME: sb.home,
    AGENT_MANAGER_NODES_DIR: sb.nodesDir,
    SKIP_HEARTBEAT_WAIT: '1',
  };
  return spawnSync('bash', [SCRIPT, ...args], { env, encoding: 'utf8', cwd: sb.root });
}

function assertRefusedWithNothingCreated(sb, r) {
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /provision-node:/);
  assert.equal(fs.existsSync(sb.pipeline), false, 'pipeline dir was created');
  assert.equal(fs.existsSync(sb.unitDir), false, 'unit dir was created');
}

test('the node id wok is refused with exit 2 and nothing is created', () => {
  const sb = sandbox({ withOrigin: true });
  assertRefusedWithNothingCreated(sb, runArgs(sb, ['wok', sb.pipeline, sb.repo, sb.unitDir]));
});

test('a node id with uppercase, a leading dash, or over 31 characters is refused with exit 2', () => {
  for (const id of ['Grimm', '-grimm', 'a'.repeat(32)]) {
    const sb = sandbox({ withOrigin: true });
    assertRefusedWithNothingCreated(sb, runArgs(sb, [id, sb.pipeline, sb.repo, sb.unitDir]));
  }
});

test('a relative directory is refused with exit 2 and nothing is created', () => {
  const sb = sandbox({ withOrigin: true });
  assertRefusedWithNothingCreated(sb, runArgs(sb, ['grimm', 'pipeline', sb.repo, sb.unitDir]));
});

test('a directory with a space is refused with exit 2 and nothing is created', () => {
  const sb = sandbox({ withOrigin: true });
  const spaced = path.join(sb.root, 'my pipeline');
  assertRefusedWithNothingCreated(sb, runArgs(sb, ['grimm', spaced, sb.repo, sb.unitDir]));
  assert.equal(fs.existsSync(spaced), false);
});

test('a missing argument or an extra one is refused with exit 2 and nothing is created', () => {
  const sb = sandbox({ withOrigin: true });
  assertRefusedWithNothingCreated(sb, runArgs(sb, ['grimm']));
  const sb2 = sandbox({ withOrigin: true });
  assertRefusedWithNothingCreated(sb2, runArgs(sb2, ['grimm', sb2.pipeline, sb2.repo, sb2.unitDir, 'extra']));
});

test('existing lanes.json and unit files are kept byte-for-byte', () => {
  const sb = sandbox({ withOrigin: true });
  fs.mkdirSync(sb.pipeline, { recursive: true });
  fs.mkdirSync(sb.unitDir, { recursive: true });
  const lanesSentinel = '[]\n';
  const unitSentinel = '# hand-written unit, keep me\n';
  fs.writeFileSync(path.join(sb.pipeline, 'lanes.json'), lanesSentinel);
  fs.writeFileSync(path.join(sb.unitDir, 'am-node-pull.service'), unitSentinel);
  const r = runScript(sb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(sb.pipeline, 'lanes.json'), 'utf8'), lanesSentinel);
  assert.equal(fs.readFileSync(path.join(sb.unitDir, 'am-node-pull.service'), 'utf8'), unitSentinel);
});

test('a readable token file in HOME fails the low-trust check with exit 3 and names the file', () => {
  const sb = sandbox({ withOrigin: true });
  fs.writeFileSync(path.join(sb.home, 'leaked.token'), 'owner-secret\n');
  const r = runScript(sb);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stderr, /low-trust check/);
  assert.match(r.stderr + r.stdout, /leaked\.token/);
});
