'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { applyStalenessAuditVerdict } = require('../src/staleness-auto-archive.js');

// Points getConfig() at a throwaway pipeline dir for one test, then restores the env.
function withPipeline(fn) {
  const saved = {};
  const keys = ['AGENT_MANAGER_REPO_ROOT', 'AGENT_MANAGER_PIPELINE_DIR'];
  for (const k of keys) saved[k] = process.env[k];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'staleness-verdict-'));
  const blockedDir = path.join(root, 'queue', 'blocked');
  fs.mkdirSync(blockedDir, { recursive: true });
  process.env.AGENT_MANAGER_REPO_ROOT = root;
  process.env.AGENT_MANAGER_PIPELINE_DIR = root;
  try {
    return fn({ root, blockedDir });
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function writeBlockedOriginalTask(dir, id, extra = {}) {
  const task = {
    id,
    status: 'blocked',
    source: 'adhoc',
    domain: 'adhoc',
    history: [],
    ...extra,
  };
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(task, null, 2));
  return task;
}

test('archive verdict with a verifiable resolution signal stamps a high-confidence stalenessFlag and leaves the file in place', () => {
  withPipeline(({ root, blockedDir }) => {
    const originalId = 'orig-ac-1';
    writeBlockedOriginalTask(blockedDir, originalId, {
      promptContext: { originalTaskId: 'orig-ac-1' },
    });

    const reportText = [
      'The original request was implemented in commit abc123.',
      'RECOMMENDATION: archive this task.',
    ].join('\n');

    const task = {
      id: 'audit-ac-1',
      promptContext: {
        originalTaskId: originalId,
        reasons: ['possibly-resolved'],
      },
    };

    const result = applyStalenessAuditVerdict({
      implementResponse: reportText,
      pipelineDir: root,
      task,
    });

    assert.ok(result.skipped, 'should skip (no auto-move)');
    assert.ok(result.reason.includes('flagged original task'), `reason should mention flagging: ${result.reason}`);

    // The original task file should still be in blocked/
    const origPath = path.join(blockedDir, `${originalId}.json`);
    assert.ok(fs.existsSync(origPath), 'original task file should still exist in blocked/');

    const origData = JSON.parse(fs.readFileSync(origPath, 'utf8'));
    assert.ok(origData.stalenessFlag, 'original task should have a stalenessFlag');
    assert.strictEqual(origData.stalenessFlag.disposition, 'retire');
    assert.strictEqual(origData.stalenessFlag.confidence, 'high');
    assert.ok(Array.isArray(origData.history), 'original task should have a history array');
    assert.ok(origData.history.length > 0, 'original task should have at least one history event');
  });
});

test('archive verdict with a fabricated commit stamps a medium-confidence stalenessFlag and leaves the file in place', () => {
  withPipeline(({ root, blockedDir }) => {
    const originalId = 'orig-ac-2';
    writeBlockedOriginalTask(blockedDir, originalId);

    const reportText = [
      'The implementation is in commit deadbeef0000.',
      'RECOMMENDATION: archive this task.',
    ].join('\n');

    const task = {
      id: 'audit-ac-2',
      promptContext: {
        originalTaskId: originalId,
        reasons: [], // no possibly-resolved marker
      },
    };

    const result = applyStalenessAuditVerdict({
      implementResponse: reportText,
      pipelineDir: root,
      task,
    });

    assert.ok(result.skipped, 'should skip (no auto-move)');

    const origPath = path.join(blockedDir, `${originalId}.json`);
    assert.ok(fs.existsSync(origPath), 'original task file should still exist in blocked/');

    const origData = JSON.parse(fs.readFileSync(origPath, 'utf8'));
    assert.ok(origData.stalenessFlag, 'original task should have a stalenessFlag');
    assert.strictEqual(origData.stalenessFlag.disposition, 'retire');
    assert.strictEqual(origData.stalenessFlag.confidence, 'medium', 'confidence should be medium without verifiable signal');
  });
});

test('investigate verdict records a history event on the original task and leaves it in place', () => {
  withPipeline(({ root, blockedDir }) => {
    const originalId = 'orig-ac-3';
    writeBlockedOriginalTask(blockedDir, originalId);

    const reportText = [
      'The concern still holds; the task is not resolved.',
      'RECOMMENDATION: worth a fresh investigation.',
    ].join('\n');

    const task = {
      id: 'audit-ac-3',
      promptContext: {
        originalTaskId: originalId,
        reasons: [],
      },
    };

    const result = applyStalenessAuditVerdict({
      implementResponse: reportText,
      pipelineDir: root,
      task,
    });

    assert.ok(result.skipped, 'should skip');

    const origPath = path.join(blockedDir, `${originalId}.json`);
    assert.ok(fs.existsSync(origPath), 'original task file should still exist in blocked/');

    const origData = JSON.parse(fs.readFileSync(origPath, 'utf8'));
    assert.ok(Array.isArray(origData.history), 'original task should have a history array');
    assert.ok(origData.history.length > 0, 'original task should have at least one history event recording the skip');
    const skipEvent = origData.history[origData.history.length - 1];
    assert.strictEqual(skipEvent.stage, 'archived', 'skip event stage should be "archived"');
    assert.ok(
      (skipEvent.detail || '').includes('recommendation-investigate') || (skipEvent.detail || '').includes('staleness_audit'),
      `skip event should mention the audit: ${skipEvent.detail}`
    );
  });
});

test('empty verdict text records a history event on the original task', () => {
  withPipeline(({ root, blockedDir }) => {
    const originalId = 'orig-ac-4';
    writeBlockedOriginalTask(blockedDir, originalId);

    const task = {
      id: 'audit-ac-4',
      promptContext: {
        originalTaskId: originalId,
        reasons: [],
      },
    };

    const result = applyStalenessAuditVerdict({
      implementResponse: '',
      pipelineDir: root,
      task,
    });

    assert.ok(result.skipped, 'should skip');
    assert.strictEqual(result.reason, '(no verdict text returned)');

    const origPath = path.join(blockedDir, `${originalId}.json`);
    assert.ok(fs.existsSync(origPath), 'original task file should still exist in blocked/');

    const origData = JSON.parse(fs.readFileSync(origPath, 'utf8'));
    assert.ok(Array.isArray(origData.history), 'original task should have a history array');
    assert.ok(origData.history.length > 0, 'original task should have at least one history event recording the skip');
  });
});
