'use strict';
// Blocker fields and the one clarification request for a missing-data-source stop (chat-task-requeue.js recordMissingDataBlocker).
// Uses a temp HOME and temp pipeline dir; touches no live state.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { recordMissingDataBlocker, answerNeedsClarification } = require('../src/chat-task-requeue.js');
const { attemptFingerprint } = require('../src/attempt-blocker.js');

const SPEC = 'Read the nightly export from the data source.';
const HEAD = 'abc123';

function tmpEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-blocker-'));
  const saved = { HOME: process.env.HOME, AGENT_MANAGER_PIPELINE_DIR: process.env.AGENT_MANAGER_PIPELINE_DIR };
  process.env.HOME = root;
  const pipelineDir = path.join(root, 'pipeline');
  process.env.AGENT_MANAGER_PIPELINE_DIR = pipelineDir;
  return {
    root,
    pipelineDir,
    restore() {
      for (const k of Object.keys(saved)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    },
  };
}

test('a missing-data-source stop sets the blocker fields and one needsClarification request', () => {
  const env = tmpEnv();
  try {
    const criterion = 'Read `nightly_export` from the data file';
    const task = { id: 'T1', acceptanceCriteria: [criterion] };
    const stop = { category: 'missing-data-source', conflictingCriterion: criterion, specText: SPEC, repoHead: HEAD };
    const r = recordMissingDataBlocker(task, stop, { pipelineDir: env.pipelineDir });
    assert.equal(r.ok, true);
    assert.equal(task.blockerCategory, 'missing-data-source');
    assert.equal(task.conflictingCriterion, criterion);
    assert.equal(task.fingerprint, attemptFingerprint(SPEC, HEAD));
    assert.match(task.requestedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(task.needsClarification.reason, 'design-decision');
    assert.match(task.needsClarification.openQuestions, /data source/);
    assert.ok(task.needsClarification.openQuestions.includes(`"${criterion}"`), 'the quoted criterion is named');
  } finally {
    env.restore();
  }
});

test('a second request with the same fingerprint is refused and logged; another category changes nothing', () => {
  const env = tmpEnv();
  try {
    const task = { id: 'T2' };
    const stop = { category: 'missing-data-source', conflictingCriterion: null, specText: SPEC, repoHead: HEAD };
    recordMissingDataBlocker(task, stop, { pipelineDir: env.pipelineDir });
    const again = recordMissingDataBlocker(task, stop, { pipelineDir: env.pipelineDir });
    assert.equal(again.refused, true);
    const log = fs.readFileSync(path.join(env.pipelineDir, 'instances', 'pipeline-history.log'), 'utf8');
    assert.match(log, /"needs-clarification-refused"/);

    const other = { id: 'T3' };
    const r = recordMissingDataBlocker(other, { ...stop, category: 'layout-mismatch' }, { pipelineDir: env.pipelineDir });
    assert.equal(r.recorded, false);
    assert.equal(other.needsClarification, undefined);
    assert.equal(other.fingerprint, undefined);
    assert.equal(other.blockerCategory, undefined);
  } finally {
    env.restore();
  }
});

test('answerNeedsClarification with a revised spec moves the record to queue/adhoc and the fingerprint differs', async () => {
  const env = tmpEnv();
  try {
    const ncDir = path.join(env.pipelineDir, 'queue', 'needs-clarification');
    fs.mkdirSync(ncDir, { recursive: true });
    const task = { id: 'T4', title: 'export', promptContext: { rawText: SPEC } };
    recordMissingDataBlocker(task, { category: 'missing-data-source', specText: SPEC, repoHead: HEAD }, { pipelineDir: env.pipelineDir });
    fs.writeFileSync(path.join(ncDir, 'T4.json'), JSON.stringify(task));

    const res = await answerNeedsClarification(env.pipelineDir, 'T4', 'Read the export from data/nightly.csv instead.');
    assert.equal(res.ok, true);
    const adhocFile = path.join(env.pipelineDir, 'queue', 'adhoc', 'T4.json');
    assert.equal(fs.existsSync(adhocFile), true);
    assert.equal(fs.existsSync(path.join(ncDir, 'T4.json')), false);
    const moved = JSON.parse(fs.readFileSync(adhocFile, 'utf8'));
    assert.ok(moved.promptContext.rawText.includes('data/nightly.csv'), 'the revised text is in the spec');
    const revisedFingerprint = attemptFingerprint(moved.promptContext.rawText, HEAD);
    assert.notEqual(revisedFingerprint, task.fingerprint, 'the revised spec gives a different fingerprint for the same head');
  } finally {
    env.restore();
  }
});
