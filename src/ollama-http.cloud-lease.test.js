'use strict';

// A Claude model has no local GPU: its HTTP call must not queue in the GPU arbiter (2026-12-21: all cloud lanes ran one call at a time).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-lease-'));
process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
process.env.AGENT_MANAGER_INSTANCES_DIR = path.join(dir, 'instances');
delete process.env.AGENT_MANAGER_GPU_CLASS;
delete process.env.AGENT_MANAGER_PRIORITY_HOLDER;

const { postJson, postJsonStream } = require('./ollama-http.js');

// The ticket count of every queue (one per endpoint) as the server sees it while the request is in flight.
function ticketsHeld() {
  const instances = path.join(dir, 'instances');
  let queues;
  try { queues = fs.readdirSync(instances).filter((n) => n.startsWith('.gpu-tickets')); } catch { return 0; }
  return queues.reduce((n, q) => n + fs.readdirSync(path.join(instances, q)).filter((f) => f.endsWith('.json')).length, 0);
}

async function seenBy(send, model) {
  let held = null;
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => { held = ticketsHeld(); res.end('{"done":true}\n'); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    await send(`http://127.0.0.1:${server.address().port}/api/chat`, { model });
  } finally {
    server.close();
  }
  return held;
}

const plain = (url, body) => postJson(url, body, 5000);
const stream = (url, body) => postJsonStream(url, body, 5000, undefined, () => {});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

for (const [name, send] of [['postJson', plain], ['postJsonStream', stream]]) {
  test(`${name}: a Claude model takes no GPU ticket`, async () => {
    assert.equal(await seenBy(send, 'claude-haiku-5-5'), 0);
    assert.equal(await seenBy(send, 'claude:sonnet'), 0);
  });
  test(`${name}: a local model still takes one`, async () => {
    assert.equal(await seenBy(send, 'ornith:35b'), 1);
    assert.equal(await seenBy(send, 'not-claude-local'), 1);
    assert.equal(await seenBy(send, undefined), 1);
  });
}
