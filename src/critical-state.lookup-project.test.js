'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// No registered project from the real registry: a test run never looks into the real queues.
process.env.AGENT_MANAGER_PROJECTS_PATH = path.join(os.tmpdir(), 'critical-state-no-projects.json');
const cs = require('./critical-state.js');
const pp = require('./pool-projects.js');
delete process.env.AGENT_MANAGER_CRITICAL_STATE_DIR;

// A fake project with a queue/ tree. files: [folder, fileName, record].
function makeProject(files) {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lookup-project-repo-'));
  const pipelineDir = path.join(repoRoot, 'pipe');
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'pending'), { recursive: true });
  for (const [folder, file, record] of files) {
    const dir = path.join(pipelineDir, 'queue', folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, file), JSON.stringify(record));
  }
  return { label: path.basename(repoRoot), pipelineDir, repoRoot };
}

// Run fn with the registry replaced by these projects, then restore it.
function withProjects(projects, fn) {
  const prev = pp.registeredProjects;
  pp.registeredProjects = () => projects;
  try { return fn(); } finally { pp.registeredProjects = prev; }
}

// A slot dir holding one stored item with no project key, so readCriticalList must look it up.
function slotWithItem(id) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lookup-project-slot-'));
  const prev = process.env.AGENT_MANAGER_INSTANCES_DIR;
  process.env.AGENT_MANAGER_INSTANCES_DIR = dir;
  const item = { type: 'task', id, setAt: '2026-12-01T08:00:00.000Z', setBy: 'operator-ui' };
  fs.writeFileSync(path.join(dir, cs.FILE_NAME), JSON.stringify({ ...item, items: [item] }));
  return { dir, restore: () => { if (prev === undefined) delete process.env.AGENT_MANAGER_INSTANCES_DIR; else process.env.AGENT_MANAGER_INSTANCES_DIR = prev; } };
}

test('a task in drafting/<lane> gets its project on read', () => {
  const p = makeProject([['drafting/lane-a', 'adhoc-draft-1.json', { id: 'adhoc-draft-1' }]]);
  const slot = slotWithItem('adhoc-draft-1');
  try {
    const items = withProjects([p], () => cs.readCriticalList(slot.dir));
    assert.equal(items[0].project, p.repoRoot);
  } finally { slot.restore(); }
});

test('a task in done gets its project on read', () => {
  const p = makeProject([['done', 'adhoc-done-1.json', { id: 'adhoc-done-1' }]]);
  const slot = slotWithItem('adhoc-done-1');
  try {
    const items = withProjects([p], () => cs.readCriticalList(slot.dir));
    assert.equal(items[0].project, p.repoRoot);
  } finally { slot.restore(); }
});

test('a task found by file name reads no record file in pending, review or adhoc', () => {
  const p = makeProject([
    ['drafting/lane-a', 'adhoc-draft-2.json', { id: 'adhoc-draft-2' }],
    ['pending', 'other.json', { id: 'other' }],
    ['review', 'other.json', { id: 'other' }],
    ['adhoc', 'other.json', { id: 'other' }],
  ]);
  const slot = slotWithItem('adhoc-draft-2');
  const reads = [];
  const realRead = fs.readFileSync;
  fs.readFileSync = function (file, ...rest) { reads.push(String(file)); return realRead.call(this, file, ...rest); };
  try {
    const items = withProjects([p], () => cs.readCriticalList(slot.dir));
    assert.equal(items[0].project, p.repoRoot);
  } finally { fs.readFileSync = realRead; slot.restore(); }
  const recordReads = reads.filter((f) => /queue[\/](pending|review|adhoc)[\/]/.test(f));
  assert.deepEqual(recordReads, [], 'no record file in pending, review or adhoc is read');
});

test('a hub id is still found through its piece (hubPieceOf) in pending', () => {
  const p = makeProject([['pending', 'piece-1.json', { id: 'piece-1', hubPieceOf: 'hub-parent-1' }]]);
  const slot = slotWithItem('hub-parent-1');
  try {
    const items = withProjects([p], () => cs.readCriticalList(slot.dir));
    assert.equal(items[0].project, p.repoRoot);
  } finally { slot.restore(); }
});

