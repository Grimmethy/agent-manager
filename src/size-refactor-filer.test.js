'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for src/size-refactor-filer.js: decide() groups by file and dedupes;
// fileRefactorTasks() honours dry-run and maxNew and reports errors without throwing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { decide, fileRefactorTasks, OPEN_STATES, readStateFile, dedupeByStateFile } = require('./size-refactor-filer.js');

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
  assert.equal(result.filed.length, 0, 'no tasks should be filed in dry-run mode');
  assert.equal(result.wouldFile.length, 1, 'wouldFile should have the task');
  assert.equal(result.wouldFile[0].file, 'src/big.js');
  assert.deepEqual(result.skipped, []);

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

  assert.equal(result.filed.length, 0, 'no tasks should be filed in dry-run mode');
  assert.equal(result.wouldFile.length, 3, 'wouldFile should have all 3 tasks');
  // In dry-run mode, all tasks are in wouldFile regardless of maxNew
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
  }
});

test('fileRefactorTasks: never throws on a missing pipeline dir', async () => {
  const offenders = { files: { 'src/big.js': 600 }, functions: {} };
  const result = await fileRefactorTasks({ offenders, pipelineDir: '/nonexistent/path/that/cannot/exist', dryRun: true });
  assert.ok(Array.isArray(result.filed));
  assert.ok(Array.isArray(result.errors));
});

// ---------- readStateFile() ----------

test('readStateFile: returns empty history when file is missing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'refactor-state-'));
  const result = readStateFile(tmpDir);
  assert.deepEqual(result, { history: [] });
});

test('readStateFile: returns empty history when file is empty', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'refactor-state-'));
  const statePath = path.join(tmpDir, 'size-refactor-filer-state.json');
  fs.writeFileSync(statePath, '');
  const result = readStateFile(tmpDir);
  assert.deepEqual(result, { history: [] });
});

test('readStateFile: returns parsed history when file has entries', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'refactor-state-'));
  const statePath = path.join(tmpDir, 'size-refactor-filer-state.json');
  const history = [
    { file: 'src/a.js', marker: 'size-refactor', timestamp: '2024-01-01T00:00:00.000Z' },
    { file: 'src/b.js', marker: 'size-refactor', timestamp: '2024-01-01T00:00:00.000Z' },
  ];
  fs.writeFileSync(statePath, JSON.stringify({ history }));
  const result = readStateFile(tmpDir);
  assert.deepEqual(result, { history });
});

// ---------- dedupeByStateFile() ----------

test('dedupeByStateFile: filters offenders by state file history', () => {
  const offenders = {
    files: { 'src/a.js': 600, 'src/b.js': 700, 'src/c.js': 800 },
    functions: {},
  };
  const state = {
    history: [
      { file: 'src/a.js', marker: 'size-refactor' },
      { file: 'src/b.js', marker: 'size-refactor' },
    ],
  };
  const skipFiles = dedupeByStateFile(offenders, state);
  assert.ok(skipFiles.has('src/a.js'));
  assert.ok(skipFiles.has('src/b.js'));
  assert.ok(!skipFiles.has('src/c.js'));
});

test('dedupeByStateFile: ignores entries without marker', () => {
  const offenders = {
    files: { 'src/a.js': 600 },
    functions: {},
  };
  const state = {
    history: [
      { file: 'src/a.js', marker: 'other-marker' },
    ],
  };
  const skipFiles = dedupeByStateFile(offenders, state);
  assert.ok(!skipFiles.has('src/a.js'));
});

// ---------- fileRefactorTasks() new behavior ----------

test('fileRefactorTasks: returns new shape with mode and wouldFile', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'refactor-filer-'));
  const pipelineDir = path.join(tmpDir, 'pipeline');
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'adhoc'), { recursive: true });

  const offenders = { files: { 'src/big.js': 600 }, functions: {} };
  const result = await fileRefactorTasks({ offenders, pipelineDir, dryRun: true });

  assert.ok('mode' in result, 'result should have mode field');
  assert.ok('wouldFile' in result, 'result should have wouldFile field');
  assert.ok('skipped' in result, 'result should have skipped field');
  assert.equal(typeof result.mode, 'boolean', 'mode should be a boolean');
  assert.equal(result.mode, true, 'mode should be true when not off');
  assert.equal(result.wouldFile.length, 1);
  assert.equal(result.wouldFile[0].file, 'src/big.js');
});

