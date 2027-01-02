'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'task-record.js');
const MARKER = 'RECORD-BODY-MARKER-4471';
const NL = String.fromCharCode(10);

// Builds a temp root with a fixture projects.json and one record under queue/pending/. Nothing real is touched.
function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-record-test-'));
  const pipelineDir = path.join(root, 'pipeline');
  const stageDir = path.join(pipelineDir, 'queue', 'pending');
  fs.mkdirSync(stageDir, { recursive: true });
  const id = 'HUB-FIXTURE-0001';
  const recordPath = path.join(stageDir, `${id}.json`);
  fs.writeFileSync(recordPath, JSON.stringify({ id, note: MARKER }));
  const registry = path.join(root, 'projects.json');
  fs.writeFileSync(registry, JSON.stringify([{ repoRoot: path.join(root, 'repo'), pipelineDir }]));
  return { root, id, registry, recordPath };
}

function runLookup(args, registry) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_MANAGER_PROJECTS_PATH: registry },
  });
}

test('found task exits 0 and prints only the path and stage', () => {
  const f = makeFixture();
  try {
    const r = runLookup([f.id], f.registry);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, f.recordPath + NL + 'pending' + NL);
    assert.ok(!r.stdout.includes(MARKER));
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('unknown task exits 1', () => {
  const f = makeFixture();
  try {
    const r = runLookup(['HUB-NOT-THERE-9999'], f.registry);
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.stdout, '');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('missing registry exits 2', () => {
  const f = makeFixture();
  try {
    const r = runLookup([f.id], path.join(f.root, 'no-such-projects.json'));
    assert.equal(r.status, 2, r.stderr);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
