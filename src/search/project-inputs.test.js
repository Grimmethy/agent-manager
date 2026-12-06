'use strict';

// Tests for the project inputs reader (src/search/project-inputs.js).
// Every live dependency is stubbed: no network, no model.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readProjectInputs } = require('./project-inputs.js');
const { FEATURE_TEXT_BUDGET_CHARS } = require('./feature-search.js');

function makeMasterRepo({ slug = 'demo-research', requirements = '# Requirements\n\nA master repo.\n', decisions = '# Decisions\n\nA key decision.\n', interview = '# Interview\n\nTranscript of the research session.\n' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-inputs-'));
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'requirements.md'), requirements);
  fs.writeFileSync(path.join(root, 'docs', 'decisions.md'), decisions);
  const featureDir = path.join(root, 'features', slug);
  fs.mkdirSync(featureDir, { recursive: true });
  fs.writeFileSync(path.join(featureDir, 'interview.md'), interview);
  return root;
}

test('reads all three inputs and caps at FEATURE_TEXT_BUDGET_CHARS', () => {
  const root = makeMasterRepo();
  const result = readProjectInputs(root, 'demo-research');
  assert.ok(result.includes('== requirements.md =='));
  assert.ok(result.includes('== decisions.md =='));
  assert.ok(result.includes('== interview.md =='));
  assert.ok(result.includes('A master repo.'));
  assert.ok(result.includes('A key decision.'));
  assert.ok(result.includes('Transcript of the research session.'));
  assert.ok(result.length <= FEATURE_TEXT_BUDGET_CHARS, `expected length ${result.length} <= ${FEATURE_TEXT_BUDGET_CHARS}`);
  fs.rmSync(root, { recursive: true, force: true });
});

test('throws when docs/requirements.md is missing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-inputs-'));
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'decisions.md'), 'decisions');
  fs.mkdirSync(path.join(root, 'features', 'demo-research'), { recursive: true });
  fs.writeFileSync(path.join(root, 'features', 'demo-research', 'interview.md'), 'interview');
  assert.throws(() => readProjectInputs(root, 'demo-research'), /project inputs: missing .*\/docs\/requirements\.md/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('throws when docs/decisions.md is missing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-inputs-'));
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'requirements.md'), 'requirements');
  fs.mkdirSync(path.join(root, 'features', 'demo-research'), { recursive: true });
  fs.writeFileSync(path.join(root, 'features', 'demo-research', 'interview.md'), 'interview');
  assert.throws(() => readProjectInputs(root, 'demo-research'), /project inputs: missing .*\/docs\/decisions\.md/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('throws when features/<slug>/interview.md is missing', () => {
  const root = makeMasterRepo();
  fs.unlinkSync(path.join(root, 'features', 'demo-research', 'interview.md'));
  assert.throws(() => readProjectInputs(root, 'demo-research'), /project inputs: missing .*\/features\/demo-research\/interview\.md/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('throws when features/<slug>/ folder is missing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-inputs-'));
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'requirements.md'), 'requirements');
  fs.writeFileSync(path.join(root, 'docs', 'decisions.md'), 'decisions');
  assert.throws(() => readProjectInputs(root, 'no-such-slug'), /project inputs: missing .*\/features\/no-such-slug\/interview\.md/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('omits empty inputs from output but still caps total', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-inputs-'));
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'requirements.md'), '');
  fs.writeFileSync(path.join(root, 'docs', 'decisions.md'), 'decisions content\n'.repeat(100));
  fs.mkdirSync(path.join(root, 'features', 'demo-research'), { recursive: true });
  fs.writeFileSync(path.join(root, 'features', 'demo-research', 'interview.md'), '');
  const result = readProjectInputs(root, 'demo-research');
  assert.ok(!result.includes('== requirements.md =='));
  assert.ok(!result.includes('== interview.md =='));
  assert.ok(result.includes('== decisions.md =='));
  assert.ok(result.length <= FEATURE_TEXT_BUDGET_CHARS);
  fs.rmSync(root, { recursive: true, force: true });
});
