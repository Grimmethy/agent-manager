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
