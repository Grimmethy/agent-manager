'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveAcceptanceCriteria, tagInventedIdentifiers } = require('./acceptance-criteria.js');

const NL = String.fromCharCode(10);
const PLAN = ['plan text', '', 'CRITERIA:', '- `realFn` returns 1', '- `madeUpThing` exists'].join(NL);

test('a name the repo has but the request does not mention stays unmarked', () => {
  const task = { promptContext: { rawText: 'fix other' }, planResponse: ['Do the step.', '', 'CRITERIA:', '- `realFn` returns 1'].join(NL) };
  const r = resolveAcceptanceCriteria(task, { isInRepo: (t) => t === 'realFn' });
  assert.deepEqual(r.criteria, ['`realFn` returns 1']);
  assert.equal(r.invented, undefined);
});

test('an invented name is tagged with backticks removed, and its original text is listed in invented', () => {
  const task = { promptContext: { rawText: 'fix realFn' }, planResponse: PLAN };
  const r = resolveAcceptanceCriteria(task, { isInRepo: () => false });
  assert.equal(r.criteria.length, 2);
  assert.equal(r.criteria[0], '`realFn` returns 1');
  assert.ok(r.criteria[1].includes('invented identifier'));
  assert.ok(!r.criteria[1].includes('`madeUpThing`'));
  assert.ok(r.criteria[1].includes('madeUpThing exists'));
  assert.deepEqual(r.invented, ['`madeUpThing` exists']);
});

test('a criterion that is only an invented name is tagged, never dropped', () => {
  for (const c of ['`madeUpThing`', '`ZZ_MAX_RETRIES` = 3', '`src/zz.test.js`']) {
    const task = { planResponse: ['Do the step.', '', 'CRITERIA:', '- ' + c].join(NL) };
    const r = resolveAcceptanceCriteria(task, { isInRepo: () => false });
    assert.equal(r.criteria.length, 1, c);
    assert.ok(r.criteria[0].startsWith('[invented identifier: '), c);
    assert.deepEqual(r.invented, [c]);
  }
});

test('the tag never makes an older filter drop the criterion (a name that looks like a git command)', () => {
  const c = 'the row is in the main list next to `merge-zzbadge`';
  const task = { planResponse: ['Do the step.', '', 'CRITERIA:', '- ' + c].join(NL) };
  assert.deepEqual(resolveAcceptanceCriteria(task).criteria, [c]);
  const r = resolveAcceptanceCriteria(task, { isInRepo: () => false });
  assert.equal(r.criteria.length, 1);
  assert.match(r.criteria[0], /merge-zzbadge/);
});

test('a plan with no steps (named-change skip: criteria, or principles and criteria) is not checked', () => {
  for (const head of [[], ['## Principles', 'P-4: every failure has a response', '']]) {
    const task = { planResponse: [...head, 'CRITERIA:', '- `zzApplyNavOrder` is called in src/a.js'].join(NL) };
    const r = resolveAcceptanceCriteria(task, { isInRepo: () => false });
    assert.deepEqual(r, { criteria: ['`zzApplyNavOrder` is called in src/a.js'], source: 'plan-derived', afterMergeChecks: [] });
  }
});

test('names in the title and in text after the criteria block are known; a longer or shorter name is not the same name', () => {
  const plan = ['Step.', '', 'CRITERIA:', '- `fromTitle` works', '- `fromUnits` works', '- `fromTitl` works', '', 'UNITS:', '- add `fromUnits`'].join(NL);
  const r = resolveAcceptanceCriteria({ title: 'Add fromTitle', promptContext: { rawText: 'text' }, planResponse: plan }, { isInRepo: () => false });
  assert.deepEqual(r.invented, ['`fromTitl` works']);
});

test('a dotted name is known by its last part; true, null and numbers are never names', () => {
  const r = tagInventedIdentifiers(['`obj.realFn` runs', '`obj.fakeFn` runs', 'returns `true`, `null` or `42`'], { requestText: '', isInRepo: (t) => t === 'realFn' });
  assert.deepEqual(r.invented, ['`obj.fakeFn` runs']);
});

