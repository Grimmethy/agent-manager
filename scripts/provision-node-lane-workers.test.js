'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// Escalation lanes (owner 2026-12-09): scripts/provision-node.sh writes one am-node-worker-<name>.service per cloud lane in the node's lanes.json, and each runs
// scripts/node-lane-worker.sh <lane id>, which starts scripts/local-worker.sh with that lane's own environment (src/lanes.js --env), as scripts/launch.sh does on wok.
// Every test uses temp dirs and the real scripts; the worker test swaps in a stand-in local-worker.sh that only records what it was given. No network.
// Run: node --test scripts/provision-node-lane-workers.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PROVISION = path.join(__dirname, 'provision-node.sh');
const WRAPPER = path.join(__dirname, 'node-lane-worker.sh');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'provision-lane-workers-'));
test.after(() => { fs.rmSync(root, { recursive: true, force: true }); });

function provisionWith(name, lanes) {
  const dir = path.join(root, name);
  const t = { home: path.join(dir, 'home'), pipe: path.join(dir, 'pipe'), repo: path.join(dir, 'repo'), units: path.join(dir, 'units') };
  fs.mkdirSync(t.home, { recursive: true });
  fs.mkdirSync(t.pipe, { recursive: true });
  if (lanes) fs.writeFileSync(path.join(t.pipe, 'lanes.json'), JSON.stringify(lanes));
  t.run = () => spawnSync('bash', [PROVISION, 'grimm', t.pipe, t.repo, t.units], {
    encoding: 'utf8', timeout: 60000, env: { PATH: process.env.PATH, HOME: t.home, SKIP_HEARTBEAT_WAIT: '1' },
  });
  t.first = t.run();
  return t;
}

const LANES = [
  { gpu: 'cloud', provider: 'cloud', ollamaUrl: 'http://127.0.0.1:7450', model: 'claude-haiku-5-5', enabled: true },
  { gpu: 'cloud4', provider: 'cloud', ollamaUrl: 'http://127.0.0.1:7453', model: 'claude-haiku-5-5', enabled: false },
  { id: 'worker-esc', gpu: 'cloud9', provider: 'cloud', ollamaUrl: 'http://127.0.0.1:7459', model: 'claude-haiku-5-5', enabled: true },
  { gpu: 'rx580', ollamaUrl: 'http://127.0.0.1:11434', model: 'qwen', enabled: true },
];

test('one worker unit per cloud lane (disabled entries and an explicit id included), none for a local-model lane, nothing enabled', () => {
  const t = provisionWith('three', LANES);
  assert.equal(t.first.status, 0, t.first.stderr);
  const workers = fs.readdirSync(t.units).filter((f) => f.startsWith('am-node-worker-')).sort();
  assert.deepEqual(workers, ['am-node-worker-cloud.service', 'am-node-worker-cloud4.service', 'am-node-worker-esc.service']);
  assert.equal(fs.readdirSync(t.units).some((f) => f.endsWith('.wants')), false, 'nothing is enabled');
  const u = fs.readFileSync(path.join(t.units, 'am-node-worker-esc.service'), 'utf8').split('\n');
  assert.ok(u.includes(`ExecStart=/bin/bash ${t.repo}/scripts/node-lane-worker.sh worker-esc`), u.join('\n'));
  assert.ok(u.includes(`WorkingDirectory=${t.repo}`));
  assert.ok(u.includes(`EnvironmentFile=${t.pipe}/node.env`));
  for (const line of ['Restart=on-failure', 'RestartPreventExitStatus=78', 'WantedBy=default.target']) assert.ok(u.includes(line), line);
  assert.match(t.first.stdout, /wrote {3}.*am-node-worker-cloud4\.service/);
});

test('a fresh node gets the unit for the cloud lane provision writes; a second run keeps an edited worker unit byte for byte', () => {
  const t = provisionWith('fresh', null);
  assert.equal(t.first.status, 0, t.first.stderr);
  const file = path.join(t.units, 'am-node-worker-cloud.service');
  assert.ok(fs.existsSync(file));
  fs.writeFileSync(file, '# edited by the owner\n');
  const again = t.run();
  assert.equal(again.status, 0, again.stderr);
  assert.equal(fs.readFileSync(file, 'utf8'), '# edited by the owner\n');
  assert.match(again.stdout, /kept {4}.*am-node-worker-cloud\.service/);
});

