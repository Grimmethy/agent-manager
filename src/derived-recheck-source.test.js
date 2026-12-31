'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { nextDerivedRecheckTask, handleRecheckTask, ACTS_ENV } = require('./derived-recheck-source.js');

const ON = { [ACTS_ENV]: 'true' };
const OFF = {};
const FIXED = 'VERDICT: FIXED\nPROOF: function oldThing() {}';
const STILL = 'VERDICT: STILL_TRUE\nPROOF: function oldThing() {}';
const NOW = Date.parse('2026-12-29T12:00:00Z');

function setup(task) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'derived-recheck-src-'));
  const queueDir = path.join(root, 'queue');
  fs.mkdirSync(path.join(queueDir, 'derived'), { recursive: true });
  const file = path.join(queueDir, 'derived', `${task.id}.json`);
  fs.writeFileSync(file, JSON.stringify(task, null, 2));
  const store = { 'src/a.js': 'const a = 1;\nfunction oldThing() {}\nconst b = 2;' };
  const readFile = (f) => { if (!(f in store)) throw new Error('no such file'); return store[f]; };
  return {
    root, queueDir, store, readFile, file,
    logPath: path.join(root, 'derived-recheck.jsonl'),
    archived: path.join(queueDir, 'done', '_archived_no_action', `${task.id}.json`),
  };
}

const finding = (extra = {}) => ({ id: 'f1', source: 'derived_task', title: 'Dead branch', promptContext: { rawText: 'src/a.js:2 has an old branch that should go' }, ...extra });

function replying(reply) {
  const calls = [];
  const ask = async (prompt) => { calls.push(prompt); return reply; };
  return { ask, calls };
}

const readLog = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

// One lane claim followed by the handler, as step 2 will do it.
async function claimAndHandle(s, ask, env, log = () => {}) {
  const claim = nextDerivedRecheckTask({ queueDir: s.queueDir, readFile: s.readFile, env });
  if (!claim) return null;
  return handleRecheckTask(claim, { queueDir: s.queueDir, readFile: s.readFile, ask, log, now: NOW, env });
}

test('FIXED with a whole proof line is archived, the queue entry is removed, and one log line is written', async () => {
  const s = setup(finding());
  const lines = [];
  const { ask } = replying(FIXED);
  const r = await claimAndHandle(s, ask, ON, (l) => lines.push(l));
  assert.equal(r.decision, 'archive');
  assert.equal(fs.existsSync(s.file), false);
  const copy = JSON.parse(fs.readFileSync(s.archived, 'utf8'));
  assert.equal(copy.autoRetired.verdict, 'FIXED');
  assert.match(copy.autoRetired.reason, /FIXED: function oldThing\(\) \{\}/);
  const logs = readLog(s.logPath);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].verdict, 'FIXED');
  assert.equal(logs[0].acts, true);
  assert.equal(lines.length, 1);
});

test('a failed archive write keeps the queue entry, marks it for the dev manager, and asks the finding again', async () => {
  const s = setup(finding());
  fs.writeFileSync(path.join(s.queueDir, 'done'), 'not a folder');
  const { ask } = replying(FIXED);
  const r = await claimAndHandle(s, ask, ON);
  assert.equal(r.decision, 'hold');
  assert.equal(fs.existsSync(s.file), true);
  assert.equal(JSON.parse(fs.readFileSync(s.file, 'utf8')).recheckMarker.forDevManager, true);
  assert.equal(readLog(s.logPath).length, 1);
  assert.ok(nextDerivedRecheckTask({ queueDir: s.queueDir, readFile: s.readFile, env: ON }));
});

test('without the switch no queue file changes, each verdict is logged once, and the finding is not asked again', async () => {
  const s = setup(finding());
  const before = fs.readFileSync(s.file, 'utf8');
  const lines = [];
  const { ask } = replying(FIXED);
  const r = await claimAndHandle(s, ask, OFF, (l) => lines.push(l));
  assert.equal(r.decision, 'would archive');
  assert.equal(fs.readFileSync(s.file, 'utf8'), before);
  assert.equal(fs.existsSync(s.archived), false);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /would archive/);
  const logs = readLog(s.logPath);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].acts, false);
  assert.equal(nextDerivedRecheckTask({ queueDir: s.queueDir, readFile: s.readFile, env: OFF }), null);
});

test('a premium finding the model calls FIXED stays queued with a marker and is not asked again', async () => {
  const s = setup(finding({ premiumPriority: true }));
  const { ask } = replying(FIXED);
  const r = await claimAndHandle(s, ask, ON);
  assert.equal(r.decision, 'hold');
  assert.equal(fs.existsSync(s.file), true);
  assert.equal(fs.existsSync(s.archived), false);
  assert.equal(JSON.parse(fs.readFileSync(s.file, 'utf8')).recheckMarker.forDevManager, true);
  assert.equal(nextDerivedRecheckTask({ queueDir: s.queueDir, readFile: s.readFile, env: ON }), null);
});