test('the real git lookup: tracked text, a tracked path and a media type are found, an outside path does not stop the check, no repo is reported', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invented-'));
  try {
    execFileSync('git', ['init', '-q', dir]);
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'real.js'), "function realFn() { return 'application/json'; }");
    execFileSync('git', ['-C', dir, 'add', '.']);
    const list = ['`realFn` runs', '`src/real.js` exists', 'answers `application/json`', '`../outside/x.js` is read', '`zzNone` runs'];
    const r = tagInventedIdentifiers(list, { requestText: '', repoRoot: dir });
    assert.equal(r.skipped, undefined);
    assert.deepEqual(r.invented, ['`../outside/x.js` is read', '`zzNone` runs']);
    const none = tagInventedIdentifiers(list, { requestText: '', repoRoot: path.join(dir, 'missing') });
    assert.deepEqual(none.criteria, list);
    assert.ok(none.skipped);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a git lookup that cannot run is reported, also when every name is a plain word', () => {
  const list = ['`zzPlain` runs'];
  const r = tagInventedIdentifiers(list, { requestText: '', repoRoot: path.join(os.tmpdir(), 'no-such-repo-zz') });
  assert.deepEqual(r.criteria, list);
  assert.deepEqual(r.invented, []);
  assert.ok(r.skipped);
});

test('a section right after the criteria, with no blank line, and a plan with CRLF line ends are read as plan text', () => {
  const plan = ['Step.', '', 'CRITERIA:', '- `newFn` works', 'UNITS:', '- add `newFn` to src/a.js'];
  for (const end of [NL, '\r\n']) {
    const r = resolveAcceptanceCriteria({ title: 't', planResponse: plan.join(end) }, { isInRepo: () => false });
    assert.equal(r.invented, undefined, JSON.stringify(end));
    assert.equal(r.criteria.length, 1);
  }
});

test('a name found as a whole word later in the request is known, and bare numeric literals are never names', () => {
  const r = tagInventedIdentifiers(['`realFn` returns 1', 'returns `3.5` or `-3` or `-0.25`'], { requestText: 'realFnX then realFn', isInRepo: () => false });
  assert.equal(r.invented.length, 0, JSON.stringify(r.invented));
  assert.equal(r.criteria[0], '`realFn` returns 1');
});

