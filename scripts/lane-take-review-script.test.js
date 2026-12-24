'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// lane_take_review (scripts/agent-manager-common.sh) never starts a reviewer from a script lane (AGENT_MANAGER_LANE_PROVIDER=script, set by src/lanes.js for
// provider 'script'): such a lane's OLLAMA_URL is the GPU broker / dashboard, so the reviewer it started 404'd on every vote and blocked the task (2026-12-19).
// Behavioural: sources the real common script, with a FAKE runner (AGENT_MANAGER_LANE_REVIEW_RUNNER) that logs its call and OLLAMA_URL, and a `node` shim first on
// PATH (so the review-unclaimed check answers 'yes'); no model and no real runner is ever started.
// Run: node --test scripts/lane-take-review-script.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const COMMON = path.join(__dirname, 'agent-manager-common.sh');

function run(extraEnv) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-take-review-script-'));
  const pipe = path.join(root, 'pipe');
  fs.mkdirSync(path.join(pipe, 'queue', 'review'), { recursive: true });
  fs.mkdirSync(path.join(pipe, 'instances'), { recursive: true });
  fs.writeFileSync(path.join(pipe, 'queue', 'review', 'r1.json'), '{"id":"r1"}');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'node'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });   // review-unclaimed.js: "an unclaimed item exists"
  const log = path.join(root, 'runner.log');
  const runner = path.join(root, 'fake-runner.sh');
  fs.writeFileSync(runner, `#!/bin/bash\necho "$* OLLAMA_URL=\${OLLAMA_URL:-}" >> "${log}"\nexit 10\n`, { mode: 0o755 });
  const script = [
    `source "${COMMON}"`,
    'write_heartbeat_file() { :; }',   // keep the test off the heartbeat writer
    'lane_take_review worker-tuner; echo "rc=$?"',
  ].join('\n');
  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: path.join(root, 'home'),
    PIPELINE_DIR: pipe, QUEUE_DIR: path.join(pipe, 'queue'), INSTANCES_DIR: path.join(pipe, 'instances'),
    AGENT_MANAGER_LANE_DOES_REVIEW: 'true', AGENT_MANAGER_LANE_REVIEW_RUNNER: runner, OLLAMA_URL: 'http://127.0.0.1:7449',
    ...extraEnv,
  };
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env, timeout: 10000 });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
  const rc = (/rc=(\d+)/.exec(r.stdout || '') || [])[1];
  return { rc, calls, out: `${r.stdout}\n${r.stderr}` };
}

test('a script lane (AGENT_MANAGER_LANE_PROVIDER=script) does not start a reviewer with its own OLLAMA_URL, even with the review switch on', { timeout: 15000 }, () => {
  const r = run({ AGENT_MANAGER_LANE_PROVIDER: 'script' });
  assert.equal(r.rc, '1', r.out);
  assert.deepEqual(r.calls, [], 'the runner was never started');
});

test('control: the same lane without the script provider does start the reviewer (so the test above is not vacuous)', { timeout: 15000 }, () => {
  const r = run({});
  assert.equal(r.rc, '0', r.out);
  assert.equal(r.calls.length, 1, r.out);
  assert.match(r.calls[0], /^reviewer-tuner --once OLLAMA_URL=http:\/\/127\.0\.0\.1:7449$/);
});
