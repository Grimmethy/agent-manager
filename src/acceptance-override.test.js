/**
 * Node tests for acceptance override: resolveAcceptanceCriteria reads the replaced list from
 * promptContext; applyPlanAcceptanceCriteria puts it on the task the reviewer judges; the built
 * reviewer prompt, plan prompt and grounding text hold every new line and none of the old.
 *
 * Run with: node --test src/acceptance-override.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

const srcDir = __dirname;
const { resolveAcceptanceCriteria } = require(path.join(srcDir, 'acceptance-criteria.js'));
if (!process.env.AGENT_MANAGER_REPO_ROOT) process.env.AGENT_MANAGER_REPO_ROOT = path.join(srcDir, '..');
const localDraft = require(path.join(srcDir, 'local-draft.js'));
const { buildPlanPrompt } = require(path.join(srcDir, 'prompts.js'));
const { buildVerdictPrompt } = require(path.join(srcDir, 'review-task.js'));

const OLD = ['old criterion 1', 'old criterion 2', 'old criterion 3'];
const NEW = ['new criterion 1', 'new criterion 2'];

function overriddenTask() {
  return {
    id: 'ovr-test',
    source: 'adhoc',
    domain: 'adhoc',
    promptContext: {
      rawText: 'fix the phone width card tap',
      acceptanceCriteria: NEW.slice(),
    },
    acceptanceCriteriaReplaced: [
      { at: '2026-12-22T10:00:00Z', by: 'operator terminal', why: 'split piece cause was in another repo', previous: OLD.slice() },
    ],
    history: [],
  };
}

function assertNoOld(text, label) {
  for (const line of OLD) assert.ok(!text.includes(line), `${label} contains old line: ${line}`);
}

describe('acceptance override', () => {
  it('resolveAcceptanceCriteria reads the replaced list from promptContext', () => {
    const result = resolveAcceptanceCriteria(overriddenTask());
    assert.deepEqual(result.criteria, NEW);
    assert.equal(result.source, 'promptContext');
  });

  it('resolveAcceptanceCriteria returns empty list when promptContext has none', () => {
    const result = resolveAcceptanceCriteria({ promptContext: {} });
    assert.deepEqual(result.criteria, []);
    assert.equal(result.source, null);
  });

  it('resolveAcceptanceCriteria falls back to plan-derived when promptContext is empty', () => {
    const result = resolveAcceptanceCriteria({
      planResponse: 'CRITERIA:\n- plan criterion 1\n- plan criterion 2',
    });
    assert.ok(result.criteria.length > 0);
    assert.equal(result.source, 'plan-derived');
  });

  it('applyPlanAcceptanceCriteria puts the replaced list on the task and none of the old lines', () => {
    const task = overriddenTask();
    task.acceptanceCriteria = OLD.slice();
    localDraft.applyPlanAcceptanceCriteria(task);
    assert.deepEqual(task.acceptanceCriteria, NEW);
    assertNoOld(task.acceptanceCriteria.join('\n'), 'task.acceptanceCriteria');
    assert.equal(task.acceptanceCriteriaSource, 'promptContext');
  });

  it('a draft result carrying acceptanceCriteria leaves promptContext.acceptanceCriteria as it was', () => {
    const task = overriddenTask();
    const before = JSON.stringify(task.promptContext.acceptanceCriteria);
    // A lane's draft result may carry its own list; only a person's route may change criteria.
    const draftResult = { text: 'draft', acceptanceCriteria: ['lane-invented criterion'] };
    task.draftResult = draftResult;
    localDraft.applyPlanAcceptanceCriteria(task);
    assert.equal(JSON.stringify(task.promptContext.acceptanceCriteria), before);
    assert.deepEqual(task.promptContext.acceptanceCriteria, NEW);
  });

  it('the built plan prompt holds every new line and none of the old', () => {
    const prompt = buildPlanPrompt(overriddenTask());
    for (const line of NEW) assert.ok(prompt.includes(line), `plan prompt missing new line: ${line}`);
    assertNoOld(prompt, 'plan prompt');
  });

  it('the built reviewer prompt holds every new line and none of the old', () => {
    const task = overriddenTask();
    task.acceptanceCriteria = NEW.slice();
    const prompt = buildVerdictPrompt(task, {}, '');
    for (const line of NEW) assert.ok(prompt.includes(line), `reviewer prompt missing new line: ${line}`);
    assertNoOld(prompt, 'reviewer prompt');
  });

  it('the grounding text holds every new line and none of the old', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-override-'));
    try {
      const taskPath = path.join(dir, 'task.json');
      fs.writeFileSync(taskPath, JSON.stringify(overriddenTask()));
      const run = spawnSync(process.execPath, [path.join(srcDir, 'get-grounding-source.js'), taskPath], { encoding: 'utf8' });
      const text = String(run.stdout || '');
      for (const line of NEW) assert.ok(text.includes(line), `grounding missing new line: ${line}`);
      assertNoOld(text, 'grounding text');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