test('cited lines missing from the excerpt is CANNOT_TELL with no model call, entry kept with a marker, and not asked again while unchanged', async () => {
  const s = setup(finding({ title: 'Vague remark', promptContext: { rawText: 'src/a.js is messy' } }));
  const { ask, calls } = replying(FIXED);
  const r = await claimAndHandle(s, ask, ON);
  assert.equal(r.verdict, 'CANNOT_TELL');
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(s.file), true);
  assert.equal(JSON.parse(fs.readFileSync(s.file, 'utf8')).recheckMarker.verdict, 'CANNOT_TELL');
  assert.equal(nextDerivedRecheckTask({ queueDir: s.queueDir, readFile: s.readFile, env: ON }), null);
});

test('a STILL_TRUE finding is stamped, and a second claim does not ask the model again', async () => {
  const s = setup(finding());
  const { ask, calls } = replying(STILL);
  const r = await claimAndHandle(s, ask, ON);
  assert.equal(r.decision, 'stamp');
  assert.ok(JSON.parse(fs.readFileSync(s.file, 'utf8')).recheckedAt);
  assert.equal(nextDerivedRecheckTask({ queueDir: s.queueDir, readFile: s.readFile, env: ON }), null);
  assert.equal(calls.length, 1);
});

test('nextDerivedRecheckTask returns a plain object, never a promise, and writes nothing', () => {
  const s = setup(finding());
  const before = fs.readFileSync(s.file, 'utf8');
  const c = nextDerivedRecheckTask({ queueDir: s.queueDir, readFile: s.readFile, env: ON });
  assert.equal(c instanceof Promise, false);
  assert.equal(typeof (c && c.then), 'undefined');
  assert.deepEqual(c, {
    id: 'derived-recheck-f1',
    domain: 'derived_recheck',
    source: 'derived_recheck',
    title: 'Dead branch',
    promptContext: { findingId: 'f1', findingFile: s.file },
  });
  assert.equal(fs.readFileSync(s.file, 'utf8'), before);
  assert.equal(fs.existsSync(s.logPath), false);
  fs.unlinkSync(s.file);
  assert.equal(nextDerivedRecheckTask({ queueDir: s.queueDir, readFile: s.readFile, env: ON }), null);
});

test('a cited file that changes during the read leaves the finding unwritten and logs nothing', async () => {
  const s = setup(finding());
  const before = fs.readFileSync(s.file, 'utf8');
  const lines = [];
  const ask = async () => { s.store['src/a.js'] = 'const a = 2;'; return FIXED; };
  const r = await claimAndHandle(s, ask, ON, (l) => lines.push(l));
  assert.equal(r.ok, false);
  assert.equal(r.decision, 'hold');
  assert.equal(fs.readFileSync(s.file, 'utf8'), before);
  assert.equal(fs.existsSync(s.archived), false);
  assert.equal(fs.existsSync(s.logPath), false);
  assert.match(lines[0], /changed or vanished during the read/);
});

test('a verdict log that cannot be written moves nothing and returns the failure', async () => {
  const s = setup(finding());
  fs.mkdirSync(s.logPath);
  const { ask } = replying(FIXED);
  const r = await handleRecheckTask(
    { title: 'Dead branch', promptContext: { findingId: 'f1', findingFile: s.file } },
    { queueDir: s.queueDir, readFile: s.readFile, ask, log: () => {}, now: NOW, env: ON },
  );
  assert.equal(r.ok, false);
  assert.equal(r.decision, 'hold');
  assert.match(r.reason, /verdict log could not be written/);
  assert.equal(fs.existsSync(s.file), true);
  assert.equal(fs.existsSync(s.archived), false);
});

test('a rejected model call writes no verdict line and leaves the finding waiting', async () => {
  const s = setup(finding());
  const before = fs.readFileSync(s.file, 'utf8');
  const ask = async () => { throw new Error('model down'); };
  const r = await claimAndHandle(s, ask, ON);
  assert.equal(r.ok, false);
  assert.equal(fs.readFileSync(s.file, 'utf8'), before);
  assert.equal(fs.existsSync(s.logPath), false);
  assert.ok(nextDerivedRecheckTask({ queueDir: s.queueDir, readFile: s.readFile, env: ON }));
});

test('a finding gone from derived/ is CANNOT_TELL, writes nothing to the queue, and logs one line', async () => {
  const s = setup(finding());
  fs.unlinkSync(s.file);
  const { ask, calls } = replying(FIXED);
  const r = await handleRecheckTask(
    { title: 'Dead branch', promptContext: { findingId: 'f1', findingFile: s.file } },
    { queueDir: s.queueDir, readFile: s.readFile, ask, log: () => {}, now: NOW, env: ON },
  );
  assert.equal(r.verdict, 'CANNOT_TELL');
  assert.equal(calls.length, 0);
  assert.deepEqual(fs.readdirSync(path.join(s.queueDir, 'derived')), []);
  assert.equal(fs.existsSync(s.archived), false);
  const logs = readLog(s.logPath);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].verdict, 'CANNOT_TELL');
});
