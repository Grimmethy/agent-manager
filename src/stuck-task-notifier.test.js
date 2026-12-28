'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for src/stuck-task-notifier.js using node:test.
//
// All tests use temp dirs and fake collaborators (notifyFn, readTask). No network, no real
// watcher, no disk state outside the temp dirs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { scanOnce, seenKey, STATES } = require('./stuck-task-notifier.js');
const question = require('./question.js');

// FF-38: the stall wake writes to a temp pipeline folder for this file by default, never the live pipeline.
process.env.AGENT_MANAGER_PIPELINE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-test-wake-default-'));

function openStallQuestions(home) {
  return question.listOpen({ pipelineDir: home }).filter((q) => q.body.split('\n').some((l) => l.trim() === 'Wake key: stall'));
}

function wakeLog(home) {
  const file = path.join(home, 'instances', 'wake.log');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function premiumBlocked(queueDir, id) {
  const dir = path.join(queueDir, 'blocked');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, title: `Title ${id}`, premiumPriority: true, blockedReason: `reason ${id}` }));
}

test('FF-38: two stalls through scanOnce file one open ceo question and two wake.log lines; after it is closed the next stall files a new one', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-test-wake-two-'));
  const queueDir = path.join(home, 'queue');
  const seenPath = path.join(home, 'seen.json');
  writeJsonAtomic(seenPath, { version: 1, entries: {} });
  premiumBlocked(queueDir, 'a');
  premiumBlocked(queueDir, 'b');
  const notifyFn = makeNotifyFn();
  const readTask = (f) => fs.readFileSync(f, 'utf8');
  const run = () => scanOnce({ queueDirs: [queueDir], seenPath, notifyFn, readTask, homeDir: home, logFn: () => {} });

  await run();
  assert.equal(notifyFn.calls.length, 2);
  assert.equal(openStallQuestions(home).length, 1);
  assert.equal(wakeLog(home).length, 2);

  question.closeQuestion(openStallQuestions(home)[0].id, { by: 'owner', reason: 'seen' }, { pipelineDir: home });
  assert.equal(openStallQuestions(home).length, 0);

  premiumBlocked(queueDir, 'c');
  await run();
  assert.equal(openStallQuestions(home).length, 1);
  assert.equal(wakeLog(home).length, 3);
});

test('FF-38: a duplicate notice wakes nobody', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-test-wake-dup-'));
  const queueDir = path.join(home, 'queue');
  const seenPath = path.join(home, 'seen.json');
  writeJsonAtomic(seenPath, { version: 1, entries: {} });
  premiumBlocked(queueDir, 'dup');
  const notifyFn = async () => ({ sent: false, reason: 'duplicate' });
  const result = await scanOnce({ queueDirs: [queueDir], seenPath, notifyFn, readTask: (f) => fs.readFileSync(f, 'utf8'), homeDir: home, logFn: () => {} });
  assert.equal(result.notified, 1);
  assert.equal(wakeLog(home).length, 0);
  assert.equal(openStallQuestions(home).length, 0);
});

test('FF-38: a question store that throws does not stop the notices; the log line keeps ceo', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-test-wake-throw-'));
  const queueDir = path.join(home, 'queue');
  const seenPath = path.join(home, 'seen.json');
  writeJsonAtomic(seenPath, { version: 1, entries: {} });
  premiumBlocked(queueDir, 'a');
  premiumBlocked(queueDir, 'b');
  const broken = {
    listOpen() { throw new Error('store unreadable'); },
    fileQuestion() { throw new Error('store unreadable'); },
  };
  const notifyFn = makeNotifyFn();
  const logged = [];
  const result = await scanOnce({
    queueDirs: [queueDir], seenPath, notifyFn, readTask: (f) => fs.readFileSync(f, 'utf8'),
    homeDir: home, logFn: (line) => logged.push(line), wake: { questions: broken },
  });
  assert.equal(result.notified, 2);
  assert.equal(notifyFn.calls.length, 2);
  assert.equal(logged.length, 2);
  assert.ok(logged.every((l) => /ceo/.test(l) && /store unreadable/.test(l)));
});

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `stuck-test-${prefix}-`));
}

function writeJsonAtomic(file, data) {
  const dir = path.dirname(file);
  if (dir) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

function makeNotifyFn() {
  const calls = [];
  const state = { failNext: false };
  async function notifyFn(message) {
    calls.push(message);
    if (state.failNext) {
      state.failNext = false;
      return { sent: false, reason: 'error' };
    }
    return { sent: true, reason: 'sent' };
  }
  notifyFn.calls = calls;
  notifyFn.setFail = (v) => { state.failNext = v; };
  return notifyFn;
}

function makeReadTask(files) {
  return function readTask(fullPath) {
    const rel = path.relative(files.root, fullPath);
    const data = files.data[rel];
    if (data === undefined) throw new Error(`no fixture for ${rel}`);
    return JSON.stringify(data);
  };
}

function buildFixture(dir, layout) {
  // layout: { 'queue/blocked/foo.json': { id, title, premiumPriority, blockedReason }, ... }
  const files = { root: dir, data: {} };
  for (const [rel, task] of Object.entries(layout)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, JSON.stringify(task));
    files.data[rel] = task;
  }
  return files;
}

