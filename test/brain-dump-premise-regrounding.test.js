'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Every state path and HOME point at a fresh temp directory so nothing touches the real machine.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'premise-reground-'));
process.env.HOME = path.join(tmpRoot, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });
process.env.XDG_STATE_HOME = path.join(tmpRoot, 'state');
fs.mkdirSync(process.env.XDG_STATE_HOME, { recursive: true });

const { resolveExistingTargets, validateDraftTargets } = require('../src/brain-dump-premise-resolver.js');
const { checkEntryTargets, isEnabled } = require('../src/brain-dump-target-check.js');

// The reason string an entry with no resolvable target is mapped to.
const INVALID_PREMISE = 'invalid-premise';
const reasonFor = (targets) => (targets.length === 0 ? INVALID_PREMISE : null);

// Fixture repo: one real source file and a graph that names it.
const repoRoot = path.join(tmpRoot, 'repo');
fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
fs.mkdirSync(path.join(repoRoot, 'graphify-out'), { recursive: true });
fs.writeFileSync(path.join(repoRoot, 'src', 'widget-parser.js'), '// fixture\n');
fs.writeFileSync(
  path.join(repoRoot, 'graphify-out', 'graph.json'),
  JSON.stringify({ nodes: [{ id: 'widget', source_file: 'src/widget-parser.js' }], links: [] }),
);
const realExists = (abs) => fs.existsSync(abs);

test('an intent naming an existing path resolves to that repo-relative target', () => {
  const result = resolveExistingTargets({
    intent: 'Fix the widget-parser so it handles empty input',
    repoRoot,
    exists: realExists,
  });
  assert.ok(result.targets.length > 0);
  assert.ok(result.targets.includes('src/widget-parser.js'));
  assert.equal(reasonFor(result.targets), null);
});

test('an intent with no resolvable target yields no targets and maps to invalid-premise', () => {
  const result = resolveExistingTargets({
    intent: 'Make the frobnication dashboard nicer',
    repoRoot,
    exists: realExists,
  });
  assert.deepEqual(result.targets, []);
  assert.equal(reasonFor(result.targets), INVALID_PREMISE);
});

test('a matched target the injected exists rejects is dropped, leaving no targets', () => {
  const result = resolveExistingTargets({
    intent: 'Fix the widget-parser so it handles empty input',
    repoRoot,
    exists: () => false,
  });
  assert.deepEqual(result.targets, []);
});

test('validateDraftTargets reports a target the injected exists rejects as missing', () => {
  const result = validateDraftTargets({
    targets: ['src/widget-parser.js', 'src/gone.js'],
    repoRoot,
    exists: (abs) => abs.endsWith('widget-parser.js'),
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.missing, ['src/gone.js']);
});

test('validateDraftTargets is ok when every target exists', () => {
  const result = validateDraftTargets({
    targets: ['src/widget-parser.js'],
    repoRoot,
    exists: realExists,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.missing, []);
});

test('checkEntryTargets: all cited paths missing but the intent resolves to an existing path is not invalid-premise', () => {
  const result = checkEntryTargets('Fix the widget-parser in `src/old-widget.js` so it handles empty input', {
    repoRoot,
    exists: (p) => p.endsWith('src/widget-parser.js'),
  });
  assert.equal(result.reasons.some((r) => r.startsWith('invalid-premise')), false);
  assert.ok(result.targets.includes('src/widget-parser.js'));
  assert.deepEqual(result.cited, ['src/old-widget.js']);
});

test('checkEntryTargets: all cited paths missing and the intent resolves to nothing returns invalid-premise', () => {
  const result = checkEntryTargets('Make the frobnication dashboard nicer, see `src/gone.js`', {
    repoRoot,
    exists: () => false,
  });
  assert.equal(result.verdict, 'suspect');
  assert.ok(result.reasons.some((r) => r.startsWith('invalid-premise')));
  assert.deepEqual(result.targets, []);
  assert.deepEqual(Object.keys(result).sort(), ['cited', 'reasons', 'targets', 'verdict']);
});

test('checkEntryTargets: a cited path under archive/ makes the entry suspect with an archive reason', () => {
  const result = checkEntryTargets('Port the flow in `TaxHarvest/archive/client-deliverables.js`', {
    repoRoot,
    exists: () => true,
  });
  assert.equal(result.verdict, 'suspect');
  assert.ok(result.reasons.some((r) => r.startsWith('cites retired code under archive/')));
  assert.equal(result.reasons.some((r) => r.startsWith('invalid-premise')), false);
});

test('checkEntryTargets: a cited path outside archive/ raises no archive reason', () => {
  const result = checkEntryTargets('Tidy `src/widget-parser.js` for the frobnication dashboard', {
    repoRoot,
    exists: () => true,
  });
  assert.equal(result.verdict, 'ok');
  assert.deepEqual(result.reasons, []);
});

test('checkEntryTargets: the dependency-ordering hazard phrasing alone makes the entry suspect', () => {
  const result = checkEntryTargets('Dependency-ordering hazard: the frobnication dashboard waits on an unmerged sibling', {
    repoRoot,
    exists: () => true,
  });
  assert.equal(result.verdict, 'suspect');
  assert.equal(result.reasons.length, 1);
  assert.ok(result.reasons[0].startsWith('describes a stacked hub piece'));
});

test('checkEntryTargets: the absent on the shared branch phrasing alone makes the entry suspect', () => {
  const result = checkEntryTargets('The frobnication dashboard module is absent on the shared branch', {
    repoRoot,
    exists: () => true,
  });
  assert.equal(result.verdict, 'suspect');
  assert.equal(result.reasons.length, 1);
  assert.ok(result.reasons[0].startsWith('describes a stacked hub piece'));
});

test('checkEntryTargets: a bare pending-merge hub id without a sequencing phrase is not suspect', () => {
  const result = checkEntryTargets('Finish the HUB0007 usage-fields fix, still pending-merge for the frobnication dashboard', {
    repoRoot,
    exists: () => true,
  });
  assert.equal(result.verdict, 'ok');
  assert.deepEqual(result.reasons, []);
});

test('checkEntryTargets: one cited path present and one missing is not invalid-premise', () => {
  const result = checkEntryTargets('Tidy the frobnication dashboard using `src/keep-me.js` and `src/gone.js`', {
    repoRoot,
    exists: (p) => p.endsWith('src/keep-me.js'),
  });
  assert.equal(result.reasons.some((r) => r.startsWith('invalid-premise')), false);
  assert.deepEqual(result.cited, ['src/keep-me.js', 'src/gone.js']);
});

test('isEnabled is false only when the kill switch env var is the literal false', () => {
  assert.equal(isEnabled({ AGENT_MANAGER_BRAIN_DUMP_TARGET_CHECK: 'false' }), false);
  assert.equal(isEnabled({}), true);
  assert.equal(isEnabled({ AGENT_MANAGER_BRAIN_DUMP_TARGET_CHECK: 'true' }), true);
});

test('checkEntryTargets: an unlistable repo fails open, so a cited path counts as present', () => {
  const missingRepo = path.join(tmpRoot, 'no-such-repo');
  const result = checkEntryTargets('Tidy the frobnication dashboard, see `src/gone.js`', {
    repoRoot: missingRepo,
  });
  assert.equal(result.reasons.some((r) => r.startsWith('invalid-premise')), false);
  assert.equal(result.verdict, 'ok');
  assert.deepEqual(result.cited, ['src/gone.js']);
});
