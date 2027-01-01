'use strict';
// A worker lane with a taskClasses list counts only the premium tasks it may claim (pool-projects.js laneClaimFilter). Fixtures live in a temp folder.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const lanesMod = require('./lanes.js');
const P = require('./pool-projects.js');

const LIMITED = { id: 'worker-uiconf', taskClasses: ['ui_conformance'] };

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-lane-classes-'));
  const pipe = path.join(root, 'other', 'pipe');
  const repo = path.join(root, 'other', 'repo');
  const homeRepo = path.join(root, 'home', 'repo');
  const homePipe = path.join(root, 'home', 'pipe');
  for (const d of [pipe, repo, homeRepo, homePipe]) fs.mkdirSync(d, { recursive: true });
  for (const s of ['adhoc', 'derived', 'pending']) fs.mkdirSync(path.join(pipe, 'queue', s), { recursive: true });
  fs.mkdirSync(path.join(homePipe, 'queue'), { recursive: true });
  const projectsPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsPath, JSON.stringify([{ label: 'other', repoRoot: repo, pipelineDir: pipe }]));
  return {
    pipe, projectsPath, stateFile: path.join(root, 'state.json'),
    active: { repoRoot: homeRepo, pipelineDir: homePipe }, instancesDir: path.join(root, 'instances'),
  };
}

function putTask(pipe, stage, name, task) {
  fs.writeFileSync(path.join(pipe, 'queue', stage, `${name}.json`), JSON.stringify(task));
}

// Replace laneById (the lookup pool-projects.js calls at run time) for the duration of fn.
function withLaneById(impl, fn) {
  const orig = lanesMod.laneById;
  lanesMod.laneById = impl;
  try { return fn(); } finally { lanesMod.laneById = orig; }
}

test('a lane limited to ui_conformance: an adhoc-only premium project does not count (hasPremium false)', () => {
  const fx = fixture();
  putTask(fx.pipe, 'adhoc', 'a1', { id: 'a1', source: 'adhoc', premiumPriority: true });
  const got = withLaneById(() => LIMITED, () =>
    P.hasPremium(fx.pipe, { role: 'worker', lane: LIMITED.id, instancesDir: fx.instancesDir }));
  assert.equal(got, false);
});

test('a lane limited to ui_conformance: an adhoc-only premium project is not listed by premiumProjects', () => {
  const fx = fixture();
  putTask(fx.pipe, 'adhoc', 'a1', { id: 'a1', source: 'adhoc', premiumPriority: true });
  const got = withLaneById(() => LIMITED, () =>
    P.premiumProjects({ role: 'worker', lane: LIMITED.id, projectsPath: fx.projectsPath, active: fx.active, stateFile: fx.stateFile, instancesDir: fx.instancesDir }));
  assert.deepEqual(got, []);
});

test('a lane limited to ui_conformance: a waiting premium ui_conformance task counts (hasPremium true, project listed)', () => {
  const fx = fixture();
  putTask(fx.pipe, 'pending', 'u1', { id: 'u1', source: 'ui_conformance', premiumPriority: true });
  const hp = withLaneById(() => LIMITED, () =>
    P.hasPremium(fx.pipe, { role: 'worker', lane: LIMITED.id, instancesDir: fx.instancesDir }));
  assert.equal(hp, true);
  const listed = withLaneById(() => LIMITED, () =>
    P.premiumProjects({ role: 'worker', lane: LIMITED.id, projectsPath: fx.projectsPath, active: fx.active, stateFile: fx.stateFile, instancesDir: fx.instancesDir }));
  assert.equal(listed.length, 1);
  assert.equal(listed[0].pipelineDir, fx.pipe);
});

test('a lane without a taskClasses list: an adhoc premium task still counts (same answer as before)', () => {
  const fx = fixture();
  putTask(fx.pipe, 'adhoc', 'a1', { id: 'a1', source: 'adhoc', premiumPriority: true });
  const got = withLaneById(() => ({ id: 'worker-x', taskClasses: null }), () =>
    P.hasPremium(fx.pipe, { role: 'worker', lane: 'worker-x', instancesDir: fx.instancesDir }));
  assert.equal(got, true);
});

test('an unreadable lane registry: the stderr warning names the bare error message', () => {
  const fx = fixture();
  putTask(fx.pipe, 'adhoc', 'a1', { id: 'a1', source: 'adhoc', premiumPriority: true });
  const orig = process.stderr.write;
  let captured = '';
  process.stderr.write = (chunk) => { captured += String(chunk); return true; };
  try {
    withLaneById(() => { throw new Error('registry unreadable'); }, () =>
      P.hasPremium(fx.pipe, { role: 'worker', lane: LIMITED.id, instancesDir: fx.instancesDir }));
  } finally { process.stderr.write = orig; }
  assert.match(captured, /taskClasses \(registry unreadable\)/);
});

test('an unreadable lane registry: the lane counts as having no list (adhoc premium still counts)', () => {
  const fx = fixture();
  putTask(fx.pipe, 'adhoc', 'a1', { id: 'a1', source: 'adhoc', premiumPriority: true });
  const got = withLaneById(() => { throw new Error('registry unreadable'); }, () =>
    P.hasPremium(fx.pipe, { role: 'worker', lane: LIMITED.id, instancesDir: fx.instancesDir }));
  assert.equal(got, true);
});

test('a reviewer role with a ui_conformance-limited lane still counts a premium review draft (no lane list for a reviewer)', () => {
  const fx = fixture();
  fs.mkdirSync(path.join(fx.pipe, 'queue', 'review'), { recursive: true });
  putTask(fx.pipe, 'review', 'r1', { id: 'r1', source: 'adhoc', premiumPriority: true });
  const got = withLaneById(() => LIMITED, () =>
    P.hasPremium(fx.pipe, { role: 'reviewer', lane: LIMITED.id, instancesDir: fx.instancesDir }));
  assert.equal(got, true);
});

test('a worker with no lane gets no lane list: an adhoc premium task still counts (hasPremium true)', () => {
  const fx = fixture();
  putTask(fx.pipe, 'adhoc', 'a1', { id: 'a1', source: 'adhoc', premiumPriority: true });
  const got = withLaneById(() => LIMITED, () =>
    P.hasPremium(fx.pipe, { role: 'worker', lane: null, instancesDir: fx.instancesDir }));
  assert.equal(got, true);
});

test('the real laneById with an unknown lane id: no list applies (adhoc premium still counts)', () => {
  const fx = fixture();
  putTask(fx.pipe, 'adhoc', 'a1', { id: 'a1', source: 'adhoc', premiumPriority: true });
  assert.equal(typeof lanesMod.laneById, 'function');
  const got = P.hasPremium(fx.pipe, { role: 'worker', lane: 'no-such-lane-zz', instancesDir: fx.instancesDir });
  assert.equal(got, true);
});
