'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const childProcess = require('child_process');

const script = path.resolve(__dirname, '..', 'src', 'node-heartbeat.js');

// A loopback port nothing listens on: bind an ephemeral port, read it, close it.
function closedPort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

// Runs the heartbeat script with a temp token file, a temp pipeline dir and a closed wok port.
async function runScript(args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-heartbeat-exit-'));
  try {
    const tokenFile = path.join(dir, 'token');
    fs.writeFileSync(tokenFile, 'test-token\n');
    const port = await closedPort();
    const env = {
      PATH: process.env.PATH,
      HOME: dir,
      AGENT_MANAGER_NODE_ID: 'test-node',
      AGENT_MANAGER_NODE_URL: `http://127.0.0.1:${port}/heartbeat`,
      AGENT_MANAGER_NODE_TOKEN_FILE: tokenFile,
      AGENT_MANAGER_NODE_TIMEOUT_MS: '2000',
      AGENT_MANAGER_PIPELINE_DIR: path.join(dir, 'pipeline'),
    };
    return childProcess.spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8', timeout: 20000 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('without --require-reply an unreachable wok still exits 0', async () => {
  const r = await runScript([]);
  assert.strictEqual(r.status, 0, r.stderr);
});

test('with --require-reply an unreachable wok exits 1 with one stderr line', async () => {
  const r = await runScript(['--require-reply']);
  assert.strictEqual(r.status, 1, r.stderr);
  const lines = r.stderr.split('\n').filter((l) => l.trim() !== '');
  assert.strictEqual(lines.length, 1, r.stderr);
});