test('first run: existing entries are recorded silently', async () => {
  const dir = tmpDir('first-run');
  const queueDir = path.join(dir, 'queue');
  const seenPath = path.join(dir, 'seen.json');
  buildFixture(queueDir, {
    'blocked/a.json': { id: 'a', title: 'Alpha', premiumPriority: true, blockedReason: 'stuck' },
    'blocked/b.json': { id: 'b', title: 'Beta', premiumPriority: false, blockedReason: 'blocked' },
    'needs-clarification/c.json': { id: 'c', title: 'Charlie', premiumPriority: true, clarificationQuestion: 'what?' },
  });
  const notifyFn = makeNotifyFn();
  const result = await scanOnce({
    queueDirs: [queueDir],
    seenPath,
    notifyFn,
    readTask: (f) => fs.readFileSync(f, 'utf8'),
  });
  assert.equal(result.isNew, true);
  assert.equal(result.notified, 0);
  assert.equal(notifyFn.calls.length, 0);
  // All entries recorded.
  const seen = JSON.parse(fs.readFileSync(seenPath, 'utf8'));
  assert.equal(Object.keys(seen.entries).length, 3);
});

test('new premium blocked task notifies once', async () => {
  const dir = tmpDir('new-premium');
  const queueDir = path.join(dir, 'queue');
  const seenPath = path.join(dir, 'seen.json');
  // Pre-populate seen so this is not a first run.
  writeJsonAtomic(seenPath, { version: 1, entries: {} });
  const blockedDir = path.join(queueDir, 'blocked');
  fs.mkdirSync(blockedDir, { recursive: true });
  const taskFile = path.join(blockedDir, 'new.json');
  fs.writeFileSync(taskFile, JSON.stringify({
    id: 'new',
    title: 'New Task',
    premiumPriority: true,
    blockedReason: 'waiting on dependency',
  }));
  // Set mtime to something we can reference.
  const stat = fs.statSync(taskFile);
  const notifyFn = makeNotifyFn();
  const result = await scanOnce({
    queueDirs: [queueDir],
    seenPath,
    notifyFn,
    readTask: (f) => fs.readFileSync(f, 'utf8'),
  });
  assert.equal(result.isNew, false);
  assert.equal(result.notified, 1);
  assert.equal(notifyFn.calls.length, 1);
  const call = notifyFn.calls[0];
  assert.equal(call.level, 'urgent');
  assert.equal(call.key, 'stuck:blocked:new');
  assert.ok(call.title.includes('premium'));
  assert.ok(call.text.includes('waiting on dependency'));
  // Recorded in seen.
  const seen = JSON.parse(fs.readFileSync(seenPath, 'utf8'));
  assert.ok(seen.entries[seenKey(queueDir, 'new', stat.mtimeMs)]);
});

test('new non-premium blocked task never notifies', async () => {
  const dir = tmpDir('non-premium');
  const queueDir = path.join(dir, 'queue');
  const seenPath = path.join(dir, 'seen.json');
  writeJsonAtomic(seenPath, { version: 1, entries: {} });
  const blockedDir = path.join(queueDir, 'blocked');
  fs.mkdirSync(blockedDir, { recursive: true });
  const taskFile = path.join(blockedDir, 'plain.json');
  fs.writeFileSync(taskFile, JSON.stringify({
    id: 'plain',
    title: 'Plain Task',
    premiumPriority: false,
    blockedReason: 'nothing',
  }));
  const stat = fs.statSync(taskFile);
  const notifyFn = makeNotifyFn();
  const result = await scanOnce({
    queueDirs: [queueDir],
    seenPath,
    notifyFn,
    readTask: (f) => fs.readFileSync(f, 'utf8'),
  });
  assert.equal(result.notified, 0);
  assert.equal(notifyFn.calls.length, 0);
  // Still recorded as seen.
  const seen = JSON.parse(fs.readFileSync(seenPath, 'utf8'));
  assert.ok(seen.entries[seenKey(queueDir, 'plain', stat.mtimeMs)]);
});

test('same file seen twice notifies only once', async () => {
  const dir = tmpDir('duplicate');
  const queueDir = path.join(dir, 'queue');
  const seenPath = path.join(dir, 'seen.json');
  // Pre-populate seen with the entry.
  const blockedDir = path.join(queueDir, 'blocked');
  fs.mkdirSync(blockedDir, { recursive: true });
  const taskFile = path.join(blockedDir, 'dup.json');
  fs.writeFileSync(taskFile, JSON.stringify({
    id: 'dup',
    title: 'Dup',
    premiumPriority: true,
    blockedReason: 'x',
  }));
  const stat = fs.statSync(taskFile);
  writeJsonAtomic(seenPath, {
    version: 1,
    entries: { [seenKey(queueDir, 'dup', stat.mtimeMs)]: true },
  });
  const notifyFn = makeNotifyFn();
  const result = await scanOnce({
    queueDirs: [queueDir],
    seenPath,
    notifyFn,
    readTask: (f) => fs.readFileSync(f, 'utf8'),
  });
  assert.equal(result.notified, 0);
  assert.equal(notifyFn.calls.length, 0);
});