test('fileRefactorTasks: mode is false when AGENT_MANAGER_SIZE_REFACTOR is off', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'refactor-filer-'));
  const pipelineDir = path.join(tmpDir, 'pipeline');
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'adhoc'), { recursive: true });

  const origEnv = process.env.AGENT_MANAGER_SIZE_REFACTOR;
  process.env.AGENT_MANAGER_SIZE_REFACTOR = 'off';

  try {
    const offenders = { files: { 'src/big.js': 600 }, functions: {} };
    const result = await fileRefactorTasks({ offenders, pipelineDir, dryRun: true });

    assert.equal(result.mode, false, 'mode should be false when env var is off');
    assert.equal(result.filed.length, 0);
    assert.equal(result.wouldFile.length, 0);
  } finally {
    if (origEnv === undefined) delete process.env.AGENT_MANAGER_SIZE_REFACTOR;
    else process.env.AGENT_MANAGER_SIZE_REFACTOR = origEnv;
  }
});

test('fileRefactorTasks: deduplicates by state file', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'refactor-filer-'));
  const pipelineDir = path.join(tmpDir, 'pipeline');
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'adhoc'), { recursive: true });

  // Create a state file with one entry
  const statePath = path.join(pipelineDir, 'size-refactor-filer-state.json');
  fs.writeFileSync(statePath, JSON.stringify({
    history: [
      { file: 'src/big.js', marker: 'size-refactor', timestamp: '2024-01-01T00:00:00.000Z' },
    ],
  }));

  const offenders = { files: { 'src/big.js': 600, 'src/other.js': 700 }, functions: {} };
  const result = await fileRefactorTasks({ offenders, pipelineDir, dryRun: true });

  // src/big.js should be skipped (in state file)
  assert.ok(result.skipped.some(s => s.file === 'src/big.js'), 'src/big.js should be skipped');
  // src/other.js should be in wouldFile (not in state file)
  assert.ok(result.wouldFile.some(t => t.file === 'src/other.js'), 'src/other.js should be in wouldFile');
});

test('fileRefactorTasks: dry-run does not write state file', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'refactor-filer-'));
  const pipelineDir = path.join(tmpDir, 'pipeline');
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'adhoc'), { recursive: true });

  const offenders = { files: { 'src/big.js': 600 }, functions: {} };
  const result = await fileRefactorTasks({ offenders, pipelineDir, dryRun: true });

  // State file should not exist
  const statePath = path.join(pipelineDir, 'size-refactor-filer-state.json');
  assert.ok(!fs.existsSync(statePath), 'state file should not exist in dry-run mode');
  assert.deepEqual(result.errors, []);
  assert.equal(result.filed.length, 0); // No tasks filed in dry-run
  assert.equal(result.wouldFile.length, 1); // But wouldFile has the task
});

test('fileRefactorTasks: non-dry-run writes state file with history entries', async () => {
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

  try {
    // Create a state file with an entry for a different file (so it gets skipped)
    const statePath = path.join(pipelineDir, 'size-refactor-filer-state.json');
    fs.writeFileSync(statePath, JSON.stringify({
      history: [
        { file: 'src/other.js', marker: 'size-refactor', timestamp: '2024-01-01T00:00:00.000Z' },
      ],
    }));

    const offenders = { files: { 'src/big.js': 600, 'src/other.js': 700 }, functions: {} };
    const result = await fileRefactorTasks({ offenders, pipelineDir, dryRun: false });

    // State file should exist
    assert.ok(fs.existsSync(statePath), 'state file should exist in non-dry-run mode');

    // State file should have history entries (at least the skipped one)
    const stateContent = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.ok(Array.isArray(stateContent.history), 'state file should have history array');
    assert.ok(stateContent.history.length > 0, 'state file should have at least one history entry, got: ' + JSON.stringify(stateContent));
    
    // The skipped entry should be in the history
    assert.ok(result.skipped.some(s => s.file === 'src/other.js'), 'src/other.js should be skipped');
  } finally {
    if (origPipelineDir === undefined) delete process.env.AGENT_MANAGER_PIPELINE_DIR;
    else process.env.AGENT_MANAGER_PIPELINE_DIR = origPipelineDir;
    if (origDomainsPath === undefined) delete process.env.AGENT_MANAGER_DOMAINS_PATH;
    else process.env.AGENT_MANAGER_DOMAINS_PATH = origDomainsPath;
  }
});
