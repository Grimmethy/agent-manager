'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { postOpSources } = require('./sources.js');

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const at = (minutes) => new Date(T0 + minutes * 60000).toISOString();

async function withPipeline(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'post-op-sources-'));
  fs.mkdirSync(path.join(dir, 'queue', 'done'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'instances'), { recursive: true });
  try {
    return await run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Several pipeline folders, each with an empty queue/done and instances, removed after the run.
async function withPipelines(count, run) {
  const dirs = Array.from({ length: count }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'post-op-sources-'));
    fs.mkdirSync(path.join(dir, 'queue', 'done'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'instances'), { recursive: true });
    return dir;
  });
  try {
    return await run(...dirs);
  } finally {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  }
}

const writeDone = (dir, name, body) =>
  fs.writeFileSync(path.join(dir, 'queue', 'done', name), typeof body === 'string' ? body : JSON.stringify(body));

const writeLog = (dir, rows) =>
  fs.writeFileSync(
    path.join(dir, 'instances', 'pipeline-history.log'),
    rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n',
  );

test('tries per task and first-try passes come from the feature records only', () =>
  withPipeline(async (dir) => {
    writeDone(dir, 't1.json', { id: 'T1', featureSlug: 'alpha', mergedAt: at(5), draftAttempts: [{}] });
    writeDone(dir, 't2.json', { id: 'T2', featureSlug: 'alpha', mergedAt: at(9), draftAttempts: [{}, {}, {}] });
    writeDone(dir, 'other.json', { id: 'T9', featureSlug: 'beta', mergedAt: at(9), draftAttempts: [{}] });
    const src = await postOpSources({ pipelineDir: dir, featureSlug: 'alpha' });
    assert.deepEqual(src.triesPerPiece('alpha'), { T1: 1, T2: 3 });
    assert.equal(src.firstTryPasses('alpha'), 1);
    assert.equal(src.triesPerPiece('beta'), undefined);
  }));

test('a blocked event cleared by a manager action gives its length and dev-manager', () =>
  withPipeline(async (dir) => {
    writeDone(dir, 't3.json', {
      id: 'T3',
      featureSlug: 'alpha',
      draftAttempts: [{}],
      history: [
        { stage: 'blocked', at: at(0) },
        { stage: 'manager-action', at: at(1), detail: 'dev-manager: pin' },
        { stage: 'requeued', at: at(2), caller: 'operator-x' },
      ],
    });
    const src = await postOpSources({ pipelineDir: dir, featureSlug: 'alpha' });
    assert.deepEqual(src.stalls('alpha'), [{ taskId: 'T3', durationMs: 120000, actor: 'dev-manager' }]);
  }));

test('attempt tokens are summed per model for the feature only; rows without evalTokens add 0', () =>
  withPipeline(async (dir) => {
    writeDone(dir, 't1.json', { id: 'T1', featureSlug: 'alpha', draftAttempts: [{}] });
    writeDone(dir, 't2.json', { id: 'T2', featureSlug: 'alpha', draftAttempts: [{}] });
    writeDone(dir, 't9.json', { id: 'T9', featureSlug: 'beta', draftAttempts: [{}] });
    writeLog(dir, [
      { at: at(1), type: 'attempt', id: 'T1', model: 'm1', evalTokens: 100 },
      { at: at(2), type: 'attempt', id: 'T2', model: 'm1', evalTokens: 50 },
      { at: at(3), type: 'attempt', id: 'T9', model: 'm1', evalTokens: 999 },
      { at: at(4), type: 'attempt', id: 'T1', model: 'm2' },
      { at: at(5), type: 'manager-action', id: 'T1', model: 'm1', evalTokens: 7 },
    ]);
    const src = await postOpSources({ pipelineDir: dir, featureSlug: 'alpha' });
    assert.deepEqual(src.tokensByModel('alpha'), { m1: 150, m2: 0 });
  }));

test('attempt rows named by taskId (the history log shape) are summed per model for the feature only', () =>
  withPipeline(async (dir) => {
    writeDone(dir, 't1.json', { id: 'T1', featureSlug: 'alpha', draftAttempts: [{}] });
    writeDone(dir, 't9.json', { id: 'T9', featureSlug: 'beta', draftAttempts: [{}] });
    writeLog(dir, [
      { at: at(1), type: 'attempt', taskId: 'T1', model: 'm1', evalTokens: 100 },
      { at: at(2), type: 'attempt', taskId: 'T9', model: 'm1', evalTokens: 999 },
    ]);
    const src = await postOpSources({ pipelineDir: dir, featureSlug: 'alpha' });
    assert.deepEqual(src.tokensByModel('alpha'), { m1: 100 });
  }));

