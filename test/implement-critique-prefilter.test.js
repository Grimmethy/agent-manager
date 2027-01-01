'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
// getConfig() requires this env var; point it at this repo so the checkers see a real root.
process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || path.resolve(__dirname, '..');
const guard = require('../src/draft-file-guard.js');
const { applyAdvisoryPreFilters, runCritiqueAndRevision } = require('../src/lib/implement-critique.js');
const { getConfig } = require('../src/config.js');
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

test('a checker that reports nothing missing keeps the flags array identity and adds no flag', () => {
  const orig = guard.missingFileCheck;
  guard.missingFileCheck = () => ({ missing: [] });
  try {
    const flags = [];
    const task = { implementResponse: 'edits src/a.js', preFilterFlags: flags };
    applyAdvisoryPreFilters(task);
    assert.strictEqual(task.preFilterFlags, flags);
    assert.strictEqual(flags.length, 0);
  } finally {
    guard.missingFileCheck = orig;
  }
});

test('a missing file is flagged when the task has no preFilterFlags array yet', () => {
  const orig = guard.missingFileCheck;
  guard.missingFileCheck = () => ({ missing: ['src/nope.js'] });
  try {
    const task = { implementResponse: 'edits src/nope.js' };
    applyAdvisoryPreFilters(task);
    const flags = task.preFilterFlags.filter((f) => f.type === 'missing-file');
    assert.strictEqual(flags.length, 1);
    assert.strictEqual(flags[0].detail, 'src/nope.js');
  } finally {
    guard.missingFileCheck = orig;
  }
});

test('an existing flag with the same detail but a different type does not suppress missing-file', () => {
  const orig = guard.missingFileCheck;
  guard.missingFileCheck = () => ({ missing: ['src/nope.js'] });
  try {
    const before = [{ type: 'imprecise-file-path', detail: 'src/nope.js' }];
    const task = { implementResponse: 'edits src/nope.js', preFilterFlags: before };
    applyAdvisoryPreFilters(task);
    assert.strictEqual(task.preFilterFlags.filter((f) => f.type === 'missing-file').length, 1);
    assert.strictEqual(task.preFilterFlags.filter((f) => f.type === 'imprecise-file-path').length, 1);
  } finally {
    guard.missingFileCheck = orig;
  }
});

test('a missing-file flag already present is not re-added and keeps the array identity', () => {
  const orig = guard.missingFileCheck;
  guard.missingFileCheck = () => ({ missing: ['src/nope.js'] });
  try {
    const flags = [{ type: 'missing-file', detail: 'src/nope.js' }];
    const task = { implementResponse: 'edits src/nope.js', preFilterFlags: flags };
    applyAdvisoryPreFilters(task);
    assert.strictEqual(task.preFilterFlags, flags);
    assert.strictEqual(flags.length, 1);
  } finally {
    guard.missingFileCheck = orig;
  }
});

test('the missing-file checker receives the implement response, repoRoot and grepAllowedDirs', () => {
  const orig = guard.missingFileCheck;
  let args = null;
  guard.missingFileCheck = (...a) => { args = a; return { missing: [] }; };
  try {
    const task = { implementResponse: 'edits src/a.js', preFilterFlags: [] };
    applyAdvisoryPreFilters(task);
    const cfg = getConfig();
    assert.ok(args, 'checker was not called');
    assert.strictEqual(args[0], 'edits src/a.js');
    assert.strictEqual(args[1], cfg.repoRoot);
    assert.deepStrictEqual(args[2], Array.isArray(cfg.grepAllowedDirs) ? cfg.grepAllowedDirs : []);
  } finally {
    guard.missingFileCheck = orig;
  }
});

test('a checker failure warns with the missing-file check label', () => {
  const origCheck = guard.missingFileCheck;
  const origWarn = console.warn;
  const warned = [];
  guard.missingFileCheck = () => { throw new Error('boom'); };
  console.warn = (...args) => { warned.push(args); };
  try {
    applyAdvisoryPreFilters({ implementResponse: 'edits src/a.js', preFilterFlags: [] });
    assert.ok(warned.length >= 1);
    assert.ok(String(warned[0][0]).includes('missing-file check failed'));
  } finally {
    guard.missingFileCheck = origCheck;
    console.warn = origWarn;
  }
});
