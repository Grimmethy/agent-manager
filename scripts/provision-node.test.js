'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// scripts/provision-node.test.js tests the GPU detection, lane selection, registration, and heartbeat wait of scripts/provision-node.sh.
// Run: node --test scripts/provision-node.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'provision-node.sh');

function tmp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'provision-node-test-'));
  return { root, pipe: path.join(root, 'pipe'), repo: path.join(root, 'repo'), home: path.join(root, 'home') };
}

// Create a fake GPU query script that returns the specified VRAM in MiB.
function createFakeGpuScript(vramMib) {
  return `#!/usr/bin/env bash\necho "${vramMib}"\n`;
}

// Create fake nvidia-smi and rocm-smi scripts in a temp directory.
// If vramMib is null, creates failing stubs so command -v finds them but they return nothing.
function setupFakeGpus(tmpDir, vramMib = null) {
  const gpuBin = path.join(tmpDir, 'gpu-bin');
  fs.mkdirSync(gpuBin, { recursive: true });
  
  if (vramMib !== null) {
    // Create nvidia-smi that returns the specified VRAM
    fs.writeFileSync(path.join(gpuBin, 'nvidia-smi'), createFakeGpuScript(vramMib));
    fs.chmodSync(path.join(gpuBin, 'nvidia-smi'), 0o755);
  } else {
    // Create fake nvidia-smi and rocm-smi that exist but return nothing
    // This ensures command -v finds them but gpu_total_mib falls through to return 1
    fs.writeFileSync(path.join(gpuBin, 'nvidia-smi'), '#!/usr/bin/env bash\necho ""\nexit 0\n');
    fs.chmodSync(path.join(gpuBin, 'nvidia-smi'), 0o755);
    fs.writeFileSync(path.join(gpuBin, 'rocm-smi'), '#!/usr/bin/env bash\necho ""\nexit 0\n');
    fs.chmodSync(path.join(gpuBin, 'rocm-smi'), 0o755);
  }
  
  return gpuBin;
}

// Run provision-node.sh with the specified environment.
function provision(args, env = {}) {
  const defaultEnv = {
    PATH: process.env.PATH,
    HOME: env.HOME || '/tmp',
  };
  return spawnSync('bash', [SCRIPT, ...args], { 
    encoding: 'utf8', 
    timeout: 60000, 
    env: { ...defaultEnv, ...env } 
  });
}

test('24 GB card (24576 MiB) gets drafter plus reviewer lanes', () => {
  const t = tmp();
  const gpuBin = setupFakeGpus(t.root, 24576);
  
  // Skip heartbeat wait for this test (testing GPU detection, not heartbeat)
  const r = provision(['test-node', t.pipe, t.repo], {
    PATH: `${gpuBin}:${process.env.PATH}`,
    HOME: t.home,
    SKIP_HEARTBEAT_WAIT: '1',
  });
  
  assert.equal(r.status, 0, r.stderr);
  
  // Check the registry entry has the correct lanes
  const nodesDir = path.join(t.home, '.local', 'state', 'agent-manager', 'nodes');
  const nodesJson = path.join(nodesDir, 'nodes.json');
  assert.ok(fs.existsSync(nodesJson), 'nodes.json should exist');
  
  const nodes = JSON.parse(fs.readFileSync(nodesJson, 'utf8'));
  assert.ok(nodes['test-node'], 'node should be registered');
  
  const lanes = nodes['test-node'].lanes;
  assert.ok(Array.isArray(lanes), 'lanes should be an array');
  assert.equal(lanes.length, 2, 'should have two lanes');
  assert.ok(lanes.includes('ornith:35b-drafter'), 'should include drafter lane');
  assert.ok(lanes.includes('ornith:35b-reviewer'), 'should include reviewer lane');
});

test('23.5 GiB card gets one ornith lane', () => {
  const t = tmp();
  // 23.5 GiB = 24064 MiB (approximate)
  const gpuBin = setupFakeGpus(t.root, 24064);
  
  // Skip heartbeat wait for this test (testing GPU detection, not heartbeat)
  const r = provision(['test-node', t.pipe, t.repo], {
    PATH: `${gpuBin}:${process.env.PATH}`,
    HOME: t.home,
    SKIP_HEARTBEAT_WAIT: '1',
  });
  
  assert.equal(r.status, 0, r.stderr);
  
  const nodesDir = path.join(t.home, '.local', 'state', 'agent-manager', 'nodes');
  const nodesJson = path.join(nodesDir, 'nodes.json');
  assert.ok(fs.existsSync(nodesJson), 'nodes.json should exist');
  
  const nodes = JSON.parse(fs.readFileSync(nodesJson, 'utf8'));
  const lanes = nodes['test-node'].lanes;
  assert.ok(Array.isArray(lanes), 'lanes should be an array');
  assert.equal(lanes.length, 1, 'should have one lane');
  assert.ok(lanes.includes('ornith:35b-drafter'), 'should include drafter lane');
});

