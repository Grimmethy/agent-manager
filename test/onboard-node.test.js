'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { onboardNode, main } = require('../src/onboard-node.js');
const { readNodeRecord } = require('../src/node-registry.js');

const REMOTE_TOKEN_PATH = '/home/u/.tok';

// A temp dir with a nodes config, a registry dir, a wok-side token path and a local stand-in for the remote token file.
// Nothing here touches the real config or ssh.
function setup(overrides = {}, withEntry = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onboard-node-test-'));
  const tokenFile = path.join(dir, 'alpha.token');
  const remoteFile = path.join(dir, 'remote.tok');
  const configPath = path.join(dir, 'nodes-config.json');
  const nodes = withEntry
    ? { alpha: { stampedOnly: false, dispatch: 'http://localhost:3000', pipelineDirs: [dir], tokenFile, nodeHost: 'alpha-host', nodeTokenPath: REMOTE_TOKEN_PATH, lanes: ['a'], heartbeatTimeoutSec: 60, heartbeatIntervalSec: 10, ...overrides } }
    : {};
  fs.writeFileSync(configPath, JSON.stringify({ nodes }));
  const env = { AGENT_MANAGER_NODES_CONFIG: configPath, AGENT_MANAGER_NODES_DIR: path.join(dir, 'registry'), HOME: dir };
  return { dir, tokenFile, remoteFile, env };
}

function sinks() {
  const out = [];
  const err = [];
  return { out, err, stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => err.push(s) } };
}

// Fake ssh: records the call, then runs the remote command with sh -c, mapping the remote token path into the temp dir.
function localSsh(t, calls) {
  return async (args) => {
    calls.push(args);
    const cmd = args.remoteCmd.split(REMOTE_TOKEN_PATH).join(t.remoteFile);
    const r = spawnSync('sh', ['-c', cmd], { input: args.stdin });
    return { code: r.status, stderr: String(r.stderr || '') };
  };
}

// A wok that has seen the node: lastSeen is after the injected start time (now() returns 1000).
const seenRecord = () => ({ address: '10.0.0.5:7000', lastSeen: 2000 });
const noSleep = async () => {};

function deps(t, s, calls, extra = {}) {
  return {
    env: t.env,
    stdout: s.stdout,
    stderr: s.stderr,
    sshRun: localSsh(t, calls),
    readRecord: seenRecord,
    now: () => 1000,
    sleep: noSleep,
    ...extra,
  };
}

test('no config entry: main returns 1, writes the exact stderr line, and never calls ssh', async () => {
  const t = setup({}, false);
  const s = sinks();
  const calls = [];
  const rc = await main(['ghost'], deps(t, s, calls));
  assert.strictEqual(rc, 1);
  assert.strictEqual(s.err.join(''), 'onboard: no node config entry for ghost\n');
  assert.strictEqual(calls.length, 0);
  assert.strictEqual(fs.existsSync(t.tokenFile), false);
});

test('(e) main with an unknown id returns 1 and stderr names the id', async () => {
  const t = setup();
  const s = sinks();
  const calls = [];
  const rc = await main(['unknown'], deps(t, s, calls));
  assert.strictEqual(rc, 1);
  assert.match(s.err.join(''), /onboard: no node config entry for unknown/);
  assert.strictEqual(calls.length, 0);
});

test('token file: created with 64 hex characters at mode 0600, and a second run leaves it unchanged', async () => {
  const t = setup();
  const s = sinks();
  const calls = [];
  const d = deps(t, s, calls);
  assert.strictEqual(await main(['alpha'], d), 0);
  const token = fs.readFileSync(t.tokenFile, 'utf8');
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.strictEqual(fs.statSync(t.tokenFile).mode & 0o777, 0o600);
  assert.strictEqual(await main(['alpha'], d), 0);
  assert.strictEqual(fs.readFileSync(t.tokenFile, 'utf8'), token);
});

test('ssh: remoteCmd is exact, token only on stdin, token absent from stdout and stderr', async () => {
  const t = setup();
  const s = sinks();
  const calls = [];
  assert.strictEqual(await main(['alpha'], deps(t, s, calls)), 0);
  const token = fs.readFileSync(t.tokenFile, 'utf8');
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].remoteCmd, 'umask 077; cat > /home/u/.tok');
  assert.strictEqual(calls[0].host, 'alpha-host');
  assert.strictEqual(calls[0].stdin, token);
  assert.ok(!calls[0].remoteCmd.includes(token));
  assert.ok(!s.out.join('').includes(token));
  assert.ok(!s.err.join('').includes(token));
});

test('(a) re-registering keeps the pre-seeded address 10.0.0.5:7000', async () => {
  const t = setup();
  const registry = path.join(t.dir, 'registry');
  fs.mkdirSync(registry, { recursive: true });
  fs.writeFileSync(path.join(registry, 'nodes.json'), JSON.stringify({ alpha: { address: '10.0.0.5:7000', lastSeen: 1 } }));
  const s = sinks();
  const calls = [];
  assert.strictEqual(await main(['alpha'], deps(t, s, calls)), 0);
  assert.strictEqual(readNodeRecord('alpha', t.env).address, '10.0.0.5:7000');
});

(function tokenNeverInOutput() {
  test('(b) the token string appears in neither captured stdout nor stderr', async () => {
    const t = setup();
    const s = sinks();
    const calls = [];
    assert.strictEqual(await main(['alpha'], deps(t, s, calls)), 0);
    const token = fs.readFileSync(t.tokenFile, 'utf8');
    assert.ok(!s.out.join('').includes(token));
    assert.ok(!s.err.join('').includes(token));
  });
})();

test('(c) unreachable wok: heartbeat wait fails after N attempts, returns 1, stdout empty', async () => {
  const t = setup({ heartbeatTimeoutSec: 3, heartbeatIntervalSec: 1 });
  const s = sinks();
  const calls = [];
  let reads = 0;
  let sleeps = 0;
  const rc = await main(['alpha'], deps(t, s, calls, {
    readRecord: () => {
      reads += 1;
      return Promise.reject(new Error('wok unreachable'));
    },
    sleep: async () => { sleeps += 1; },
  }));
  const N = 3;
  assert.strictEqual(rc, 1);
  assert.match(s.err.join(''), /heartbeat not seen for alpha after 3 attempts/);
  assert.strictEqual(reads, N);
  assert.strictEqual(sleeps, N);
  assert.strictEqual(s.out.join(''), '');
});

test('(d) the wok-side token file and the mapped remote file are both mode 0600', async () => {
  const t = setup();
  const s = sinks();
  const calls = [];
  assert.strictEqual(await main(['alpha'], deps(t, s, calls)), 0);
  assert.strictEqual(fs.statSync(t.tokenFile).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(t.remoteFile).mode & 0o777, 0o600);
  assert.strictEqual(fs.readFileSync(t.remoteFile, 'utf8'), fs.readFileSync(t.tokenFile, 'utf8'));
});

for (const host of ['a;b', '-x', 'a b']) {
  test(`unsafe nodeHost ${JSON.stringify(host)} returns 1 and ssh is never called`, async () => {
    const t = setup({ nodeHost: host });
    const s = sinks();
    const calls = [];
    const rc = await onboardNode({ id: 'alpha', ...deps(t, s, calls) });
    assert.strictEqual(rc, 1);
    assert.strictEqual(calls.length, 0);
    assert.match(s.err.join(''), /refusing unsafe "nodeHost"/);
  });
}
