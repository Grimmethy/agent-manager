'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// The false 'high, retire' flags found by hand on 2026-11-30 (20 sampled, none right). One test per kind, each with the text shape of the live task.
//
// Run: node --test src/staleness-false-retire.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { invalidPremiseSignal, alreadyImplementedSignal, extractCreatedSymbols, symbolDefinedInRepo, isRepairTask, studiesOutsideRepo, titleSaysCreate } = require('./staleness-audit-signals.js');
const { titlesNameDifferentWork, findDuplicateTask } = require('./staleness-audit-dedup.js');
const { classifyStaleTask } = require('./adhoc-staleness-flag.js');

// A real git repository: symbolDefinedInRepo uses git grep.
function makeRepo(files) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-false-retire-'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), body);
  }
  const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'x');
  return repo;
}
const task = (title, rawText, over = {}) => ({ id: 'adhoc-x-1', title, source: 'manual', promptContext: { rawText }, history: [], ...over });

test('a piece whose title says it creates or writes something is not an invalid premise because its Files line names absent files', () => {
  const repo = makeRepo({ 'src/other.js': 'x\n' });
  const create = task('HUB0804 · 1/4 · Create the one-time unleased pending report module', 'Build the report.\nFiles: src/unleased-pending-report.js', { id: 'HUB0804-01-x' });
  const write = task('HUB0013 · 2/2 · Write the compactLedger test suite with six node:test cases', 'Six cases.\nFiles: src/ledger-compact.test.js', { id: 'HUB0013-02-x' });
  assert.equal(invalidPremiseSignal(repo, create).hit, false);
  assert.equal(invalidPremiseSignal(repo, write).hit, false);
  assert.equal(titleSaysCreate(create), true);
});

test('a piece that MODIFIES a file its Files line names, when that file is absent, is still an invalid premise; so is "Add models" (add edits an existing file)', () => {
  const repo = makeRepo({ 'python/dashboard/routes/task.py': 'x\n' });
  const modify = task('HUB0310 · 3/4 · Modify routes.py for project query parameter', 'Read the project argument.\nFiles: python/dashboard/routes.py', { id: 'HUB0310-03-x' });
  const got = invalidPremiseSignal(repo, modify);
  assert.equal(got.hit, true);
  assert.match(got.evidence[0], /Files line names is absent from the repo: python\/dashboard\/routes\.py/);
  assert.equal(invalidPremiseSignal(repo, task('Add models', 'Edit the schema.\nFiles: prisma/schema.prisma')).hit, true);
  assert.equal(titleSaysCreate(task('Add models', '')), false);
});

test('a study of another repository (deep dive, architecture import) is never an invalid premise: the files it names live there', () => {
  const repo = makeRepo({ 'src/other.js': 'x\n' });
  const dive = task('Deep dive: bytedance/deer-flow — frontend/src/core/subagent-batches', 'Read types.ts and compare it with our batching.', { id: 'deep-dive-bytedance-deer-flow-63' });
  assert.equal(invalidPremiseSignal(repo, dive).hit, false);
  assert.equal(invalidPremiseSignal(repo, task('Import the loader pattern', 'See loader.py upstream.', { id: 'arch-import-tencent-contextpilot-34' })).hit, false);
  assert.equal(studiesOutsideRepo(task('Fix types.ts', 'x')), false);
  assert.equal(invalidPremiseSignal(repo, task('Fix the batching types', 'The bug is in types.ts.')).hit, true, 'an ordinary task naming only an absent file still fires');
});

test('a name that follows a preposition or a clause break is where the work happens, not a thing to create', () => {
  assert.deepEqual(extractCreatedSymbols('Files: (none in the closed set implement this; recommend in prose — wire into the `local-draft.js` decompose path).'), []);
  assert.deepEqual(extractCreatedSymbols('even after the logging fix, if the write to `provenance.md` fails the review file is still written'), []);
  assert.deepEqual(extractCreatedSymbols('Add tests for `parsePrice`: the empty string case'), []);
  assert.deepEqual(extractCreatedSymbols('Create `src/report.js` and add a new helper `buildReport`'), ['src/report.js', 'buildReport']);
  assert.deepEqual(extractCreatedSymbols('Introduce the function `leaseFor`'), ['leaseFor']);
});

