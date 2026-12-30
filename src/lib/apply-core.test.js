'use strict';

// Unit tests for assertStageableFiles (src/lib/apply-core.js) -- the pathspec guard added
// after a real live failure (2026-09-01, pipeline_forensics): a registered source whose
// artifact carried neither `file` nor `files` reached `git add [undefined]`, producing
// "fatal: pathspec 'undefined' did not match any files". apply-task.js:363 and
// lib/apply-main-batch.js:44 now call this guard before any git write; integration-level
// coverage already exists in src/apply-task.test.js, but the guard itself has no direct
// unit tests by its exported name and no t.mock.method-on-child_process proof that no
// subprocess is spawned on the bad shape. This file closes that gap.
//
// Run: node --test src/lib/apply-core.test.js  (or `npm test`)

const test = require('node:test');
const assert = require('node:assert/strict');
const { assertStageableFiles } = require('./apply-core.js');

const task = { id: 'guard-unit-1' };

test('assertStageableFiles throws "no target file path" when files is undefined', () => {
  assert.throws(() => assertStageableFiles(task, undefined), new RegExp(`task ${task.id}: no target file path`));
});

test('assertStageableFiles throws when files is the live failure shape [undefined]', () => {
  assert.throws(() => assertStageableFiles(task, [undefined]), /no target file path/);
});

test('assertStageableFiles throws when files is an empty array', () => {
  assert.throws(() => assertStageableFiles(task, []), /no target file path/);
});

test('assertStageableFiles throws when files contains an empty string', () => {
  assert.throws(() => assertStageableFiles(task, ['']), /no target file path/);
});

test('assertStageableFiles documents its exact boundary: only length 0 is rejected, not whitespace-only strings', () => {
  // The guard's real contract is `typeof f === 'string' && f.length > 0` -- a whitespace-only
  // string passes (it would be a valid, if odd, pathspec). Pin the actual behavior so a
  // silent tightening of the guard is visible in the diff/review, not silently accepted.
  assert.doesNotThrow(() => assertStageableFiles(task, ['   \n  ']));
});

test('assertStageableFiles throws when files contains a non-string element', () => {
  assert.throws(() => assertStageableFiles(task, [null]), /no target file path/);
});

test('assertStageableFiles accepts a single valid path (does not throw)', () => {
  assert.doesNotThrow(() => assertStageableFiles(task, ['src/foo.js']));
});

test('assertStageableFiles accepts multiple valid paths (does not throw)', () => {
  assert.doesNotThrow(() => assertStageableFiles(task, ['src/foo.js', 'src/bar.js']));
});

test('assertStageableFiles does not spawn a git subprocess on the bad shape (no child_process call at all)', (t) => {
  // The guard must short-circuit BEFORE any git subprocess; mock the child_process entry
  // points used by src/apply-task.js's git sequence and prove none was touched after the
  // throw. The guard throws for [undefined] -- the exact shape that used to reach git add.
  const cp = require('child_process');
  const spied = ['exec', 'execFile', 'execSync', 'spawn', 'spawnSync'].map((name) => {
    const spy = t.mock.method(cp, name, () => {
      throw new Error(`child_process.${name} was called -- the guard must throw before any git subprocess`);
    });
    return { name, spy };
  });
  assert.throws(() => assertStageableFiles(task, [undefined]), /no target file path/);
  for (const { name, spy } of spied) {
    assert.equal(spy.mock.callCount(), 0, `child_process.${name} must never be called when the guard throws`);
  }
});

// --- coAuthorTrailer, usesGroupB, applyCandidateSplit: branch coverage for the mutant check ---
const { coAuthorTrailer, usesGroupB, applyCandidateSplit } = require('./apply-core.js');
const registry = require('../task-source-registry.js');

test('coAuthorTrailer: a claude: model yields the Claude trailer', () => {
  assert.equal(coAuthorTrailer({ draftModel: 'claude:opus-x' }), 'Co-Authored-By: Claude (opus-x) <noreply@anthropic.com>');
});

test('coAuthorTrailer: a hyphen-form claude- model yields the Claude trailer with the full model name', () => {
  assert.equal(coAuthorTrailer({ draftModel: 'claude-haiku-5-5' }), 'Co-Authored-By: Claude (claude-haiku-5-5) <noreply@anthropic.com>');
  assert.equal(coAuthorTrailer({ draftModel: 'claude-sonnet-5-5' }), 'Co-Authored-By: Claude (claude-sonnet-5-5) <noreply@anthropic.com>');
  assert.equal(coAuthorTrailer({ draftModel: 'claude-opus-5-5' }), 'Co-Authored-By: Claude (claude-opus-5-5) <noreply@anthropic.com>');
});

test('coAuthorTrailer: the colon-form claude:sonnet still yields Claude (sonnet)', () => {
  assert.equal(coAuthorTrailer({ draftModel: 'claude:sonnet' }), 'Co-Authored-By: Claude (sonnet) <noreply@anthropic.com>');
});

