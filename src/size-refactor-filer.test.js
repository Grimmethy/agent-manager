'use strict';

// Tests for src/size-refactor-filer.js: decide() groups by file and dedupes;
// fileRefactorTasks() honours dry-run and maxNew and reports errors without throwing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { decide, fileRefactorTasks, OPEN_STATES } = require('./size-refactor-filer.js');

// ---------- decide() ----------

test('decide: groups a file offender and a function offender under the same file', () => {
  const offenders = {
    files: { 'src/big.js': 600 },
    functions: { 'src/big.js::buildThing': 150 },
  };
  const tasks = decide(offenders, []);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].file, 'src/big.js');
  assert.match(tasks[0].marker, /\[size-refactor:src\/big\.js\]/);
  assert.match(tasks[0].title, /^Refactor src\/big\.js:/);
  assert.ok(tasks[0].rawText.includes('WHY'));
  assert.ok(tasks[0].rawText.includes('WANTED'));
  assert.ok(tasks[0].rawText.includes('ACCEPTANCE'));
  assert.ok(tasks[0].rawText.includes('600 lines'));
  assert.ok(tasks[0].rawText.includes('150 lines'));
});

test('decide: one task per file when multiple files are over-cap', () => {
  const offenders = {
    files: { 'src/a.js': 600, 'src/b.js': 700 },
    functions: {},
  };
  const tasks = decide(offenders, []);
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].file, 'src/a.js');
  assert.equal(tasks[1].file, 'src/b.js');
});

test('decide: dedupes when an open task already has the marker in its title', () => {
  const offenders = { files: { 'src/big.js': 600 }, functions: {} };
  const openTasks = [
    { title: 'Refactor src/big.js: something [size-refactor:src/big.js]', state: 'pending', promptContext: {} },
  ];
  const tasks = decide(offenders, openTasks);
  assert.equal(tasks.length, 0);
});

test('decide: dedupes when an open task has the marker in rawText', () => {
  const offenders = { files: { 'src/big.js': 600 }, functions: {} };
  const openTasks = [
    { title: 'Some other task', state: 'approved', promptContext: { rawText: 'blah [size-refactor:src/big.js] blah' } },
  ];
  const tasks = decide(offenders, openTasks);
  assert.equal(tasks.length, 0);
});

test('decide: does not dedup across states that are not open', () => {
  const offenders = { files: { 'src/big.js': 600 }, functions: {} };
  const openTasks = [
    { title: 'Refactor src/big.js: [size-refactor:src/big.js]', state: 'done', promptContext: {} },
  ];
  const tasks = decide(offenders, openTasks);
  assert.equal(tasks.length, 1);
});

test('decide: dedupes in every open state', () => {
  const offenders = { files: { 'src/big.js': 600 }, functions: {} };
  for (const state of OPEN_STATES) {
    const openTasks = [
      { title: 'Refactor src/big.js: [size-refactor:src/big.js]', state, promptContext: {} },
    ];
    const tasks = decide(offenders, openTasks);
    assert.equal(tasks.length, 0, `expected dedup in state ${state}`);
  }
});

test('decide: builds rawText with counts for functions', () => {
  const offenders = {
    files: {},
    functions: { 'src/fn.js::bigFn': 150 },
  };
  const tasks = decide(offenders, []);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].file, 'src/fn.js');
  assert.ok(tasks[0].rawText.includes('150 lines'));
  assert.ok(tasks[0].rawText.includes('function src/fn.js::bigFn'));
});

// ---------- fileRefactorTasks() ----------

test('fileRefactorTasks: dry-run files nothing and returns what it would file', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'refactor-filer-'));
  const pipelineDir = path.join(tmpDir, 'pipeline');
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'adhoc'), { recursive: true });

  const offenders = { files: { 'src/big.js': 600 }, functions: {} };
  const result = await fileRefactorTasks({ offenders, pipelineDir, dryRun: true });

  assert.deepEqual(result.errors, []);
  assert.equal(result.mode, 'dry-run');
  assert.equal(result.wouldFile.length, 1);
  assert.equal(result.wouldFile[0].file, 'src/big.js');
  assert.equal(result.filed.length, 0);
  assert.equal(result.skipped.length, 0);

  // No task file was written.
  const adhocFiles = fs.readdirSync(path.join(pipelineDir, 'queue', 'adhoc'));
  assert.equal(adhocFiles.length, 0);
});

test('fileRefactorTasks: honours maxNew', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'refactor-filer-'));
  const pipelineDir = path.join(tmpDir, 'pipeline');
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'adhoc'), { recursive: true });

  const offenders = {
    files: { 'src/a.js': 600, 'src/b.js': 700, 'src/c.js': 800 },
    functions: {},
  };
  const result = await fileRefactorTasks({ offenders, pipelineDir, dryRun: true, maxNew: 2 });

  assert.equal(result.wouldFile.length, 2);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].file, 'src/c.js');
});

test('fileRefactorTasks: reports an injected queue error without throwing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'refactor-filer-'));
  const pipelineDir = path.join(tmpDir, 'pipeline');
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'adhoc'), { recursive: true });

  // Inject a broken queue directory: write a corrupt JSON file that queueAdhocTask
  // will try to read as task-domains.json.
  const domainsPath = path.join(pipelineDir, 'task-domains.json');
  fs.writeFileSync(domainsPath, 'not json');

  // Point getConfig at our fake pipeline.
  const origPipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR;
  process.env.AGENT_MANAGER_PIPELINE_DIR = pipelineDir;
  const origDomainsPath = process.env.AGENT_MANAGER_DOMAINS_PATH;
  process.env.AGENT_MANAGER_DOMAINS_PATH = domainsPath;
  const origSizeRefactor = process.env.AGENT_MANAGER_SIZE_REFACTOR;
  process.env.AGENT_MANAGER_SIZE_REFACTOR = 'on';

  try {
    const offenders = { files: { 'src/big.js': 600 }, functions: {} };
    const result = await fileRefactorTasks({ offenders, pipelineDir, dryRun: false });

    assert.ok(result.errors.length > 0, 'expected at least one error, got: ' + JSON.stringify(result));
    assert.ok(result.errors[0].error, 'expected an error message');
  } finally {
    if (origPipelineDir === undefined) delete process.env.AGENT_MANAGER_PIPELINE_DIR;
    else process.env.AGENT_MANAGER_PIPELINE_DIR = origPipelineDir;
    if (origDomainsPath === undefined) delete process.env.AGENT_MANAGER_DOMAINS_PATH;
    else process.env.AGENT_MANAGER_DOMAINS_PATH = origDomainsPath;
    if (origSizeRefactor === undefined) delete process.env.AGENT_MANAGER_SIZE_REFACTOR;
    else process.env.AGENT_MANAGER_SIZE_REFACTOR = origSizeRefactor;
  }
});

test('fileRefactorTasks: never throws on a missing pipeline dir', async () => {
  const offenders = { files: { 'src/big.js': 600 }, functions: {} };
  const result = await fileRefactorTasks({ offenders, pipelineDir: '/nonexistent/path/that/cannot/exist', dryRun: true });
  assert.ok(Array.isArray(result.filed));
  assert.ok(Array.isArray(result.errors));
});
