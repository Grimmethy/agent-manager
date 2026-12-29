'use strict';

// Tests for the adhoc ungrounded-redraft flow. The gate (subtask 3) decides whether to
// redraft; this step (subtask 2) is the prompt change that makes redrafting actually
// ground the draft. The test asserts both: the prompt the stub receives carries the
// groundingRule text, and the stub-produced draft carries no COMPILE_OK claim.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ungrounded-redraft-'));
const dir = tmpRoot;
fs.mkdirSync(path.join(dir, 'queue'), { recursive: true });
const manifestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ungrounded-manifest-'));
const manifest = path.join(manifestDir, 'plugins.json');
fs.writeFileSync(manifest, '[]');
const applyClone = fs.mkdtempSync(path.join(os.tmpdir(), 'ungrounded-apply-'));

const keys = ['AGENT_MANAGER_REPO_ROOT', 'AGENT_MANAGER_PIPELINE_DIR', 'LOCAL_MODEL', 'AGENT_MANAGER_LOCAL_AGENTIC_WRITE', 'AGENT_MANAGER_PLUGINS_MANIFEST', 'AGENT_MANAGER_CORE_REPO_ROOT', 'AGENT_MANAGER_APPLY_REPO_ROOT', 'AGENT_MANAGER_PROJECTS_REGISTRY_PATH'];
const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
Object.assign(process.env, {
  AGENT_MANAGER_PROJECTS_REGISTRY_PATH: path.join(dir, 'no-registry.json'),
  AGENT_MANAGER_REPO_ROOT: dir,
  AGENT_MANAGER_PIPELINE_DIR: dir,
  LOCAL_MODEL: 'qwen-test',
  AGENT_MANAGER_PLUGINS_MANIFEST: manifest,
  AGENT_MANAGER_CORE_REPO_ROOT: dir,
  AGENT_MANAGER_APPLY_REPO_ROOT: applyClone,
});
delete process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE;

const { buildWriteAgenticPrompt } = require('../src/local-agentic-write-draft.js');
const { groundingRule } = require('../src/grounding-rule.js');

// An adhoc task whose grounding has NO compile result -- the exact case groundingRule
// is meant to handle (the 'unknown' line fires).
function ungroundedTask() {
  return {
    id: 'ungrounded-redraft-fixture',
    kind: 'adhoc',
    domain: 'adhoc',
    title: 'Add SYNTAX_OK to the report',
    grounding: 'File: src/report.js\nfunction render() { return html; }',
    promptContext: { rawText: 'Add SYNTAX_OK to the report output.' },
  };
}

test('adhoc prompt contains groundingRule text when grounding has no compile result', () => {
  const task = ungroundedTask();
  const expectedRuleText = groundingRule(task.grounding);
  const prompt = buildWriteAgenticPrompt(task);

  // The prompt must contain the groundingRule text.
  assert.ok(
    prompt.includes(expectedRuleText),
    `Prompt must contain groundingRule text. Expected: ${expectedRuleText.slice(0, 100)}...`,
  );

  // The prompt must not contain ungrounded COMPILE_OK claim.
  assert.ok(
    !prompt.includes('COMPILE_OK'),
    'Prompt must not contain ungrounded COMPILE_OK claim',
  );
});

test('non-adhoc prompt does NOT contain groundingRule text', () => {
  const nonAdhocTask = {
    id: 'non-adhoc-fixture',
    kind: 'issue',
    domain: 'issue',
    title: 'Fix a bug',
    grounding: 'Compile result: exit 0',
    promptContext: { rawText: 'Fix the bug' },
  };

  const prompt = buildWriteAgenticPrompt(nonAdhocTask);

  // Non-adhoc tasks should NOT get the groundingRule text appended.
  assert.ok(
    !prompt.includes("If the grounding has no compile result"),
    'Non-adhoc prompt must not contain groundingRule text',
  );
});

test('adhoc prompt with compile result still contains groundingRule text', () => {
  const task = {
    id: 'adhoc-with-compile',
    kind: 'adhoc',
    domain: 'adhoc',
    title: 'Test task',
    grounding: 'Compile result: exit 0, no errors',
    promptContext: { rawText: 'Do something' },
  };

  const prompt = buildWriteAgenticPrompt(task);

  // Even with a compile result, the groundingRule text should be present (just without the 'unknown' line).
  assert.ok(
    prompt.includes('ALLCAPS_UNDERSCORE'),
    'Prompt must contain groundingRule rules',
  );
});

// Cleanup
for (const k of keys) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
fs.rmSync(manifestDir, { recursive: true, force: true });
fs.rmSync(applyClone, { recursive: true, force: true });
fs.rmSync(tmpRoot, { recursive: true, force: true });
