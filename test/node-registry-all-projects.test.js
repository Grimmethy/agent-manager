'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createServer } = require('../src/node-registry-server.js');
const { registerNode } = require('../src/node-registry.js');
const { resolveNodePipelineDirs } = require('../src/node-pipeline-dirs.js');

function scratch() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-all-projects-'));
  const registryPath = path.join(root, 'projects.json');
  const entries = [];
  const add = (label) => {
    const repoRoot = path.join(root, label);
    const pipelineDir = path.join(root, `${label}-pipeline`);
    fs.mkdirSync(path.join(pipelineDir, 'queue'), { recursive: true });
    fs.mkdirSync(repoRoot, { recursive: true });
    entries.push({ label, repoRoot, pipelineDir });
    fs.writeFileSync(registryPath, JSON.stringify(entries));
    return { repoRoot, pipelineDir };
  };
  return { root, registryPath, add };
}

function post(server, url, body, token) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: '127.0.0.1',
      port: server.address().port,
      path: url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
    };
    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        } catch (e) {
          resolve({ status: res.statusCode, body: data });
        }
      });
    });
    req.on('error', reject);
    req.write(JSON.stringify(body));
    req.end();
  });
}

test('the registry offers a stamped task from every registered project when no pipeline list is set', async (t) => {
  const s = scratch();
  const a = s.add('project-a');
  const b = s.add('project-b');
  const c = s.add('project-c');

  // No AGENT_MANAGER_NODE_PIPELINE_DIRS set: should default to all
  const env = { AGENT_MANAGER_PROJECTS_PATH: s.registryPath };
  const resolved = resolveNodePipelineDirs({ env, registryPath: s.registryPath });
  assert.deepEqual(resolved.sort(), [a.pipelineDir, b.pipelineDir, c.pipelineDir].sort());

  // Register a node (unique id per test to avoid token reuse)
  const { token } = registerNode({ id: 'test-node-1', address: '127.0.0.1' }, env);

  // Track which pipelineDirs the claim function receives
  let claimedPipelineDirs = null;
  const fakeClaim = ({ pipelineDirs, ...rest }) => {
    claimedPipelineDirs = [...pipelineDirs];
    // Return a fake task from the first pipeline
    return {
      task: { id: 'task-1', pipelineDir: pipelineDirs[0] },
      lease: { taskId: 'task-1', state: 'lent', expiresAt: new Date(Date.now() + 60000).toISOString() },
      repo: pipelineDirs[0],
    };
  };

  const server = createServer({
    env,
    claimNext: fakeClaim,
    pipelineDirs: () => resolveNodePipelineDirs({ env, registryPath: s.registryPath }),
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();

  try {
    // Send a claim request
    const res = await post(server, '/claim', { id: 'test-node-1' }, token);
    assert.strictEqual(res.status, 200);
    assert.ok(res.body.ok);
    assert.ok(res.body.task);

    // Verify the claim function received all 3 pipeline dirs
    assert.deepEqual(claimedPipelineDirs.sort(), [a.pipelineDir, b.pipelineDir, c.pipelineDir].sort());
  } finally {
    server.close();
  }
});

test('the registry respects the deny list when no pipeline list is set', async (t) => {
  const s = scratch();
  const a = s.add('project-a');
  const b = s.add('project-b');
  const c = s.add('project-c');

  // Deny project-b
  const env = {
    AGENT_MANAGER_PROJECTS_PATH: s.registryPath,
    AGENT_MANAGER_NODE_PIPELINE_DENY: 'project-b',
  };
  const resolved = resolveNodePipelineDirs({ env, registryPath: s.registryPath });
  assert.deepEqual(resolved.sort(), [a.pipelineDir, c.pipelineDir].sort());

  const { token } = registerNode({ id: 'test-node-2', address: '127.0.0.1' }, env);

  let claimedPipelineDirs = null;
  const fakeClaim = ({ pipelineDirs }) => {
    claimedPipelineDirs = [...pipelineDirs];
    return {
      task: { id: 'task-1', pipelineDir: pipelineDirs[0] },
      lease: { taskId: 'task-1', state: 'lent', expiresAt: new Date(Date.now() + 60000).toISOString() },
      repo: pipelineDirs[0],
    };
  };

  const server = createServer({
    env,
    claimNext: fakeClaim,
    pipelineDirs: () => resolveNodePipelineDirs({ env, registryPath: s.registryPath }),
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();

  try {
    const res = await post(server, '/claim', { id: 'test-node-2' }, token);
    assert.strictEqual(res.status, 200);
    assert.deepEqual(claimedPipelineDirs.sort(), [a.pipelineDir, c.pipelineDir].sort());
  } finally {
    server.close();
  }
});
