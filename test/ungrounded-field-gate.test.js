'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkDraft, groundingGateRejectCounts } = require('../src/fact-checker.js');

const SOURCE = 'grounding material: nothing relevant here';
const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ungrounded-field-gate-'));

function taskWithPipelineExit() {
  return {
    id: 'HUB9001',
    history: [],
    draftAttempts: [{ tiers: [{ stage: 'pipeline', toolCallLog: [{ tool: 'shell', result: { exitCode: 0 } }] }] }],
  };
}

function ungroundedFields(result) {
  return result.groundedFlags.filter((f) => f.type === 'ungrounded-field').map((f) => f.citedValue);
}

test('PIPELINE_EXIT with a recorded pipeline alias passes the gate', () => {
  const flags = checkDraft('The run finished with PIPELINE_EXIT and exit code 0.', repoRoot, SOURCE, [], undefined, taskWithPipelineExit());
  assert.ok(!ungroundedFields(flags).includes('PIPELINE_EXIT'));
});

test('MUTANT_EXIT with no matching record is still rejected', () => {
  const flags = checkDraft('The mutant run finished with MUTANT_EXIT.', repoRoot, SOURCE, [], undefined, taskWithPipelineExit());
  assert.ok(ungroundedFields(flags).includes('MUTANT_EXIT'));
});

test('each rejection writes a grounding-gate-reject history event and bumps the field counter', () => {
  const task = taskWithPipelineExit();
  const before = groundingGateRejectCounts.get('MUTANT_EXIT') || 0;
  checkDraft('Result: MUTANT_EXIT.', repoRoot, SOURCE, [], undefined, task);
  const events = task.history.filter((h) => h.stage === 'grounding-gate-reject');
  const mutant = events.map((h) => JSON.parse(h.detail)).find((p) => p.field === 'MUTANT_EXIT');
  assert.ok(mutant, 'expected a grounding-gate-reject event for MUTANT_EXIT');
  assert.equal(mutant.taskId, 'HUB9001');
  assert.deepEqual(mutant.allowedAliases, ['PIPELINE_EXIT=0']);
  assert.equal(groundingGateRejectCounts.get('MUTANT_EXIT'), before + 1);
});
