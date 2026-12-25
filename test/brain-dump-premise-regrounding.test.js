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
const { checkEntryTargets } = require('../src/brain-dump-target-check.js');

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
