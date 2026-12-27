'use strict';

// The heartbeat's exit code as a liveness signal (criteria of the "failed POST exits 0" task).
// Runs src/node-heartbeat.js as a child process against a closed loopback port: nothing reaches wok or any real intake.
// Every run gets its own temp HOME, pipeline dir and disabled-workers dir (AGENT_MANAGER_DISABLED_WORKERS_DIR), so the real pause markers are never touched.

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

// Runs the heartbeat with args. A global pause marker (source "operator", expiring in an hour) is seeded first;
// the run must leave its bytes exactly as they were, and must not create a node pause marker.
async function run(args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-heartbeat-require-reply-'));
  try {
    const tokenFile = path.join(dir, 'token');
    fs.writeFileSync(tokenFile, 'test-token\n');
    const switchDir = path.join(dir, 'disabled-workers');
    fs.mkdirSync(switchDir);
    const globalMarker = path.join(switchDir, '_pause-global');
    const nodeMarker = path.join(switchDir, '_pause-node');
    const seeded = JSON.stringify({
      scope: 'global',
      reason: 'test pause',
      source: 'operator',
      setAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
    }) + '\n';
    fs.writeFileSync(globalMarker, seeded);
    const port = await closedPort();
    const env = {
      PATH: process.env.PATH,
      HOME: dir,
      AGENT_MANAGER_NODE_ID: 'test-node',
      AGENT_MANAGER_NODE_URL: `http://127.0.0.1:${port}/heartbeat`,
      AGENT_MANAGER_NODE_TOKEN_FILE: tokenFile,
      AGENT_MANAGER_NODE_TIMEOUT_MS: '2000',
      AGENT_MANAGER_PIPELINE_DIR: path.join(dir, 'pipeline'),
      AGENT_MANAGER_DISABLED_WORKERS_DIR: switchDir,
    };
    const r = childProcess.spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8', timeout: 20000 });
    return {
      status: r.status,
      stderr: r.stderr,
      globalUnchanged: fs.readFileSync(globalMarker, 'utf8') === seeded,
      nodeMarkerCreated: fs.existsSync(nodeMarker),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('with --require-reply an unreachable wok exits 1 with exactly one stderr line', async () => {
  const r = await run(['--require-reply']);
  assert.strictEqual(r.status, 1, r.stderr);
  const lines = r.stderr.split('\n').filter((l) => l.trim() !== '');
  assert.strictEqual(lines.length, 1, r.stderr);
  assert.strictEqual(r.globalUnchanged, true, 'global pause marker changed');
  assert.strictEqual(r.nodeMarkerCreated, false, 'node pause marker was created');
});

test('without --require-reply an unreachable wok exits 0 and leaves the pause marker unchanged', async () => {
  const r = await run([]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.globalUnchanged, true, 'global pause marker changed');
  assert.strictEqual(r.nodeMarkerCreated, false, 'node pause marker was created');
});
