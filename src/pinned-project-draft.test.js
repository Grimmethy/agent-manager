'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// pinned-project-draft.js: the exact argv that drafts a pinned task in the pin's own project. Run: node --test src/pinned-project-draft.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { draftArgv } = require('./pinned-project-draft.js');

const PIPELINE_DIR = '/lane/own/pipeline';
const INSTANCES = '/lane/own/instances';
const PIN = { pipelineDir: '/other/project/pipeline' };

test('stubbed: a pin in another project builds the exact env argv and spawns --env-args with the expected args', () => {
  const calls = [];
  const spawn = (file, args) => { calls.push([file, args]); return { status: 0, stdout: 'FOO=1\nBAR=2\n', stderr: '' }; };
  const argv = draftArgv(PIN, 'worker-1', PIPELINE_DIR, INSTANCES, spawn);
  assert.deepEqual(argv, ['env', 'FOO=1', 'BAR=2', 'bash', 'scripts/local-worker.sh', 'worker-1', '--once']);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [process.execPath, ['src/pool-projects.js', '--env-args', PIN.pipelineDir, INSTANCES]]);
});

test('stubbed: a pin in the lane own project returns null and never spawns', () => {
  const spawn = () => { throw new Error('spawn must not run'); };
  assert.equal(draftArgv({ pipelineDir: PIPELINE_DIR }, 'worker-1', PIPELINE_DIR, INSTANCES, spawn), null);
  assert.equal(draftArgv(null, 'worker-1', PIPELINE_DIR, INSTANCES, spawn), null);
});

test('stubbed: a failed --env-args spawn throws and the message carries its stderr', () => {
  const spawn = () => ({ status: 1, stdout: '', stderr: "pool-projects: no pool project '/other/project/pipeline'" });
  assert.throws(
    () => draftArgv(PIN, 'worker-1', PIPELINE_DIR, INSTANCES, spawn),
    /no pool project/,
  );
});

test('unstubbed: the real --env-args CLI resolves a temp registered pipeline and draftArgv returns the exact argv', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-draft-'));
  try {
    const pkg = path.join(root, 'pkg');
    fs.mkdirSync(path.join(pkg, 'src'), { recursive: true });
    fs.mkdirSync(path.join(pkg, 'src', 'lib'), { recursive: true });
    for (const f of ['pool-projects.js', 'hub-prerequisites.js', 'queue-cache.js', 'dependency-release.js', 'silent-noop.js']) {
      fs.copyFileSync(path.join(__dirname, f), path.join(pkg, 'src', f));
    }
    fs.copyFileSync(path.join(__dirname, 'lib', 'shared-branch.js'), path.join(pkg, 'src', 'lib', 'shared-branch.js'));
    const pinPipeline = path.join(root, 'pin-pipeline');
    const pinRepo = path.join(root, 'pin-repo');
    fs.mkdirSync(path.join(pinPipeline, 'queue'), { recursive: true });
    fs.mkdirSync(pinRepo, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'projects.json'), JSON.stringify([{
      repoRoot: pinRepo,
      pipelineDir: pinPipeline,
      domainsPath: path.join(pinPipeline, 'task-domains.json'),
      label: 'pin',
    }]));
    const lanePipeline = path.join(root, 'lane-pipeline');
    const instances = path.join(root, 'instances');
    const cache = path.join(root, 'cache');
    fs.mkdirSync(cache);
    const env = {
      ...process.env,
      AGENT_MANAGER_PIPELINE_DIR: lanePipeline,
      AGENT_MANAGER_POOL_STATE_PATH: path.join(root, 'pool-state.json'),
      AGENT_MANAGER_QUEUE_CACHE_DIR: cache,
    };
    const spawn = (file, args) => {
      const r = spawnSync(file, args, { cwd: pkg, encoding: 'utf8', env });
      return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
    };
    const argv = draftArgv({ pipelineDir: pinPipeline }, 'worker-1', lanePipeline, instances, spawn);
    assert.equal(argv[0], 'env');
    assert.ok(argv.includes(`AGENT_MANAGER_INSTANCES_DIR=${instances}`));
    assert.deepEqual(argv.slice(-4), ['bash', 'scripts/local-worker.sh', 'worker-1', '--once']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stubbed: a same-project pin written with a trailing slash still returns null and never spawns', () => {
  const spawn = () => { throw new Error('spawn must not run'); };
  assert.equal(draftArgv({ pipelineDir: `${PIPELINE_DIR}/` }, 'worker-1', PIPELINE_DIR, INSTANCES, spawn), null);
});

test('stubbed: a cross-project argv always ends with --once for the lane', () => {
  const spawn = () => ({ status: 0, stdout: 'FOO=1\n', stderr: '' });
  const argv = draftArgv(PIN, 'worker-2', PIPELINE_DIR, INSTANCES, spawn);
  assert.deepEqual(argv.slice(-4), ['bash', 'scripts/local-worker.sh', 'worker-2', '--once']);
});