// A copy of the wrapper beside a stand-in local-worker.sh; src/ is the real one (src/lanes.js, src/node-loaded-sha.js).
function wrapperWorld() {
  const dir = fs.mkdtempSync(path.join(root, 'wrapper-'));
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.copyFileSync(WRAPPER, path.join(dir, 'scripts', 'node-lane-worker.sh'));
  fs.writeFileSync(path.join(dir, 'scripts', 'local-worker.sh'), '#!/usr/bin/env bash\nprintf "%s|%s|%s\\n" "$1" "$OLLAMA_URL" "$LOCAL_MODEL" > "$OUT"\n');
  fs.symlinkSync(path.join(__dirname, '..', 'src'), path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'lanes.json'), JSON.stringify(LANES));
  const run = (lane) => spawnSync('bash', [path.join(dir, 'scripts', 'node-lane-worker.sh'), ...(lane ? [lane] : [])], {
    encoding: 'utf8', timeout: 30000,
    env: { PATH: process.env.PATH, HOME: dir, AGENT_MANAGER_LANES_PATH: path.join(dir, 'lanes.json'), AGENT_MANAGER_INSTANCES_DIR: path.join(dir, 'instances'), OUT: path.join(dir, 'out') },
  });
  return { dir, run, out: () => (fs.existsSync(path.join(dir, 'out')) ? fs.readFileSync(path.join(dir, 'out'), 'utf8') : null) };
}

test('the wrapper starts local-worker.sh for that lane with the lane\'s own environment', () => {
  const w = wrapperWorld();
  const r = w.run('worker-esc');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(w.out(), 'worker-esc|http://127.0.0.1:7459|claude-haiku-5-5\n');
});

test('a lane the registry does not list (disabled or unknown) exits 78 with the reason and starts no worker; a bad id exits 2', () => {
  const w = wrapperWorld();
  for (const lane of ['worker-cloud4', 'worker-nope']) {
    const r = w.run(lane);
    assert.equal(r.status, 78, `${lane}: ${r.stderr}`);
    assert.match(r.stderr, new RegExp(`${lane} is not a lane of this node; set "enabled": true`));
  }
  assert.equal(w.run('rm -rf').status, 2);
  assert.equal(w.run().status, 2);
  assert.equal(w.out(), null, 'no worker ran');
});

test('the wrapper gives MODEL_URL the launch.sh default, so the real orc-common.sh that local-worker.sh sources does not exit 64 under a unit; a set MODEL_URL is kept', () => {
  const w = wrapperWorld();
  fs.copyFileSync(path.join(__dirname, 'orc-common.sh'), path.join(w.dir, 'scripts', 'orc-common.sh'));
  fs.writeFileSync(path.join(w.dir, 'scripts', 'local-worker.sh'), '#!/usr/bin/env bash\nSCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"\nsource "$SCRIPT_DIR/orc-common.sh"\nprintf "%s|%s\\n" "$1" "$MODEL_URL" > "$OUT"\n');
  const r = w.run('worker-esc');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(w.out(), `worker-esc|${w.dir}/scripts/../model.example\n`);
  const kept = spawnSync('bash', [path.join(w.dir, 'scripts', 'node-lane-worker.sh'), 'worker-esc'], {
    encoding: 'utf8', timeout: 30000,
    env: { PATH: process.env.PATH, HOME: w.dir, AGENT_MANAGER_LANES_PATH: path.join(w.dir, 'lanes.json'), AGENT_MANAGER_INSTANCES_DIR: path.join(w.dir, 'instances'), OUT: path.join(w.dir, 'out'), MODEL_URL: 'http://model.test' },
  });
  assert.equal(kept.status, 0, kept.stderr);
  assert.equal(w.out(), 'worker-esc|http://model.test\n');
});