test('a feature with no stalls gives an empty list; a stall with no end is left out', () =>
  withPipeline(async (dir) => {
    writeDone(dir, 't4.json', {
      id: 'T4',
      featureSlug: 'alpha',
      draftAttempts: [{}],
      history: [{ stage: 'merged', at: at(1) }],
    });
    writeDone(dir, 't5.json', {
      id: 'T5',
      featureSlug: 'alpha',
      draftAttempts: [{}],
      history: [{ stage: 'needs-clarification', at: at(1) }],
    });
    const src = await postOpSources({ pipelineDir: dir, featureSlug: 'alpha' });
    assert.deepEqual(src.stalls('alpha'), []);
  }));

test('a broken record and a broken log line are skipped; a missing queue folder rejects with its path', async () => {
  await withPipeline(async (dir) => {
    writeDone(dir, 'good.json', { id: 'T1', featureSlug: 'alpha', draftAttempts: [{}] });
    writeDone(dir, 'broken.json', '{not json');
    writeLog(dir, ['garbage{', { at: at(1), type: 'attempt', id: 'T1', model: 'm1', evalTokens: 5 }]);
    const src = await postOpSources({ pipelineDir: dir, featureSlug: 'alpha' });
    assert.deepEqual(src.triesPerPiece('alpha'), { T1: 1 });
    assert.deepEqual(src.tokensByModel('alpha'), { m1: 5 });
  });

  const missing = path.join(os.tmpdir(), 'post-op-sources-no-such-pipeline');
  await assert.rejects(
    postOpSources({ pipelineDir: missing, featureSlug: 'alpha' }),
    (err) => err.message.includes(path.join(missing, 'queue', 'done')),
  );
});

test('the one-folder call gives the same counts and names no folder as unread', () =>
  withPipeline(async (dir) => {
    writeDone(dir, 't1.json', { id: 'T1', featureSlug: 'alpha', mergedAt: at(5), draftAttempts: [{}] });
    writeDone(dir, 't9.json', { id: 'T9', featureSlug: 'beta', draftAttempts: [{}] });
    const src = await postOpSources({ pipelineDir: dir, featureSlug: 'alpha' });
    assert.deepEqual(src.triesPerPiece('alpha'), { T1: 1 });
    assert.equal(src.firstTryPasses('alpha'), 1);
    assert.deepEqual(src.unreadFolders, []);
  }));

test('a task with the feature in two queues, and a chain step with no field whose hub has it, all count', () =>
  withPipelines(2, async (a, b) => {
    writeDone(a, 't1.json', { id: 'T1', featureSlug: 'alpha', mergedAt: at(5), draftAttempts: [{}] });
    writeDone(a, 'step.json', { id: 'T3', parentHub: 'HUB1', mergedAt: at(6), draftAttempts: [{}] });
    fs.mkdirSync(path.join(a, 'queue', 'coordinating'), { recursive: true });
    fs.writeFileSync(path.join(a, 'queue', 'coordinating', 'HUB1.json'), JSON.stringify({ id: 'HUB1', featureSlug: 'alpha' }));
    writeDone(b, 't2.json', { id: 'T2', featureSlug: 'alpha', mergedAt: at(9), draftAttempts: [{}, {}] });
    writeDone(b, 't9.json', { id: 'T9', featureSlug: 'beta', draftAttempts: [{}] });
    const src = await postOpSources({ pipelineDirs: [a, b], featureSlug: 'alpha' });
    assert.deepEqual(src.triesPerPiece('alpha'), { T1: 1, T3: 1, T2: 2 });
    assert.equal(src.firstTryPasses('alpha'), 2);
    assert.deepEqual(src.unreadFolders, []);
  }));

test('an unreadable folder is named and the readable folders still count', () =>
  withPipeline(async (dir) => {
    writeDone(dir, 't1.json', { id: 'T1', featureSlug: 'alpha', draftAttempts: [{}] });
    const missing = path.join(dir, 'no-such-pipeline');
    const src = await postOpSources({ pipelineDirs: [missing, dir], featureSlug: 'alpha' });
    assert.deepEqual(src.unreadFolders, [missing]);
    assert.deepEqual(src.triesPerPiece('alpha'), { T1: 1 });
  }));

test('a stall cleared by a ceo manager action gives actor ceo', () =>
  withPipeline(async (dir) => {
    writeDone(dir, 't6.json', {
      id: 'T6',
      featureSlug: 'alpha',
      draftAttempts: [{}],
      history: [
        { stage: 'blocked', at: at(0) },
        { stage: 'manager-action', at: at(1), detail: 'ceo: reroute' },
        { stage: 'requeued', at: at(3), caller: 'operator-x' },
      ],
    });
    const src = await postOpSources({ pipelineDir: dir, featureSlug: 'alpha' });
    assert.deepEqual(src.stalls('alpha'), [{ taskId: 'T6', durationMs: 180000, actor: 'ceo' }]);
  }));