test('"already defined" needs a real definition: not a require, not a local variable, not anything in a test file', () => {
  const repo = makeRepo({
    'scripts/backfill.js': "const path = require('path');\nfunction main() {\n  const total = 1;\n  return total;\n}\n",
    'src/widget.test.js': 'function onlyInATest() {}\n',
    'src/real.js': 'const makeLease = (x) => x;\nasync function runSweep() {}\nexport const shaped = function () {};\n',
    'python/mod.py': 'class Thing:\n    def method_here(self):\n        pass\n',
  });
  assert.equal(symbolDefinedInRepo(repo, 'path'), null);
  assert.equal(symbolDefinedInRepo(repo, 'total'), null);
  assert.equal(symbolDefinedInRepo(repo, 'onlyInATest'), null);
  assert.equal(symbolDefinedInRepo(repo, 'makeLease'), 'src/real.js');
  assert.equal(symbolDefinedInRepo(repo, 'runSweep'), 'src/real.js');
  assert.equal(symbolDefinedInRepo(repo, 'shaped'), 'src/real.js');
  assert.equal(symbolDefinedInRepo(repo, 'method_here'), 'python/mod.py');
  assert.equal(alreadyImplementedSignal(repo, task('Routes', 'Read the argument, then create `path` handling in the route.')).strong, false);
  assert.equal(alreadyImplementedSignal(repo, task('Lease', 'Add a helper `makeLease`.')).strong, true);
});

test('a repair task is never "already implemented": the name it mentions exists because the branch it repairs added it', () => {
  const repo = makeRepo({ 'src/xp.js': 'function xpFor(level) { return level; }\n' });
  const byTitle = task('Repair agent/arch-review-ac-456: its own tests fail where the base\'s pass', 'Add `xpFor` to the index re-exports so the suite passes.');
  const byText = task('Fix the branch', 'REPAIR TASK for the existing branch agent/x (head abc). Add `xpFor` to the re-exports.');
  assert.equal(isRepairTask(byTitle), true);
  assert.equal(alreadyImplementedSignal(repo, byTitle).strong, false);
  assert.equal(alreadyImplementedSignal(repo, byText).strong, false);
  assert.equal(alreadyImplementedSignal(repo, task('Add xp', 'Add `xpFor` to compute the level.')).strong, true, 'the same text as an ordinary task still fires');
});

test('titles that name different work: steps of a series and studies of different parts differ; a reworded title does not', () => {
  const d = (a, b) => titlesNameDifferentWork({ title: a }, { title: b });
  assert.equal(d('Publish a code bundle when master changes (wok side, no transport)', 'Apply a published code bundle on a node (no restarts)'), true);
  assert.equal(d('IntakeReel I5 renderer: an EDL becomes ffmpeg commands for a vertical reel', 'IntakeReel I4 edit planner: activity, talk segments and item markers become an EDL'), true);
  assert.equal(d('Deep dive: semantica-agi/semantica — explorer', 'Deep dive: semantica-agi/semantica — conflicts'), true);
  assert.equal(d('Fix the retry loop in apply', 'Fix the retry loop in apply (again)'), false);
  assert.equal(d('Deep dive: a/b — explorer', 'deep dive: a/b — Explorer'), false);
  assert.equal(d('Same title', 'same title'), false);
  assert.equal(d('', 'Anything'), false, 'no title: no claim');
});

test('a done task with the same text but a different title is reported for review at medium confidence, never stamped high and retire; the same title still is', () => {
  const body = 'CONTRACT: bundles are tar files named by commit, listed in bundles.json, verified by sha256 before use, kept three deep, never applied while a lane drafts. Publish side and apply side share this.';
  const mine = task('Publish a code bundle when master changes (wok side, no transport)', body, { id: 'adhoc-publish-1' });
  const sibling = { ...task('Apply a published code bundle on a node (no restarts)', body, { id: 'adhoc-apply-2' }), state: 'done' };
  mine.promptContext = { ...(mine.promptContext || {}), newFile: 'src/bundle.js' };
  sibling.promptContext = { ...(sibling.promptContext || {}), newFile: 'src/bundle.js' };
  const dup = findDuplicateTask(mine, [sibling]);
  assert.equal(dup && dup.id, 'adhoc-apply-2');
  assert.equal(dup.titlesDiffer, true);
  const flag = classifyStaleTask({ task: mine, reasons: ['duplicate-of'], duplicateOf: { ...dup, record: sibling }, evidence: [] });
  assert.deepEqual([flag.reason, flag.disposition, flag.confidence], ['duplicate-of', 'review', 'medium']);
  const same = findDuplicateTask(mine, [{ ...sibling, title: mine.title }]);
  assert.equal(same.titlesDiffer, undefined);
  const flag2 = classifyStaleTask({ task: mine, reasons: ['duplicate-of'], duplicateOf: { ...same, record: { ...sibling, title: mine.title } }, evidence: [] });
  assert.deepEqual([flag2.disposition, flag2.confidence], ['retire', 'high']);
});
