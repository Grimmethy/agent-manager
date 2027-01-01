'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
// getConfig() requires this env var; point it at this repo so the checkers see a real root.
process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || path.resolve(__dirname, '..');
const guard = require('../src/draft-file-guard.js');
const { applyAdvisoryPreFilters, runCritiqueAndRevision } = require('../src/lib/implement-critique.js');
const { registerTaskSource } = require('../src/task-source-registry.js');

test('a missing file named in the response adds one missing-file flag, and a second run adds no duplicate', () => {
  const orig = guard.missingFileCheck;
  guard.missingFileCheck = () => ({ missing: ['src/nope.js'] });
  try {
    const task = { implementResponse: 'edits src/nope.js', preFilterFlags: [] };
    applyAdvisoryPreFilters(task);
    applyAdvisoryPreFilters(task);
    const flags = task.preFilterFlags.filter((f) => f.type === 'missing-file');
    assert.strictEqual(flags.length, 1);
    assert.strictEqual(flags[0].detail, 'src/nope.js');
  } finally {
    guard.missingFileCheck = orig;
  }
});

test('when the missing-file checker throws, the helper does not throw, keeps flags, and calls console.warn', () => {
  const origCheck = guard.missingFileCheck;
  const origWarn = console.warn;
  const warned = [];
  guard.missingFileCheck = () => { throw new Error('boom'); };
  console.warn = (...args) => { warned.push(args); };
  try {
    const before = [{ type: 'imprecise-file-path', detail: 'x' }];
    const task = { implementResponse: 'edits src/a.js', preFilterFlags: before };
    assert.doesNotThrow(() => applyAdvisoryPreFilters(task));
    assert.deepStrictEqual(task.preFilterFlags, before);
    assert.ok(warned.length >= 1, 'expected console.warn to be called');
  } finally {
    guard.missingFileCheck = origCheck;
    console.warn = origWarn;
  }
});

test('an advisory-prose source returns from runCritiqueAndRevision before the pre-filters run', async () => {
  const origCheck = guard.missingFileCheck;
  let called = 0;
  guard.missingFileCheck = () => { called++; return { missing: ['src/nope.js'] }; };
  try {
    registerTaskSource('prefilter_advisory_probe', { priority: 10, next: () => null, advisoryProse: true });
    const task = { source: 'prefilter_advisory_probe', implementResponse: 'edits src/nope.js', preFilterFlags: [] };
    await runCritiqueAndRevision(task, { maybeLocked: () => false });
    assert.strictEqual(called, 0);
    assert.deepStrictEqual(task.preFilterFlags, []);
  } finally {
    guard.missingFileCheck = origCheck;
  }
});