test('a requeue with a caller and no manager action gives actor operator', () =>
  withPipeline(async (dir) => {
    writeDone(dir, 't7.json', {
      id: 'T7',
      featureSlug: 'alpha',
      draftAttempts: [{}],
      history: [
        { stage: 'blocked', at: at(0) },
        { stage: 'requeued', at: at(2), caller: 'operator-x' },
      ],
    });
    const src = await postOpSources({ pipelineDir: dir, featureSlug: 'alpha' });
    assert.deepEqual(src.stalls('alpha'), [{ taskId: 'T7', durationMs: 120000, actor: 'operator' }]);
  }));

test('a requeue with no caller and a merge with no manager action both give actor pipeline', () =>
  withPipeline(async (dir) => {
    writeDone(dir, 't8.json', {
      id: 'T8',
      featureSlug: 'alpha',
      draftAttempts: [{}],
      history: [
        { stage: 'blocked', at: at(0) },
        { stage: 'requeued', at: at(1) },
      ],
    });
    writeDone(dir, 't10.json', {
      id: 'T10',
      featureSlug: 'alpha',
      draftAttempts: [{}],
      history: [
        { stage: 'blocked', at: at(0) },
        { stage: 'merged', at: at(4) },
      ],
    });
    const src = await postOpSources({ pipelineDir: dir, featureSlug: 'alpha' });
    const byDuration = src.stalls('alpha').slice().sort((a, b) => a.durationMs - b.durationMs);
    assert.deepEqual(byDuration, [
      { taskId: 'T8', durationMs: 60000, actor: 'pipeline' },
      { taskId: 'T10', durationMs: 240000, actor: 'pipeline' },
    ]);
  }));

test('needs-clarification ending in amended and blocked ending in merged both count as stalls', () =>
  withPipeline(async (dir) => {
    writeDone(dir, 't11.json', {
      id: 'T11',
      featureSlug: 'alpha',
      draftAttempts: [{}],
      history: [
        { stage: 'needs-clarification', at: at(0) },
        { stage: 'amended', at: at(1) },
        { stage: 'blocked', at: at(2) },
        { stage: 'merged', at: at(3) },
      ],
    });
    const src = await postOpSources({ pipelineDir: dir, featureSlug: 'alpha' });
    assert.deepEqual(src.stalls('alpha'), [
      { taskId: 'T11', durationMs: 60000, actor: 'pipeline' },
      { taskId: 'T11', durationMs: 60000, actor: 'pipeline' },
    ]);
  }));

test('a stall ends at its first later end event, not the last one', () =>
  withPipeline(async (dir) => {
    writeDone(dir, 't12.json', {
      id: 'T12',
      featureSlug: 'alpha',
      draftAttempts: [{}],
      history: [
        { stage: 'blocked', at: at(0) },
        { stage: 'requeued', at: at(2) },
        { stage: 'merged', at: at(10) },
      ],
    });
    const src = await postOpSources({ pipelineDir: dir, featureSlug: 'alpha' });
    assert.deepEqual(src.stalls('alpha'), [{ taskId: 'T12', durationMs: 120000, actor: 'pipeline' }]);
  }));

test('a stall with an end event that has no time is left out, not reported as NaN', () =>
  withPipeline(async (dir) => {
    writeDone(dir, 't13.json', {
      id: 'T13',
      featureSlug: 'alpha',
      draftAttempts: [{}],
      history: [
        { stage: 'blocked', at: at(0) },
        { stage: 'merged' },
      ],
    });
    const src = await postOpSources({ pipelineDir: dir, featureSlug: 'alpha' });
    assert.deepEqual(src.stalls('alpha'), []);
  }));

test('an attempt row with both taskId and id is attributed by taskId', () =>
  withPipeline(async (dir) => {
    writeDone(dir, 't1.json', { id: 'T1', featureSlug: 'alpha', draftAttempts: [{}] });
    writeDone(dir, 't2.json', { id: 'T2', featureSlug: 'alpha', draftAttempts: [{}] });
    writeDone(dir, 't9.json', { id: 'T9', featureSlug: 'beta', draftAttempts: [{}] });
    writeLog(dir, [
      { at: at(1), type: 'attempt', taskId: 'T1', id: 'T9', model: 'm1', evalTokens: 10 },
      { at: at(2), type: 'attempt', id: 'T2', model: 'm1', evalTokens: 5 },
    ]);
    const src = await postOpSources({ pipelineDir: dir, featureSlug: 'alpha' });
    assert.deepEqual(src.tokensByModel('alpha'), { m1: 15 });
  }));

test('an attempt row with a non-string model or a non-number evalTokens adds 0 and is not coerced', () =>
  withPipeline(async (dir) => {
    writeDone(dir, 't1.json', { id: 'T1', featureSlug: 'alpha', draftAttempts: [{}] });
    writeLog(dir, [
      { at: at(1), type: 'attempt', id: 'T1', model: 42, evalTokens: 9 },
      { at: at(2), type: 'attempt', id: 'T1', model: 'm1', evalTokens: '5' },
    ]);
    const src = await postOpSources({ pipelineDir: dir, featureSlug: 'alpha' });
    assert.deepEqual(src.tokensByModel('alpha'), { m1: 0 });
  }));