test('coAuthorTrailer: a tagged local model such as ornith:35b keeps the Local Model line', () => {
  assert.equal(coAuthorTrailer({ draftModel: 'ornith:35b' }), 'Co-Authored-By: Local Model (ornith:35b) <noreply@agent-manager.local>');
});

test('coAuthorTrailer: a named local model is named in the trailer', () => {
  assert.equal(coAuthorTrailer({ draftModel: 'qwen3.8:27b-q4_K_M' }), 'Co-Authored-By: Local Model (qwen3.8:27b-q4_K_M) <noreply@agent-manager.local>');
});

test('coAuthorTrailer: ornith, local, empty and missing models give the plain Local Model trailer', () => {
  const plain = 'Co-Authored-By: Local Model <noreply@agent-manager.local>';
  assert.equal(coAuthorTrailer({ draftModel: 'ornith' }), plain);
  assert.equal(coAuthorTrailer({ draftModel: 'local' }), plain);
  assert.equal(coAuthorTrailer({ draftModel: '' }), plain);
  assert.equal(coAuthorTrailer({}), plain);
});

test('usesGroupB: true when the task source is not registered', () => {
  registry.clearRegistry();
  assert.equal(usesGroupB({ id: 'u1', source: 'no-such-source-xyz' }), true);
});

test('usesGroupB: false when the registered source has an apply function', () => {
  registry.clearRegistry();
  registry.registerTaskSource('fake-apply-src', { apply: () => ({ file: 'x' }) });
  assert.equal(usesGroupB({ id: 'u2', source: 'fake-apply-src' }), false);
});

test('usesGroupB: true when the registered source has no apply function', () => {
  registry.clearRegistry();
  registry.registerTaskSource('fake-noapply-src', { candidatesPath: () => 'x.md' });
  assert.equal(usesGroupB({ id: 'u3', source: 'fake-noapply-src' }), true);
});

test('applyCandidateSplit: throws naming the task and source when the source has no candidatesPath', () => {
  registry.clearRegistry();
  const task = { id: 'split-1', source: 'fake-split-src', candidateSplitProposals: [{ title: 'a', problem: 'p', solution: 's' }] };
  assert.throws(() => applyCandidateSplit(task, {}), (err) => err.message.includes('task split-1') && err.message.includes('"fake-split-src"'));
});

// Loads apply-core.js with apply-group-a's applyArchDiscoveryCandidates replaced by `stub`, so the markdown it builds can be inspected.
function loadApplyCoreWithStub(stub) {
  const ag = require('../apply-group-a.js');
  const orig = ag.applyArchDiscoveryCandidates;
  const corePath = require.resolve('./apply-core.js');
  ag.applyArchDiscoveryCandidates = stub;
  delete require.cache[corePath];
  try {
    return require(corePath);
  } finally {
    ag.applyArchDiscoveryCandidates = orig;
    delete require.cache[corePath];
  }
}

function captureSplitMarkdown(proposals) {
  const seen = [];
  const core = loadApplyCoreWithStub((args) => {
    seen.push(args);
    return { file: 'Docs/x.md', candidateCount: proposals.length, candidateIds: [] };
  });
  registry.clearRegistry();
  core.applyCandidateSplit({ id: 'split-2', source: 'fake-split-src', candidateSplitProposals: proposals }, { candidatesPath: () => 'Docs/x.md' });
  return seen[0].implementResponse;
}

test('applyCandidateSplit: dependsOn 0 emits Depends-On-Index: 0 (integer check, not truthiness)', () => {
  const md = captureSplitMarkdown([{ title: 'A', problem: 'p', solution: 's' }, { title: 'B', problem: 'p2', solution: 's2', dependsOn: 0 }]);
  assert.match(md, /^Depends-On-Index: 0$/m);
});

test('applyCandidateSplit: no dependsOn emits no Depends-On-Index line', () => {
  const md = captureSplitMarkdown([{ title: 'A', problem: 'p', solution: 's' }]);
  assert.doesNotMatch(md, /Depends-On-Index/);
});

test('applyCandidateSplit: Split-Depth is emitted only for a truthy splitDepth', () => {
  const md = captureSplitMarkdown([{ title: 'A', problem: 'p', solution: 's', splitDepth: 0 }, { title: 'B', problem: 'p', solution: 's', splitDepth: 1 }]);
  assert.equal(md.match(/Split-Depth: /g).length, 1);
  assert.match(md, /Split-Depth: 1/);
});

test('applyCandidateSplit: a missing benefits defaults to (not specified) and files are emitted when given', () => {
  const md = captureSplitMarkdown([{ title: 'A', problem: 'p', solution: 's', files: 'src/a.js' }]);
  assert.match(md, /Benefits:\n\(not specified\)/);
  assert.match(md, /Files: src\/a\.js/);
  assert.match(md, /### AC-1 · A/);
});