// Runs the real draft step on a repo with a package.json and no node_modules, where criteria that need a JS toolchain are dropped.
function draftStep(planLines, { git = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invented-draft-'));
  try {
    if (git) execFileSync('git', ['init', '-q', dir]);
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x"}');
    fs.writeFileSync(path.join(dir, 'real.js'), 'function realFn() {}');
    if (git) execFileSync('git', ['-C', dir, 'add', '.']);
    const code = `const t = { title: 'change it', promptContext: { rawText: 'change it' }, planResponse: process.argv[1] };
      require(${JSON.stringify(path.join(__dirname, 'local-draft.js'))}).applyPlanAcceptanceCriteria(t);
      process.stdout.write('@@' + JSON.stringify({ criteria: t.acceptanceCriteria, history: (t.history || []).map((h) => h.detail) }));`;
    const env = { ...process.env, AGENT_MANAGER_REPO_ROOT: dir, AGENT_MANAGER_PIPELINE_DIR: dir };
    return JSON.parse(execFileSync(process.execPath, ['-e', code, planLines.join(NL)], { encoding: 'utf8', env }).split('@@')[1]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the draft step: the toolchain filter reads the criterion before the tag, so a tag never makes it drop one', () => {
  const r = draftStep(['Do the step.', '', 'CRITERIA:', '- `yarn` lockfile is not added', '- the lock from `pnpm` stays out', '- `realFn` runs', '- `npm run build` passes']);
  assert.equal(r.criteria.length, 3, JSON.stringify(r));
  assert.equal(r.criteria[0], '`yarn` lockfile is not added');
  assert.match(r.criteria[1], /^\[invented identifier: pnpm /);
  assert.equal(r.criteria[2], '`realFn` runs');
  assert.ok(r.history.some((h) => /^dropped 1 /.test(h)), JSON.stringify(r.history));
  assert.ok(r.history.some((h) => /^1 plan-derived .*none dropped/.test(h)), JSON.stringify(r.history));
});

test('the draft step says in the history when the lookup could not run', () => {
  const r = draftStep(['Do the step.', '', 'CRITERIA:', '- `zzPlain` runs'], { git: false });
  assert.deepEqual(r.criteria, ['`zzPlain` runs']);
  assert.ok(r.history.some((h) => /check skipped \(lookup failed/.test(h)), JSON.stringify(r.history));
});

test('no repoRoot and no lookup: criteria are exactly as without the guard', () => {
  const task = { promptContext: { rawText: 'fix realFn' }, planResponse: PLAN };
  const r = resolveAcceptanceCriteria(task);
  assert.deepEqual(r, { criteria: ['`realFn` returns 1', '`madeUpThing` exists'], source: 'plan-derived', afterMergeChecks: [] });
});

test('a throwing lookup leaves criteria unchanged and reports the skip', () => {
  const task = { promptContext: { rawText: 'fix realFn' }, planResponse: PLAN };
  const r = resolveAcceptanceCriteria(task, { isInRepo: () => { throw new Error('git failed'); } });
  assert.deepEqual(r.criteria, ['`realFn` returns 1', '`madeUpThing` exists']);
  assert.equal(r.invented, undefined);
  assert.match(r.inventedSkipped, /git failed/);
});

test('promptContext criteria are never tagged or dropped, even with an unknown name', () => {
  const task = { promptContext: { rawText: 'fix realFn', acceptanceCriteria: ['`madeUpThing` exists'] } };
  const r = resolveAcceptanceCriteria(task, { isInRepo: () => false });
  assert.deepEqual(r, { criteria: ['`madeUpThing` exists'], source: 'promptContext', afterMergeChecks: [] });
});

test('a name the plan steps introduce stays unmarked, a name only in the criteria is tagged', () => {
  const plan = ['Add `applyNavOrder` to the list.', '', 'CRITERIA:', '- `applyNavOrder` returns a sorted list', '- `zzzNotThere` exists'].join(NL);
  const task = { promptContext: { rawText: 'fix nav' }, planResponse: plan };
  const r = resolveAcceptanceCriteria(task, { isInRepo: () => false });
  assert.equal(r.criteria[0], '`applyNavOrder` returns a sorted list');
  assert.ok(r.criteria[1].includes('invented identifier'));
  assert.deepEqual(r.invented, ['`zzzNotThere` exists']);
});

test('a criterion naming a web address is unchanged and the lookup is never called with it', () => {
  const calls = [];
  const task = { promptContext: { rawText: 'fix chat' }, planResponse: ['Do the step.', '', 'CRITERIA:', '- `/api/chat` returns 200'].join(NL) };
  const r = resolveAcceptanceCriteria(task, { isInRepo: (t) => { calls.push(t); return false; } });
  assert.deepEqual(r.criteria, ['`/api/chat` returns 200']);
  assert.equal(r.invented, undefined);
  assert.ok(!calls.includes('/api/chat'));
});

test('a name the criterion says must not appear is not tagged', () => {
  const r = tagInventedIdentifiers(['`num_ctx` and `keep_alive` do not appear in the request body', 'the test does not use `PYTEST`'], { requestText: '', isInRepo: () => false });
  assert.deepEqual(r.invented, []);
});

test('a quoted sample value given as an example is not tagged', () => {
  const r = tagInventedIdentifiers(["the input '`HUB0422-01`' is rejected", "the example '`HUB1312-01`' is rejected", "the input '`HUB1131-01`' is rejected", "the role '`nonexistent-role`' is rejected"], { requestText: '', isInRepo: () => false });
  assert.deepEqual(r.invented, []);
});

test('a path written another way (./x.js) is found by its file name when the exact path is not tracked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invented-path-'));
  try {
    execFileSync('git', ['init', '-q', dir]);
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'implementation-response-classifier.js'), 'module.exports = {};');
    execFileSync('git', ['-C', dir, 'add', '.']);
    const r = tagInventedIdentifiers(['`./implementation-response-classifier.js` is read', '`./zz-missing-file.js` is read'], { requestText: '', repoRoot: dir });
    assert.equal(r.skipped, undefined);
    assert.deepEqual(r.invented, ['`./zz-missing-file.js` is read']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a literal invented-identifier tag in a plan bullet is removed before the guard, so only the harness sets it', () => {
  const plan = ['Do the step.', '', 'CRITERIA:', '- [invented identifier: fakeName (not in the request, the plan steps or the repo; meet the intent with the real name)] `realFn` returns 1'].join(NL);
  const r = resolveAcceptanceCriteria({ promptContext: { rawText: 'fix realFn' }, planResponse: plan }, { isInRepo: () => true });
  assert.deepEqual(r.criteria, ['`realFn` returns 1']);
  assert.equal(r.invented, undefined);
});

test('a backticked test name in neither the request nor the repo is still tagged', () => {
  const r = tagInventedIdentifiers(['the test `testHUB1135_03` passes'], { requestText: 'fix the retry loop', isInRepo: () => false });
  assert.deepEqual(r.invented, ['the test `testHUB1135_03` passes']);
});

test('a name in a clause after a negated clause is judged by its own clause: an unknown name is tagged, a name in a negated clause is not', () => {
  const c = 'the output does not include `oldName`; `newFn` returns 1';
  const r = tagInventedIdentifiers([c], { requestText: '', isInRepo: () => false });
  assert.equal(r.criteria.length, 1);
  assert.ok(r.criteria[0].includes('invented identifier'));
  assert.deepEqual(r.invented, [c]);
  const kept = tagInventedIdentifiers(['`knownFn` returns 1; the output does not include `oldName`'], { requestText: '', isInRepo: (t) => t === 'knownFn' });
  assert.deepEqual(kept.invented, []);
});

// Runs applyNamedChangePlanSkip in a child process on a git repo with src/a.js (exports realFn), once per plan text, and returns the criteria after each pass.
function namedSkipPasses(plans) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invented-skip-'));
  try {
    execFileSync('git', ['init', '-q', dir]);
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'function realFn() {}');
    execFileSync('git', ['-C', dir, 'add', '.']);
    const code = `const t = { id: 'named-skip-pass', source: 'adhoc', title: 'change it', promptContext: { rawText: 'change it' }, history: [] };
      const { applyNamedChangePlanSkip, applyPlanAcceptanceCriteria } = require(${JSON.stringify(path.join(__dirname, 'local-draft.js'))});
      const out = [];
      const [first, second] = JSON.parse(process.argv[1]);
      t.planResponse = first;
      applyPlanAcceptanceCriteria(t);
      const a = t.acceptanceCriteria;
      t.planResponse = second;
      applyNamedChangePlanSkip(t, {}, (p) => p === 'src/a.js');
      process.stdout.write('@@' + JSON.stringify([a, t.acceptanceCriteria]));`;
    const env = { ...process.env, AGENT_MANAGER_REPO_ROOT: dir, AGENT_MANAGER_PIPELINE_DIR: dir };
    return JSON.parse(execFileSync(process.execPath, ['-e', code, JSON.stringify(plans)], { encoding: 'utf8', env }).split('@@')[1]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const namedPlan = (c) => ['Do the step.', '', 'CRITERIA:', '- ' + c].join(NL);
const stepPlan = (c) => ['Add the export to src/a.js.', '', 'CRITERIA:', '- ' + c].join(NL);

test('a retry through the named-change skip keeps the mark an earlier pass put on a criterion', () => {
  const [first, second] = namedSkipPasses([stepPlan('`zzFake` is exported by src/a.js'), namedPlan('`zzFake` is exported by src/a.js')]);
  assert.match(first[0], /^\[invented identifier: /, JSON.stringify(first));
  assert.equal(second[0], first[0], JSON.stringify(second));
});

test('a criterion that was never marked stays plain through the named-change skip', () => {
  const [first, second] = namedSkipPasses([stepPlan('`realFn` is exported by src/a.js'), namedPlan('`realFn` is exported by src/a.js')]);
  assert.equal(first[0], '`realFn` is exported by src/a.js');
  assert.equal(second[0], '`realFn` is exported by src/a.js');
});

test('a carried mark is dropped when the criterion wording changes between passes', () => {
  const [, second] = namedSkipPasses([stepPlan('`zzFake` is exported by src/a.js'), namedPlan('`realFn` is exported from src/a.js')]);
  assert.equal(second[0], '`realFn` is exported from src/a.js', JSON.stringify(second));
});
