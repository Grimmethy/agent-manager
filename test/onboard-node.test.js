'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { onboardNode, main } = require('../src/onboard-node.js');

// A temp dir with a nodes config, a registry dir and a token path. Nothing here touches the real config or ssh.
function setup(overrides = {}, withEntry = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onboard-node-test-'));
  const tokenFile = path.join(dir, 'alpha.token');
  const configPath = path.join(dir, 'nodes-config.json');
  const nodes = withEntry
    ? { alpha: { stampedOnly: false, dispatch: 'http://localhost:3000', pipelineDirs: [dir], tokenFile, nodeHost: 'alpha-host', nodeTokenPath: '/home/u/.tok', lanes: ['a'], heartbeatTimeoutSec: 60, heartbeatIntervalSec: 10, ...overrides } }
    : {};
  fs.writeFileSync(configPath, JSON.stringify({ nodes }));
  const env = { AGENT_MANAGER_NODES_CONFIG: configPath, AGENT_MANAGER_NODES_DIR: path.join(dir, 'registry'), HOME: dir };
  return { dir, tokenFile, env };
}

function sinks() {
  const out = [];
  const err = [];
  return { out, err, stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => err.push(s) } };
}

function fakeSsh(calls, code = 0) {
  return async (args) => {
    calls.push(args);
    return { code, stderr: '' };
  };
}

test('no config entry: main returns 1, writes the exact stderr line, and never calls ssh', async () => {
  const t = setup({}, false);
  const s = sinks();
  const calls = [];
  const rc = await main(['ghost'], { env: t.env, stdout: s.stdout, stderr: s.stderr, sshRun: fakeSsh(calls), readRecord: () => ({}) });
  assert.strictEqual(rc, 1);
  assert.strictEqual(s.err.join(''), 'onboard: no node config entry for ghost\n');
  assert.strictEqual(calls.length, 0);
  assert.strictEqual(fs.existsSync(t.tokenFile), false);
});

test('token file: created with 64 hex characters at mode 0600, and a second run leaves it unchanged', async () => {
  const t = setup();
  const s = sinks();
  const calls = [];
  const deps = { env: t.env, stdout: s.stdout, stderr: s.stderr, sshRun: fakeSsh(calls), readRecord: () => ({ address: '10.0.0.5' }) };
  assert.strictEqual(await main(['alpha'], deps), 0);
  const token = fs.readFileSync(t.tokenFile, 'utf8');
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.strictEqual(fs.statSync(t.tokenFile).mode & 0o777, 0o600);
  assert.strictEqual(await main(['alpha'], deps), 0);
  assert.strictEqual(fs.readFileSync(t.tokenFile, 'utf8'), token);
});

test('ssh: remoteCmd is exact, token only on stdin, token absent from stdout and stderr', async () => {
  const t = setup();
  const s = sinks();
  const calls = [];
  assert.strictEqual(await main(['alpha'], { env: t.env, stdout: s.stdout, stderr: s.stderr, sshRun: fakeSsh(calls), readRecord: () => ({}) }), 0);
  const token = fs.readFileSync(t.tokenFile, 'utf8');
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].remoteCmd, 'umask 077; cat > /home/u/.tok');
  assert.strictEqual(calls[0].host, 'alpha-host');
  assert.strictEqual(calls[0].stdin, token);
  assert.ok(!calls[0].remoteCmd.includes(token));
  assert.ok(!s.out.join('').includes(token));
  assert.ok(!s.err.join('').includes(token));
});

for (const host of ['a;b', '-x', 'a b']) {
  test(`unsafe nodeHost ${JSON.stringify(host)} returns 1 and ssh is never called`, async () => {
    const t = setup({ nodeHost: host });
    const s = sinks();
    const calls = [];
    const rc = await onboardNode({ id: 'alpha', env: t.env, stdout: s.stdout, stderr: s.stderr, sshRun: fakeSsh(calls), readRecord: () => ({}) });
    assert.strictEqual(rc, 1);
    assert.strictEqual(calls.length, 0);
    assert.match(s.err.join(''), /refusing unsafe "nodeHost"/);
  });
}