test('an id in no project gives null', () => {
  const p = makeProject([['drafting/lane-a', 'something-else.json', { id: 'something-else' }]]);
  const slot = slotWithItem('nowhere-1');
  try {
    const items = withProjects([p], () => cs.readCriticalList(slot.dir));
    assert.equal(items[0].project, undefined, 'never resolved: no project key');
  } finally { slot.restore(); }
  // the lookup itself: setCritical stores project null only when the lookup ran and found nothing
  const slot2 = slotWithItem('nowhere-2');
  try {
    const r = withProjects([p], () => cs.setCritical({ type: 'task', id: 'nowhere-2', setBy: 'operator-ui' }, slot2.dir, new Date('2026-12-01T08:00:00.000Z')));
    assert.equal(r.ok, true);
    assert.equal(r.state.project, undefined, 'no project set for an id in no project');
  } finally { slot2.restore(); }
});

// A slot dir holding one raw stored item (any keys), for tests that need an item with or without a project key.
function rawSlot(item) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lookup-project-slot-'));
  const prev = process.env.AGENT_MANAGER_INSTANCES_DIR;
  process.env.AGENT_MANAGER_INSTANCES_DIR = dir;
  fs.writeFileSync(path.join(dir, cs.FILE_NAME), JSON.stringify({ ...item, items: [item] }));
  return { dir, restore: () => { if (prev === undefined) delete process.env.AGENT_MANAGER_INSTANCES_DIR; else process.env.AGENT_MANAGER_INSTANCES_DIR = prev; } };
}

// Run fn with the registry replaced by these projects, counting how many times the registry was asked. Restores it in finally.
function countRegistryCalls(projects, fn) {
  const prev = pp.registeredProjects;
  const counter = { calls: 0, result: undefined };
  pp.registeredProjects = () => { counter.calls += 1; return projects; };
  try { counter.result = fn(); } finally { pp.registeredProjects = prev; }
  return counter;
}

test('an item that already has a project key makes no registry lookup', () => {
  const item = { type: 'task', id: 'keyed-1', setAt: '2026-12-01T08:00:00.000Z', setBy: 'operator-ui', project: '/already/known' };
  const slot = rawSlot(item);
  try {
    const c = countRegistryCalls([], () => cs.readCriticalList(slot.dir));
    assert.equal(c.calls, 0, 'no registry lookup for an item with a project key');
    assert.equal(c.result[0].project, '/already/known');
  } finally { slot.restore(); }
});

test('a feature item is never looked up in a project', () => {
  const p = makeProject([['pending', 'some-feature.json', { id: 'some-feature' }]]);
  const item = { type: 'feature', id: 'some-feature', setAt: '2026-12-01T08:00:00.000Z', setBy: 'operator-ui' };
  const slot = rawSlot(item);
  try {
    const c = countRegistryCalls([p], () => cs.readCriticalList(slot.dir));
    assert.equal(c.calls, 0, 'a feature is not looked up in the registry');
    assert.equal(c.result[0].project, undefined, 'a feature gets no project key');
  } finally { slot.restore(); }
});

test('an id no project holds is left as stored, with no write back', () => {
  const p = makeProject([['pending', 'unrelated.json', { id: 'unrelated' }]]);
  const slot = slotWithItem('nowhere-3');
  try {
    const file = path.join(slot.dir, cs.FILE_NAME);
    const before = fs.readFileSync(file, 'utf8');
    const items = withProjects([p], () => cs.readCriticalList(slot.dir));
    assert.equal(items[0].project, undefined, 'no project key when nothing is found');
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'the stored file is not rewritten');
  } finally { slot.restore(); }
});

test('a project found on read is written back, so the next read makes no lookup', () => {
  const p = makeProject([['pending', 'wb-1.json', { id: 'wb-1' }]]);
  const slot = slotWithItem('wb-1');
  try {
    const first = withProjects([p], () => cs.readCriticalList(slot.dir));
    assert.equal(first[0].project, p.repoRoot);
    const onDisk = JSON.parse(fs.readFileSync(path.join(slot.dir, cs.FILE_NAME), 'utf8'));
    assert.equal(onDisk.items[0].project, p.repoRoot, 'the found project is stored in the file');
    const second = countRegistryCalls([p], () => cs.readCriticalList(slot.dir));
    assert.equal(second.calls, 0, 'the stored project is used, with no registry lookup');
    assert.equal(second.result[0].project, p.repoRoot);
  } finally { slot.restore(); }
});
