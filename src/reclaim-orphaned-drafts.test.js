'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Unit tests for reclaim-orphaned-drafts.js -- see its own header for the real incident
// this exists to prevent (60 real tasks silently stuck in queue/drafting/worker-1/ for
// as long as ~19 hours, invisible to every dashboard tab, because nothing ever
// reconciled a dead worker's claimed files back into the queue).
//
// Run: node --test src/reclaim-orphaned-drafts.test.js  (or `npm test`)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { reclaimOrphanedDrafts, destinationDirFor } = require('./reclaim-orphaned-drafts.js');

function tempPipelineDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'reclaim-orphaned-drafts-test-'));
}

function writeDraftingTask(pipelineDir, instanceId, task) {
  const dir = path.join(pipelineDir, 'queue', 'drafting', instanceId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${task.id}.json`), JSON.stringify(task));
}

// CORRECTED 2026-08-24 (same day this file was written): the original version routed
// adhoc/research domains back to queue/adhoc/queue/research -- found live that this was
// itself wrong. Those directories are permanent, append-only staging logs (the original
// candidate a task was PROMOTED from via writeTask() into pending/, never deleted), so a
// reclaim targeting them collides with the ever-present original and gets silently
// skipped by the "never clobber" safety -- the exact stuck-forever failure mode this
// file exists to fix, just relocated. Every domain now goes to pending/, the one place a
// claimed task's own id is genuinely free once claimed.
test('destinationDirFor always sends every domain to pending/, including adhoc and research', () => {
  assert.equal(destinationDirFor('adhoc'), 'pending');
  assert.equal(destinationDirFor('research'), 'pending');
  assert.equal(destinationDirFor('default'), 'pending');
  assert.equal(destinationDirFor(undefined), 'pending');
});

test('reclaims an orphaned adhoc task into queue/pending/, NOT queue/adhoc/ (which still holds the permanent original candidate)', () => {
  const dir = tempPipelineDir();
  writeDraftingTask(dir, 'worker-1', { id: 'adhoc-test-1', domain: 'adhoc', title: 'x', history: [] });
  // The permanent original this task was promoted from -- confirmed live this always
  // still exists at reclaim time, which is exactly why routing back to adhoc/ used to
  // fail (this same id, already present, "never clobber" skips it).
  const adhocDir = path.join(dir, 'queue', 'adhoc');
  fs.mkdirSync(adhocDir, { recursive: true });
  fs.writeFileSync(path.join(adhocDir, 'adhoc-test-1.json'), JSON.stringify({ id: 'adhoc-test-1', title: 'the permanent original candidate' }));

  const result = reclaimOrphanedDrafts({ pipelineDir: dir, instanceId: 'worker-1' });

  assert.equal(result.reclaimed, 1);
  assert.deepEqual(result.ids, ['adhoc-test-1']);
  assert.ok(fs.existsSync(path.join(dir, 'queue', 'pending', 'adhoc-test-1.json')));
  assert.ok(!fs.existsSync(path.join(dir, 'queue', 'drafting', 'worker-1', 'adhoc-test-1.json')));
  // The permanent original is untouched -- still there, unmodified.
  const original = JSON.parse(fs.readFileSync(path.join(adhocDir, 'adhoc-test-1.json'), 'utf8'));
  assert.equal(original.title, 'the permanent original candidate');
});

test('reclaims an orphaned research task into queue/pending/, NOT queue/research/', () => {
  const dir = tempPipelineDir();
  writeDraftingTask(dir, 'worker-reasoning', { id: 'research-test-1', domain: 'research', title: 'x', history: [] });

  const result = reclaimOrphanedDrafts({ pipelineDir: dir, instanceId: 'worker-reasoning' });

  assert.equal(result.reclaimed, 1);
  assert.ok(fs.existsSync(path.join(dir, 'queue', 'pending', 'research-test-1.json')));
});

test('reclaims a plain-domain task back into queue/pending/', () => {
  const dir = tempPipelineDir();
  writeDraftingTask(dir, 'worker-1', { id: 'plain-test-1', domain: 'default', title: 'x', history: [] });

  const result = reclaimOrphanedDrafts({ pipelineDir: dir, instanceId: 'worker-1' });

  assert.equal(result.reclaimed, 1);
  assert.ok(fs.existsSync(path.join(dir, 'queue', 'pending', 'plain-test-1.json')));
});

test('stamps a history event recording the reclaim', () => {
  const dir = tempPipelineDir();
  writeDraftingTask(dir, 'worker-1', { id: 'hist-test-1', domain: 'default', title: 'x', history: [] });

  reclaimOrphanedDrafts({ pipelineDir: dir, instanceId: 'worker-1' });

  const written = JSON.parse(fs.readFileSync(path.join(dir, 'queue', 'pending', 'hist-test-1.json'), 'utf8'));
  const last = written.history[written.history.length - 1];
  assert.equal(last.stage, 'reclaimed');
  assert.match(last.detail, /Orphaned claim from a prior worker-1 process/);
});

test('does nothing (empty result) when the instance has no drafting/ folder at all', () => {
  const dir = tempPipelineDir();
  const result = reclaimOrphanedDrafts({ pipelineDir: dir, instanceId: 'worker-1' });
  assert.deepEqual(result, { reclaimed: 0, ids: [] });
});

test('does nothing when a DIFFERENT instance has orphaned files -- only reclaims its own', () => {
  const dir = tempPipelineDir();
  writeDraftingTask(dir, 'worker-reasoning', { id: 'other-worker-task', domain: 'default', title: 'x', history: [] });

  const result = reclaimOrphanedDrafts({ pipelineDir: dir, instanceId: 'worker-1' });

  assert.deepEqual(result, { reclaimed: 0, ids: [] });
  assert.ok(fs.existsSync(path.join(dir, 'queue', 'drafting', 'worker-reasoning', 'other-worker-task.json')), 'must leave the other instance\'s file untouched');
});

test('never clobbers an existing file already at the destination -- leaves it for manual investigation instead', () => {
  const dir = tempPipelineDir();
  writeDraftingTask(dir, 'worker-1', { id: 'dup-test-1', domain: 'default', title: 'orphaned copy', history: [] });
  const pendingDir = path.join(dir, 'queue', 'pending');
  fs.mkdirSync(pendingDir, { recursive: true });
  fs.writeFileSync(path.join(pendingDir, 'dup-test-1.json'), JSON.stringify({ id: 'dup-test-1', title: 'the real one already here' }));

  const result = reclaimOrphanedDrafts({ pipelineDir: dir, instanceId: 'worker-1' });

  assert.equal(result.reclaimed, 0);
  // The orphaned copy stays in drafting/ rather than silently overwriting what's in pending/.
  assert.ok(fs.existsSync(path.join(dir, 'queue', 'drafting', 'worker-1', 'dup-test-1.json')));
  const stillThere = JSON.parse(fs.readFileSync(path.join(pendingDir, 'dup-test-1.json'), 'utf8'));
  assert.equal(stillThere.title, 'the real one already here');
});

test('skips an unreadable/malformed file rather than throwing, and still reclaims the good ones', () => {
  const dir = tempPipelineDir();
  const draftingDir = path.join(dir, 'queue', 'drafting', 'worker-1');
  fs.mkdirSync(draftingDir, { recursive: true });
  fs.writeFileSync(path.join(draftingDir, 'broken.json'), '{not valid json');
  writeDraftingTask(dir, 'worker-1', { id: 'good-task', domain: 'default', title: 'x', history: [] });

  const result = reclaimOrphanedDrafts({ pipelineDir: dir, instanceId: 'worker-1' });

  assert.equal(result.reclaimed, 1);
  assert.deepEqual(result.ids, ['good-task']);
  // The broken file is left in place for a future run to try again, not deleted.
  assert.ok(fs.existsSync(path.join(draftingDir, 'broken.json')));
});

test('a non-Error throw (null) from readFileSync does not abort the loop -- skips that file and reclaims the rest', (t) => {
  const dir = tempPipelineDir();
  const draftingDir = path.join(dir, 'queue', 'drafting', 'worker-1');
  fs.mkdirSync(draftingDir, { recursive: true });
  writeDraftingTask(dir, 'worker-1', { id: 'bad-task', domain: 'default', title: 'x', history: [] });
  writeDraftingTask(dir, 'worker-1', { id: 'good-task', domain: 'default', title: 'x', history: [] });

  const realReadFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (filePath, ...rest) => {
    if (String(filePath).includes('bad-task')) throw null; // eslint-disable-line no-throw-literal
    return realReadFileSync(filePath, ...rest);
  });

  const result = reclaimOrphanedDrafts({ pipelineDir: dir, instanceId: 'worker-1' });

  assert.equal(result.reclaimed, 1);
  assert.deepEqual(result.ids, ['good-task']);
});

test('a non-Error throw (null) from readdirSync returns empty instead of crashing', (t) => {
  const dir = tempPipelineDir();
  const draftingDir = path.join(dir, 'queue', 'drafting', 'worker-1');
  fs.mkdirSync(draftingDir, { recursive: true });

  t.mock.method(fs, 'readdirSync', () => { throw null; }); // eslint-disable-line no-throw-literal

  const result = reclaimOrphanedDrafts({ pipelineDir: dir, instanceId: 'worker-1' });

  assert.deepEqual(result, { reclaimed: 0, ids: [] });
});

test('reclaims multiple orphaned tasks in one pass', () => {
  const dir = tempPipelineDir();
  writeDraftingTask(dir, 'worker-1', { id: 'multi-1', domain: 'adhoc', title: 'x', history: [] });
  writeDraftingTask(dir, 'worker-1', { id: 'multi-2', domain: 'default', title: 'x', history: [] });
  writeDraftingTask(dir, 'worker-1', { id: 'multi-3', domain: 'research', title: 'x', history: [] });

  const result = reclaimOrphanedDrafts({ pipelineDir: dir, instanceId: 'worker-1' });

  assert.equal(result.reclaimed, 3);
  assert.ok(fs.existsSync(path.join(dir, 'queue', 'pending', 'multi-1.json')));
  assert.ok(fs.existsSync(path.join(dir, 'queue', 'pending', 'multi-2.json')));
  assert.ok(fs.existsSync(path.join(dir, 'queue', 'pending', 'multi-3.json')));
});

test('reclaim writes exactly one reclaim-log.jsonl line with correct fields', () => {
  const dir = tempPipelineDir();
  writeDraftingTask(dir, 'worker-1', { id: 'task-a', domain: 'adhoc', title: 't', history: [] });

  const result = reclaimOrphanedDrafts({ pipelineDir: dir, instanceId: 'worker-1' });

  assert.ok(fs.existsSync(path.join(dir, 'queue', 'pending', 'task-a.json')));
  assert.equal(result.reclaimed, 1);
  assert.deepEqual(result.ids, ['task-a']);

  const logPath = path.join(dir, 'reclaim-log.jsonl');
  assert.ok(fs.existsSync(logPath), 'reclaim-log.jsonl should exist after a reclaim');
  const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1, 'exactly one JSON line');
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.count, 1);
  assert.deepEqual(entry.ids, ['task-a']);
  assert.equal(entry.instanceId, 'worker-1');
  assert.ok(entry.ts, 'ts must be set');
  assert.ok(!Number.isNaN(Date.parse(entry.ts)), 'ts must be parseable');
});

test('no-op on empty pipelineDir: reclaimed 0, no reclaim-log.jsonl', () => {
  const dir = tempPipelineDir();

  const result = reclaimOrphanedDrafts({ pipelineDir: dir, instanceId: 'worker-1' });

  assert.equal(result.reclaimed, 0);
  assert.deepEqual(result.ids, []);
  assert.ok(!fs.existsSync(path.join(dir, 'reclaim-log.jsonl')),
    'reclaim-log.jsonl must NOT exist when nothing was reclaimed');
});

// --- reclaimRetiredLaneDrafts: the old worker-1 / worker-reasoning / worker-reasoning-p40 layout ---
const { reclaimRetiredLaneDrafts } = require('./reclaim-orphaned-drafts.js');

function retiredFixture() {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'retired-lanes-'));
  for (const lane of ['worker-1', 'worker-reasoning', 'worker-3090']) {
    fs.mkdirSync(path.join(pipelineDir, 'queue', 'drafting', lane), { recursive: true });
  }
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'pending'), { recursive: true });
  fs.mkdirSync(path.join(pipelineDir, 'instances'), { recursive: true });
  const put = (lane, id) => fs.writeFileSync(path.join(pipelineDir, 'queue', 'drafting', lane, `${id}.json`), JSON.stringify({ id, domain: 'default', history: [] }));
  put('worker-1', 'old-a'); put('worker-reasoning', 'old-b'); put('worker-3090', 'current');
  return { pipelineDir, put };
}

test('reclaimRetiredLaneDrafts: drafts in retired lane folders return to pending/, the folders and stale heartbeats go, current lanes are untouched', () => {
  const { pipelineDir } = retiredFixture();
  fs.writeFileSync(path.join(pipelineDir, 'instances', 'worker-1.json'), JSON.stringify({ instanceId: 'worker-1', pid: 2 ** 22 + 99 }));
  const r = reclaimRetiredLaneDrafts({ pipelineDir, laneIds: ['worker-3090', 'worker-p40'], alive: () => false });
  assert.deepEqual(r.retired.sort(), ['worker-1', 'worker-reasoning']);
  assert.deepEqual(r.ids.sort(), ['old-a', 'old-b']);
  assert.deepEqual(fs.readdirSync(path.join(pipelineDir, 'queue', 'pending')).sort(), ['old-a.json', 'old-b.json']);
  assert.equal(fs.existsSync(path.join(pipelineDir, 'queue', 'drafting', 'worker-1')), false);
  assert.equal(fs.existsSync(path.join(pipelineDir, 'instances', 'worker-1.json')), false);
  assert.deepEqual(fs.readdirSync(path.join(pipelineDir, 'queue', 'drafting', 'worker-3090')), ['current.json']);
});

test('reclaimRetiredLaneDrafts: a retired-named lane whose heartbeat pid is ALIVE is never touched', () => {
  const { pipelineDir } = retiredFixture();
  fs.writeFileSync(path.join(pipelineDir, 'instances', 'worker-1.json'), JSON.stringify({ instanceId: 'worker-1', pid: process.pid }));
  const r = reclaimRetiredLaneDrafts({ pipelineDir, laneIds: ['worker-3090'], alive: (pid) => pid === process.pid });
  assert.deepEqual(r.retired, ['worker-reasoning']);
  assert.equal(fs.existsSync(path.join(pipelineDir, 'queue', 'drafting', 'worker-1', 'old-a.json')), true);
});

test('reclaimRetiredLaneDrafts: no drafting dir is a no-op, not a throw', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'retired-lanes-empty-'));
  assert.deepEqual(reclaimRetiredLaneDrafts({ pipelineDir, laneIds: ['worker-3090'] }), { retired: [], reclaimed: 0, ids: [] });
});