test('re-entered task (new mtime) notifies again', async () => {
  const dir = tmpDir('reenter');
  const queueDir = path.join(dir, 'queue');
  const seenPath = path.join(dir, 'seen.json');
  const blockedDir = path.join(queueDir, 'blocked');
  fs.mkdirSync(blockedDir, { recursive: true });
  // First version of the file.
  const taskFile = path.join(blockedDir, 're.json');
  fs.writeFileSync(taskFile, JSON.stringify({
    id: 're',
    title: 'Re-entered',
    premiumPriority: true,
    blockedReason: 'old reason',
  }));
  const oldStat = fs.statSync(taskFile);
  // Record the old mtime as seen.
  writeJsonAtomic(seenPath, {
    version: 1,
    entries: { [seenKey(queueDir, 're', oldStat.mtimeMs)]: true },
  });
  // Update the file (new mtime).
  fs.writeFileSync(taskFile, JSON.stringify({
    id: 're',
    title: 'Re-entered',
    premiumPriority: true,
    blockedReason: 'new reason',
  }));
  const newStat = fs.statSync(taskFile);
  assert.notEqual(newStat.mtimeMs, oldStat.mtimeMs, 'test precondition: mtime must change');
  const notifyFn = makeNotifyFn();
  const result = await scanOnce({
    queueDirs: [queueDir],
    seenPath,
    notifyFn,
    readTask: (f) => fs.readFileSync(f, 'utf8'),
  });
  assert.equal(result.notified, 1);
  assert.equal(notifyFn.calls.length, 1);
  assert.ok(notifyFn.calls[0].text.includes('new reason'));
});

test('notify failure does not mark task as seen', async () => {
  const dir = tmpDir('fail');
  const queueDir = path.join(dir, 'queue');
  const seenPath = path.join(dir, 'seen.json');
  writeJsonAtomic(seenPath, { version: 1, entries: {} });
  const blockedDir = path.join(queueDir, 'blocked');
  fs.mkdirSync(blockedDir, { recursive: true });
  const taskFile = path.join(blockedDir, 'fail.json');
  fs.writeFileSync(taskFile, JSON.stringify({
    id: 'fail',
    title: 'Fail Task',
    premiumPriority: true,
    blockedReason: 'network error',
  }));
  const stat = fs.statSync(taskFile);
  const notifyFn = makeNotifyFn();
  notifyFn.setFail(true);
  const result = await scanOnce({
    queueDirs: [queueDir],
    seenPath,
    notifyFn,
    readTask: (f) => fs.readFileSync(f, 'utf8'),
  });
  assert.equal(result.notified, 0);
  // Key NOT recorded.
  const seen = JSON.parse(fs.readFileSync(seenPath, 'utf8'));
  assert.equal(seen.entries[seenKey(queueDir, 'fail', stat.mtimeMs)], undefined);
});

test('FF-41: scanOnce calls the loop reader once per call', async () => {
  const dir = tmpDir('loops-once');
  const queueDir = path.join(dir, 'queue');
  const seenPath = path.join(dir, 'seen.json');
  writeJsonAtomic(seenPath, { version: 1, entries: {} });
  let calls = 0;
  await scanOnce({
    queueDirs: [queueDir], seenPath, notifyFn: makeNotifyFn(), readTask: (f) => fs.readFileSync(f, 'utf8'),
    homeDir: dir, logFn: () => {}, readLoops: () => { calls += 1; return []; }, wakeForLoops: () => [],
  });
  assert.equal(calls, 1);
});

test('FF-41: a throwing loop reader does not stop the stalled-task notices', async () => {
  const dir = tmpDir('loops-throw');
  const queueDir = path.join(dir, 'queue');
  const seenPath = path.join(dir, 'seen.json');
  writeJsonAtomic(seenPath, { version: 1, entries: {} });
  premiumBlocked(queueDir, 'a');
  const notifyFn = makeNotifyFn();
  const logged = [];
  const result = await scanOnce({
    queueDirs: [queueDir], seenPath, notifyFn, readTask: (f) => fs.readFileSync(f, 'utf8'),
    homeDir: dir, logFn: (l) => logged.push(l),
    readLoops: () => { throw new Error('ledger unreadable'); }, wakeForLoops: () => [],
  });
  assert.equal(result.notified, 1);
  assert.equal(notifyFn.calls.length, 1);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /ledger unreadable/);
});
