'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for the stage tags on fileRefactorTasks() errors and the halt on
// non-ENOENT queue read failures. Every test uses its own temp pipeline dir.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileRefactorTasks } = require('./size-refactor-filer.js');

function makePipeline() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'refactor-stage-'));
  const pipelineDir = path.join(tmpDir, 'pipeline');
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'adhoc'), { recursive: true });
  return pipelineDir;
}

const OFFENDERS = { files: { 'src/big.js': 600 }, functions: {} };

test('stage: corrupt state file reports stage readState and files nothing', async () => {
  const pipelineDir = makePipeline();
  fs.writeFileSync(path.join(pipelineDir, 'size-refactor-filer-state.json'), '{not json');
  const result = await fileRefactorTasks({ offenders: OFFENDERS, pipelineDir, dryRun: false });
  assert.deepEqual(result.filed, []);
  assert.equal(result.errors[0].stage, 'readState');
});

test('stage: corrupt queue task file halts with stage readOpenTasks and files nothing', async () => {
  const pipelineDir = makePipeline();
  const adhoc = path.join(pipelineDir, 'queue', 'adhoc');
  fs.writeFileSync(path.join(adhoc, 'corrupt.json'), '{not json');
  const result = await fileRefactorTasks({ offenders: OFFENDERS, pipelineDir, dryRun: false });
  assert.deepEqual(result.filed, []);
  assert.equal(result.errors[0].stage, 'readOpenTasks');
  assert.deepEqual(fs.readdirSync(adhoc), ['corrupt.json'], 'no new task file may be written');
  assert.equal(fs.existsSync(path.join(pipelineDir, 'size-refactor-filer-state.json')), false,
    'state file must not be written when the filer halts');
});

test('stage: absent queue state directories (ENOENT) do not stop filing', async () => {
  const pipelineDir = makePipeline();
  // Only queue/adhoc exists; every other open state directory is absent.
  const offenders = { files: { 'src/a.js': 600, 'src/b.js': 700 }, functions: {} };
  const result = await fileRefactorTasks({ offenders, pipelineDir, dryRun: true });
  assert.deepEqual(result.errors, []);
  assert.equal(result.wouldFile.length, 2);
});

test('stage: queueAdhocTask failure is tagged fileTask and every offender is still attempted', async () => {
  const pipelineDir = makePipeline();
  // A corrupt domains file makes queueAdhocTask throw for each offender.
  const domainsPath = path.join(pipelineDir, 'task-domains.json');
  fs.writeFileSync(domainsPath, 'not json');
  const origPipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR;
  const origDomainsPath = process.env.AGENT_MANAGER_DOMAINS_PATH;
  process.env.AGENT_MANAGER_PIPELINE_DIR = pipelineDir;
  process.env.AGENT_MANAGER_DOMAINS_PATH = domainsPath;
  try {
    const offenders = { files: { 'src/a.js': 600, 'src/b.js': 700 }, functions: {} };
    const result = await fileRefactorTasks({ offenders, pipelineDir, dryRun: false });
    assert.equal(result.errors.length, 2, 'both offenders must be attempted: ' + JSON.stringify(result.errors));
    for (const err of result.errors) assert.equal(err.stage, 'fileTask');
  } finally {
    if (origPipelineDir === undefined) delete process.env.AGENT_MANAGER_PIPELINE_DIR;
    else process.env.AGENT_MANAGER_PIPELINE_DIR = origPipelineDir;
    if (origDomainsPath === undefined) delete process.env.AGENT_MANAGER_DOMAINS_PATH;
    else process.env.AGENT_MANAGER_DOMAINS_PATH = origDomainsPath;
  }
});
