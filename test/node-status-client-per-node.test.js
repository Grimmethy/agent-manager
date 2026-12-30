'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { makeAskNode } = require('../src/node-status-client.js');

// Loopback fake registry on an ephemeral port. Records each Authorization header it receives.
function startFakeRegistry() {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, tasks: { 'T-1': 'in-progress' } }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port }));
  });
}

test('configured node sends its own token from its tokenFile', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nsc-per-node-'));
  try {
    const perNodeFile = path.join(dir, 'node-a.token');
    const sharedFile = path.join(dir, 'shared.token');
    const cfgFile = path.join(dir, 'nodes.json');
    fs.writeFileSync(perNodeFile, 'per-node-token\n');
    fs.writeFileSync(sharedFile, 'shared-token\n');
    fs.writeFileSync(cfgFile, JSON.stringify({
      nodes: { 'node-a': { stampedOnly: false, dispatch: 'http://127.0.0.1', pipelineDirs: [], tokenFile: perNodeFile, heartbeatTimeoutSec: 90, heartbeatIntervalSec: 5 } },
    }));
    const { server, seen, port } = await startFakeRegistry();
    try {
      const env = {
        AGENT_MANAGER_INTAKE_PORT: String(port),
        AGENT_MANAGER_LENDER_TOKEN_FILE: sharedFile,
        NODES_CONFIG_FILE: cfgFile,
      };
      const askNode = makeAskNode({ env, readRegistry: () => ({ 'node-a': { address: '127.0.0.1' } }) });
      const answer = await askNode('node-a', 'T-1');
      assert.equal(answer, 'in-progress');
      assert.deepEqual(seen, ['Bearer per-node-token']);
    } finally {
      server.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unconfigured node sends the shared token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nsc-shared-'));
  try {
    const perNodeFile = path.join(dir, 'other.token');
    const sharedFile = path.join(dir, 'shared.token');
    const cfgFile = path.join(dir, 'nodes.json');
    fs.writeFileSync(perNodeFile, 'other-token\n');
    fs.writeFileSync(sharedFile, 'shared-token\n');
    fs.writeFileSync(cfgFile, JSON.stringify({
      nodes: { 'other-node': { stampedOnly: false, dispatch: 'http://127.0.0.1', pipelineDirs: [], tokenFile: perNodeFile } },
    }));
    const { server, seen, port } = await startFakeRegistry();
    try {
      const env = {
        AGENT_MANAGER_INTAKE_PORT: String(port),
        AGENT_MANAGER_LENDER_TOKEN_FILE: sharedFile,
        NODES_CONFIG_FILE: cfgFile,
      };
      const askNode = makeAskNode({ env, readRegistry: () => ({ 'node-a': { address: '127.0.0.1' } }) });
      const answer = await askNode('node-a', 'T-1');
      assert.equal(answer, 'in-progress');
      assert.deepEqual(seen, ['Bearer shared-token']);
    } finally {
      server.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