test('no GPU (nvidia-smi and rocm-smi both unavailable) gets Haiku lanes only', () => {
  const t = tmp();
  // Create gpu-bin with fake nvidia-smi and rocm-smi that exist but return nothing
  const gpuBin = setupFakeGpus(t.root, null);
  
  // Skip heartbeat wait for this test (testing GPU detection, not heartbeat)
  const r = provision(['test-node', t.pipe, t.repo], {
    PATH: `${gpuBin}:${process.env.PATH}`,
    HOME: t.home,
    SKIP_HEARTBEAT_WAIT: '1',
  });
  
  assert.equal(r.status, 0, r.stderr);
  
  const nodesDir = path.join(t.home, '.local', 'state', 'agent-manager', 'nodes');
  const nodesJson = path.join(nodesDir, 'nodes.json');
  assert.ok(fs.existsSync(nodesJson), 'nodes.json should exist');
  
  const nodes = JSON.parse(fs.readFileSync(nodesJson, 'utf8'));
  const lanes = nodes['test-node'].lanes;
  assert.ok(Array.isArray(lanes), 'lanes should be an array');
  assert.equal(lanes.length, 1, 'should have one lane');
  assert.ok(lanes.includes('haiku-cloud'), 'should include haiku-cloud lane');
});

test('mirror: creates the bare origin and prints the push step', () => {
  const t = tmp();
  const gpuBin = setupFakeGpus(t.root, null);
  const r = provision(['test-node', t.pipe, t.repo, path.join(t.root, 'units')], {
    PATH: `${gpuBin}:${process.env.PATH}`,
    HOME: t.home,
    SKIP_HEARTBEAT_WAIT: '1',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(t.pipe, 'origin.git', 'HEAD')), 'bare origin should exist');
  assert.match(r.stdout, /bare origin/);
  assert.match(r.stdout, /git -C <clone-dir> push origin master/);
});

test('sudo: prints the chown and chmod lines for the node user and runs no sudo', () => {
  const t = tmp();
  const gpuBin = setupFakeGpus(t.root, null);
  const sudoLog = path.join(t.root, 'sudo.log');
  fs.writeFileSync(path.join(gpuBin, 'sudo'), `#!/usr/bin/env bash\necho "$@" >> ${sudoLog}\n`);
  fs.chmodSync(path.join(gpuBin, 'sudo'), 0o755);
  const r = provision(['test-node', t.pipe, t.repo, path.join(t.root, 'units')], {
    PATH: `${gpuBin}:${process.env.PATH}`,
    HOME: t.home,
    SKIP_HEARTBEAT_WAIT: '1',
    AGENT_MANAGER_NODE_USER: 'bob',
  });
  assert.equal(r.status, 0, r.stderr);
  const mirror = path.join(t.pipe, 'origin.git');
  assert.ok(r.stdout.includes(`sudo chown -R bob ${mirror}`), 'chown line printed');
  assert.ok(r.stdout.includes(`sudo chmod -R u+rwX,go-rwx ${mirror}`), 'chmod line printed');
  assert.equal(fs.existsSync(sudoLog), false, 'sudo must not be run');
});

test('lanes: every lane in the written lanes.json is disabled', () => {
  const t = tmp();
  const gpuBin = setupFakeGpus(t.root, 24576);
  const r = provision(['test-node', t.pipe, t.repo, path.join(t.root, 'units')], {
    PATH: `${gpuBin}:${process.env.PATH}`,
    HOME: t.home,
    SKIP_HEARTBEAT_WAIT: '1',
  });
  assert.equal(r.status, 0, r.stderr);
  const lanes = JSON.parse(fs.readFileSync(path.join(t.pipe, 'lanes.json'), 'utf8'));
  assert.ok(lanes.length >= 1, 'at least one lane');
  for (const l of lanes) assert.equal(l.enabled, false, `lane ${l.id} must be disabled`);
});

test('systemd: writes unit files but enables or starts none', () => {
  const t = tmp();
  const gpuBin = setupFakeGpus(t.root, null);
  const sysLog = path.join(t.root, 'systemctl.log');
  fs.writeFileSync(path.join(gpuBin, 'systemctl'), `#!/usr/bin/env bash\necho "$@" >> ${sysLog}\n`);
  fs.chmodSync(path.join(gpuBin, 'systemctl'), 0o755);
  const unitDir = path.join(t.root, 'units');
  const r = provision(['test-node', t.pipe, t.repo, unitDir], {
    PATH: `${gpuBin}:${process.env.PATH}`,
    HOME: t.home,
    SKIP_HEARTBEAT_WAIT: '1',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(unitDir, 'am-node-pull.service')), 'unit file written');
  assert.equal(fs.existsSync(sysLog), false, 'systemctl must not be run');
});

test('no first heartbeat exits non-zero with message naming node and timeout', () => {
  const t = tmp();
  const gpuBin = setupFakeGpus(t.root, 24576);
  
  // Create a heartbeat script that always fails
  const heartbeatScript = path.join(t.root, 'fake-heartbeat.sh');
  fs.writeFileSync(heartbeatScript, '#!/usr/bin/env bash\nexit 1\n');
  fs.chmodSync(heartbeatScript, 0o755);
  
  const r = provision(['test-node', t.pipe, t.repo], {
    PATH: `${gpuBin}:${process.env.PATH}`,
    HOME: t.home,
    AGENT_MANAGER_NODE_START_TIMEOUT_SEC: '1',
    NODE_HEARTBEAT_SCRIPT: heartbeatScript,
  });
  
  assert.notEqual(r.status, 0, 'should exit non-zero');
  assert.match(r.stderr, /did not send a heartbeat/, 'should mention heartbeat failure');
  assert.match(r.stderr, /test-node/, 'should name the node');
  assert.match(r.stderr, /1 seconds/, 'should mention the timeout');
});
