'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// FF-9: lane_take_review and cloud_take_review (scripts/agent-manager-common.sh) also run the review runner when the home review queue has nothing
// unclaimed but a pooled or premium project holds a review (the runner borrows a tick there). Behavioural: sources the real common script with a FAKE runner
// and a `node` shim first on PATH that answers the review-unclaimed check and the project list; no model and no real runner is started.
// Run: node --test scripts/lane-take-review-other-project.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const COMMON = path.join(__dirname, 'agent-manager-common.sh');

function run(fn, id, { homeReview = false, unclaimed = false, otherReview = false, env: extraEnv = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-take-review-other-'));
  const pipe = path.join(root, 'pipe');
  const other = path.join(root, 'other');
  fs.mkdirSync(path.join(pipe, 'queue', 'review'), { recursive: true });
  fs.mkdirSync(path.join(pipe, 'instances'), { recursive: true });
  fs.mkdirSync(path.join(other, 'queue', 'review'), { recursive: true });
  if (homeReview) fs.writeFileSync(path.join(pipe, 'queue', 'review', 'h1.json'), '{"id":"h1"}');
  if (otherReview) fs.writeFileSync(path.join(other, 'queue', 'review', 'o1.json'), '{"id":"o1"}');
  const list = path.join(root, 'projects.txt');
  fs.writeFileSync(list, `${pipe}\n${other}\n`);
  const fakePool = path.join(root, 'fake-pool.js');
  fs.writeFileSync(fakePool, '');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'node'), [
    '#!/bin/bash',
    'case "$1" in',
    `  *review-unclaimed.js) exit ${unclaimed ? 0 : 1} ;;`,
    `  *fake-pool.js) cat "${list}"; exit 0 ;;`,
    'esac',
    'exit 1',
    '',
  ].join('\n'), { mode: 0o755 });
  const log = path.join(root, 'runner.log');
  const runner = path.join(root, 'fake-runner.sh');
  fs.writeFileSync(runner, `#!/bin/bash\necho "$*" >> "${log}"\nexit 10\n`, { mode: 0o755 });
  const script = [
    `source "${COMMON}"`,
    'write_heartbeat_file() { :; }',
    `${fn} ${id}; echo "rc=$?"`,
  ].join('\n');
  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: path.join(root, 'home'),
    PIPELINE_DIR: pipe, QUEUE_DIR: path.join(pipe, 'queue'), INSTANCES_DIR: path.join(pipe, 'instances'),
    AGENT_MANAGER_LANE_DOES_REVIEW: 'true', AGENT_MANAGER_LANE_REVIEW_RUNNER: runner, AGENT_MANAGER_CLOUD_REVIEW_RUNNER: runner,
    AGENT_MANAGER_POOL_PROJECTS_JS: fakePool,
    ...extraEnv,
  };
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env, timeout: 10000 });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
  const rc = (/rc=(\d+)/.exec(r.stdout || '') || [])[1];
  return { rc, calls, out: `${r.stdout}\n${r.stderr}` };
}

const CASES = [['lane_take_review', 'worker-tuner', 'reviewer-tuner'], ['cloud_take_review', 'worker-cloud', 'reviewer-cloud']];

for (const [fn, id, reviewer] of CASES) {
  test(`${fn}: empty home queue, another project holds a review -> runs the runner`, { timeout: 15000 }, () => {
    const r = run(fn, id, { otherReview: true });
    assert.equal(r.rc, '0', r.out);
    assert.deepEqual(r.calls, [`${reviewer} --once`]);
  });

  test(`${fn}: nothing at home and in no other project -> 1, no runner`, { timeout: 15000 }, () => {
    const r = run(fn, id, {});
    assert.equal(r.rc, '1', r.out);
    assert.deepEqual(r.calls, []);
  });

  test(`${fn}: an unclaimed home review still runs the runner`, { timeout: 15000 }, () => {
    const r = run(fn, id, { homeReview: true, unclaimed: true });
    assert.equal(r.rc, '0', r.out);
    assert.deepEqual(r.calls, [`${reviewer} --once`]);
  });

  test(`${fn}: only claimed home reviews and nothing elsewhere -> 1, no runner`, { timeout: 15000 }, () => {
    const r = run(fn, id, { homeReview: true, unclaimed: false });
    assert.equal(r.rc, '1', r.out);
    assert.deepEqual(r.calls, []);
  });
}

test('lane_take_review: pin-only and script lanes skip the runner even when another project waits', { timeout: 15000 }, () => {
  for (const env of [{ LOCAL_WORKER_PIN_ONLY: '1' }, { AGENT_MANAGER_LANE_PROVIDER: 'script' }]) {
    const r = run('lane_take_review', 'worker-tuner', { otherReview: true, env });
    assert.equal(r.rc, '1', r.out);
    assert.deepEqual(r.calls, []);
  }
});

test('cloud_take_review: a lane with reviews:false skips the runner even when another project waits', { timeout: 15000 }, () => {
  const r = run('cloud_take_review', 'worker-cloud', { otherReview: true, env: { LANE_RULES_CLOUD_REVIEWS: 'false' } });
  assert.equal(r.rc, '1', r.out);
  assert.deepEqual(r.calls, []);
});

test('lane_take_review: the review switch off skips the runner even when another project waits', { timeout: 15000 }, () => {
  const r = run('lane_take_review', 'worker-tuner', { otherReview: true, env: { AGENT_MANAGER_LANE_DOES_REVIEW: 'false' } });
  assert.equal(r.rc, '1', r.out);
  assert.deepEqual(r.calls, []);
});
