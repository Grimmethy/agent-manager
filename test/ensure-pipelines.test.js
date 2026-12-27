'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ensureProjectPipelines } = require('../src/ensure-pipelines.js');

// Stub repair script: mirrors the real script's contract (add missing 'adhoc', exit 1 on invalid JSON).
const STUB_SCRIPT = [
  '#!/usr/bin/env bash',
  'node -e \'const fs=require("fs");const f=process.argv[1];let c;try{c=JSON.parse(fs.readFileSync(f,"utf8"));}catch(e){console.error("invalid");process.exit(1);}if(!("adhoc" in c)){c.adhoc={workDirKind:"adhoc"};fs.writeFileSync(f,JSON.stringify(c,null,2)+"\\n");}\' "$1/task-domains.json"',
  ''
].join('\n');

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensure-pipelines-'));
  const script = path.join(root, 'stub-ensure.sh');
  fs.writeFileSync(script, STUB_SCRIPT, { mode: 0o755 });
  return { root, script };
}

function makeProject(root, name, json) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  if (json !== undefined) fs.writeFileSync(path.join(dir, 'task-domains.json'), json);
  return { name, pipelineDir: dir };
}

const COMPLETE = JSON.stringify({ default: {}, adhoc: {} }, null, 2) + '\n';

test('T1: existing dir with json lacking adhoc is added', () => {
  const { root, script } = setup();
  const project = makeProject(root, 'p1', JSON.stringify({ default: {} }));
  const { results } = ensureProjectPipelines({ projects: [project], scriptPath: script, fileFriction: () => {} });
  assert.equal(results[0].status, 'added');
  assert.ok(results[0].added.includes('adhoc'));
  const after = JSON.parse(fs.readFileSync(path.join(project.pipelineDir, 'task-domains.json'), 'utf8'));
  assert.ok('adhoc' in after);
});

test('T2: missing dir is no-folder and is not created', () => {
  const { root, script } = setup();
  const project = { name: 'p2', pipelineDir: path.join(root, 'absent') };
  const { results } = ensureProjectPipelines({ projects: [project], scriptPath: script, fileFriction: () => {} });
  assert.equal(results[0].status, 'no-folder');
  assert.equal(fs.existsSync(project.pipelineDir), false);
});

test('T3: invalid json is invalid, friction called once, bytes unchanged', () => {
  const { root, script } = setup();
  const bad = '{ not json';
  const project = makeProject(root, 'p3', bad);
  let calls = 0;
  const { results } = ensureProjectPipelines({
    projects: [project], scriptPath: script, fileFriction: () => { calls += 1; },
  });
  assert.equal(results[0].status, 'invalid');
  assert.equal(calls, 1);
  assert.equal(fs.readFileSync(path.join(project.pipelineDir, 'task-domains.json'), 'utf8'), bad);
});

test('T4: other exit code and missing script are failed with a message', () => {
  const { root, script } = setup();
  const failing = path.join(root, 'fail.sh');
  fs.writeFileSync(failing, '#!/usr/bin/env bash\nexit 2\n', { mode: 0o755 });
  const p = makeProject(root, 'p4a', COMPLETE);
  const q = makeProject(root, 'p4b', COMPLETE);
  const a = ensureProjectPipelines({ projects: [p], scriptPath: failing, fileFriction: () => {} }).results[0];
  assert.equal(a.status, 'failed');
  assert.ok(a.message && a.message.length > 0);
  const b = ensureProjectPipelines({ projects: [q], scriptPath: path.join(root, 'missing.sh'), fileFriction: () => {} }).results[0];
  assert.equal(b.status, 'failed');
  assert.ok(b.message && b.message.length > 0);
});

test('T5: invalid project does not stop the next project', () => {
  const { root, script } = setup();
  const bad = makeProject(root, 'p5a', '{ nope');
  const good = makeProject(root, 'p5b', COMPLETE);
  const { results } = ensureProjectPipelines({ projects: [bad, good], scriptPath: script, fileFriction: () => {} });
  assert.equal(results[0].status, 'invalid');
  assert.equal(results[1].status, 'ok');
});

test('T6: complete json is ok with nothing added', () => {
  const { root, script } = setup();
  const project = makeProject(root, 'p6', COMPLETE);
  const { results } = ensureProjectPipelines({ projects: [project], scriptPath: script, fileFriction: () => {} });
  assert.equal(results[0].status, 'ok');
  assert.deepEqual(results[0].added, []);
});

test('T7: fileFriction throwing yields failed and the loop continues', () => {
  const { root, script } = setup();
  const bad = makeProject(root, 'p7a', '{ nope');
  const good = makeProject(root, 'p7b', COMPLETE);
  const { results } = ensureProjectPipelines({
    projects: [bad, good], scriptPath: script, fileFriction: () => { throw new Error('friction down'); },
  });
  assert.equal(results[0].status, 'failed');
  assert.match(results[0].message, /friction down/);
  assert.equal(results[1].status, 'ok');
});
