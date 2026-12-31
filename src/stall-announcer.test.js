'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const queueEvents = require('./queue-events.js');
const { start } = require('./stall-announcer.js');

// Every pipeline here is a temporary folder under the OS temp directory. No real pipeline or journal is touched.
function mkPipeline() {
  const p = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-announcer-'));
  fs.mkdirSync(path.join(p, 'queue', 'blocked'), { recursive: true });
  fs.mkdirSync(path.join(p, 'queue', 'needs-clarification'), { recursive: true });
  return p;
}

// A fake watch: records each folder's callback so a test can deliver the event fs.watch would deliver.
function fakeWatch() {
  const cbs = new Map();
  const watch = (dir, cb) => {
    cbs.set(dir, cb);
    return { on() {}, close() {} };
  };
  const fire = (pipelineDir, stage, name) => cbs.get(path.join(pipelineDir, 'queue', stage))('rename', name);
  return { watch, fire };
}

function stallsOf(p) {
  const file = queueEvents.journalPath(p);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === 'task_stalled');
}

function writeRecord(p, stage, name, rec) {
  fs.writeFileSync(path.join(p, 'queue', stage, name), JSON.stringify(rec));
}

const quiet = () => {};

// One needs-clarification record through a started announcer; returns the reason of the one task_stalled event.
function clarificationReason(rec) {
  const p = mkPipeline();
  const fw = fakeWatch();
  const s = start({ projects: [{ pipelineDir: p }], watch: fw.watch, log: quiet });
  writeRecord(p, 'needs-clarification', 'T-NC.json', Object.assign({ taskId: 'T-NC' }, rec));
  fw.fire(p, 'needs-clarification', 'T-NC.json');
  const evs = stallsOf(p);
  s.stop();
  assert.equal(evs.length, 1);
  return evs[0].reason;
}

test('needs-clarification: reason and openQuestions give "reason: openQuestions"', () => {
  assert.equal(
    clarificationReason({ needsClarification: { reason: 'ambiguous-scope', openQuestions: 'Which branch should this land on?' } }),
    'ambiguous-scope: Which branch should this land on?',
  );
});

test('needs-clarification: reason and openQuestions are cut to 1000 characters', () => {
  const r = clarificationReason({ needsClarification: { reason: 'kind', openQuestions: 'q'.repeat(3000) } });
  assert.equal(r.length, 1000);
  assert.ok(r.startsWith('kind: qqq'));
});

test('needs-clarification: openQuestions as a list gives every string in the reason', () => {
  const r = clarificationReason({ needsClarification: { reason: 'ambiguous-scope', openQuestions: ['Which branch should this land on?', 'Who signs off?'] } });
  assert.equal(r, 'ambiguous-scope: Which branch should this land on?; Who signs off?');
});

test('needs-clarification: a list with no usable string behaves as if openQuestions were missing', () => {
  assert.equal(
    clarificationReason({ needsClarification: { reason: 'kind', openQuestions: ['', '   ', 3] } }),
    clarificationReason({ needsClarification: { reason: 'kind' } }),
  );
});

test('needs-clarification: only a question gives that text', () => {
  assert.equal(clarificationReason({ needsClarification: { question: 'Only the question?' } }), 'Only the question?');
});

test('needs-clarification: no usable text gives "no reason recorded"', () => {
  assert.equal(clarificationReason({ needsClarification: {} }), 'no reason recorded');
  assert.equal(clarificationReason({}), 'no reason recorded');
});

test('needs-clarification: no usable text with a last history detail gives "no reason recorded: <detail>"', () => {
  assert.equal(
    clarificationReason({ needsClarification: { reason: '', openQuestions: '' }, history: [{ detail: 'first' }, { detail: 'asked the owner' }] }),
    'no reason recorded: asked the owner',
  );
});

test('a record moved into queue/blocked gives exactly one task_stalled event with its blockedReason', () => {
  const p = mkPipeline();
  const fw = fakeWatch();
  const s = start({ projects: [{ pipelineDir: p }], watch: fw.watch, log: quiet });
  // written outside the watched folder, then moved in, as shell mv or queue-owner does
  const src = path.join(p, 'incoming.json');
  fs.writeFileSync(src, JSON.stringify({ taskId: 'T-MOVE', blockedReason: 'verifier failed twice' }));
  fs.renameSync(src, path.join(p, 'queue', 'blocked', 'T-MOVE.json'));
  fw.fire(p, 'blocked', 'T-MOVE.json');
  const evs = stallsOf(p);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].taskId, 'T-MOVE');
  assert.equal(evs[0].project, p);
  assert.equal(evs[0].stage, 'blocked');
  assert.equal(evs[0].reason, 'verifier failed twice');
  s.stop();
});

test('a record written straight into queue/needs-clarification gives exactly one event with the question', () => {
  const p = mkPipeline();
  const fw = fakeWatch();
  const s = start({ projects: [{ pipelineDir: p }], watch: fw.watch, log: quiet });
  writeRecord(p, 'needs-clarification', 'T-ASK.json', { taskId: 'T-ASK', needsClarification: 'Which branch should this land on?' });
  fw.fire(p, 'needs-clarification', 'T-ASK.json');
  const evs = stallsOf(p);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].stage, 'needs-clarification');
  assert.equal(evs[0].reason, 'Which branch should this land on?');
  s.stop();
});

test('rewriting a record in place gives no further event', () => {
  const p = mkPipeline();
  const fw = fakeWatch();
  const s = start({ projects: [{ pipelineDir: p }], watch: fw.watch, log: quiet });
  writeRecord(p, 'blocked', 'T-RW.json', { taskId: 'T-RW', blockedReason: 'first' });
  fw.fire(p, 'blocked', 'T-RW.json');
  // atomic rewrite: temp file then rename over the record
  const tmp = path.join(p, 'queue', 'blocked', 'T-RW.json.tmp');
  fs.writeFileSync(tmp, JSON.stringify({ taskId: 'T-RW', blockedReason: 'second' }));
  fs.renameSync(tmp, path.join(p, 'queue', 'blocked', 'T-RW.json'));
  fw.fire(p, 'blocked', 'T-RW.json');
  fw.fire(p, 'blocked', 'T-RW.json');
  assert.equal(stallsOf(p).length, 1);
  s.stop();
});

test('a record that leaves and comes back is announced again', () => {
  const p = mkPipeline();
  const fw = fakeWatch();
  const s = start({ projects: [{ pipelineDir: p }], watch: fw.watch, log: quiet });
  const file = path.join(p, 'queue', 'blocked', 'T-BACK.json');
  writeRecord(p, 'blocked', 'T-BACK.json', { taskId: 'T-BACK', blockedReason: 'stuck' });
  fw.fire(p, 'blocked', 'T-BACK.json');
  fs.unlinkSync(file);
  fw.fire(p, 'blocked', 'T-BACK.json');
  writeRecord(p, 'blocked', 'T-BACK.json', { taskId: 'T-BACK', blockedReason: 'stuck again' });
  fw.fire(p, 'blocked', 'T-BACK.json');
  const evs = stallsOf(p);
  assert.equal(evs.length, 2);
  assert.equal(evs[1].reason, 'stuck again');
  s.stop();
});

test('a record that arrived while the announcer was stopped is announced at the next start', () => {
  const p = mkPipeline();
  // an earlier stall was announced before the announcer stopped
  queueEvents.append(p, { type: 'task_stalled', taskId: 'T-OLD', project: p, stage: 'blocked', reason: 'old', at: '2020-01-01T00:00:00.000Z' });
  // arrives while nothing is running
  writeRecord(p, 'blocked', 'T-GAP.json', { taskId: 'T-GAP', blockedReason: 'arrived while down' });
  const s = start({ projects: [{ pipelineDir: p }], watch: fakeWatch().watch, log: quiet });
  const evs = stallsOf(p);
  assert.equal(evs.length, 2);
  assert.equal(evs[1].taskId, 'T-GAP');
  assert.equal(evs[1].reason, 'arrived while down');
  s.stop();
});

test('a first run with no task_stalled event announces no old records', () => {
  const p = mkPipeline();
  writeRecord(p, 'blocked', 'T-LEFT.json', { taskId: 'T-LEFT', blockedReason: 'from long ago' });
  writeRecord(p, 'needs-clarification', 'T-LEFT2.json', { taskId: 'T-LEFT2', needsClarification: 'old question' });
  const s = start({ projects: [{ pipelineDir: p }], watch: fakeWatch().watch, log: quiet });
  assert.equal(stallsOf(p).length, 0);
  s.stop();
});

test('a journal that cannot be written is logged and the process goes on', () => {
  const p = mkPipeline();
  // a plain file where the queue-events folder must be makes every append fail
  fs.writeFileSync(path.join(p, 'queue-events'), 'not a folder');
  const logged = [];
  const fw = fakeWatch();
  const s = start({ projects: [{ pipelineDir: p }], watch: fw.watch, log: (m) => logged.push(m) });
  writeRecord(p, 'blocked', 'T-BAD.json', { taskId: 'T-BAD', blockedReason: 'x' });
  assert.doesNotThrow(() => fw.fire(p, 'blocked', 'T-BAD.json'));
  assert.ok(logged.some((m) => /could not append task_stalled for T-BAD/.test(m)), logged.join('\n'));
  // the process keeps going: a later event is still handled
  fs.rmSync(path.join(p, 'queue-events'));
  fw.fire(p, 'blocked', 'T-BAD.json');
  assert.equal(stallsOf(p).length, 1);
  s.stop();
});

test('a real fs.watch on queue/blocked announces a record moved in', async () => {
  const p = mkPipeline();
  const s = start({ projects: [{ pipelineDir: p }], log: quiet });
  const src = path.join(p, 'incoming-real.json');
  fs.writeFileSync(src, JSON.stringify({ taskId: 'T-REAL', blockedReason: 'real watch' }));
  fs.renameSync(src, path.join(p, 'queue', 'blocked', 'T-REAL.json'));
  const deadline = Date.now() + 5000;
  while (stallsOf(p).length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  s.stop();
  const evs = stallsOf(p);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].taskId, 'T-REAL');
});

test('a half-written record is announced only once it is readable', () => {
  const p = mkPipeline();
  const fw = fakeWatch();
  const s = start({ projects: [{ pipelineDir: p }], watch: fw.watch, log: quiet });
  fs.writeFileSync(path.join(p, 'queue', 'needs-clarification', 'T-HALF.json'), '{"taskId":');
  fw.fire(p, 'needs-clarification', 'T-HALF.json');
  assert.equal(stallsOf(p).length, 0);
  writeRecord(p, 'needs-clarification', 'T-HALF.json', { taskId: 'T-HALF', needsClarification: 'Done now?' });
  fw.fire(p, 'needs-clarification', 'T-HALF.json');
  const evs = stallsOf(p);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].reason, 'Done now?');
  s.stop();
});

test('at start, a record newer than the newest task_stalled event is announced and an older one is not', () => {
  const p = mkPipeline();
  const stall = '2020-01-01T00:00:00.000Z';
  const journal = queueEvents.journalPath(p);
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, JSON.stringify({ type: 'task_stalled', taskId: 'T-OLD', project: p, stage: 'blocked', reason: 'old', at: stall }) + '\n');
  writeRecord(p, 'blocked', 'T-OLDREC.json', { taskId: 'T-OLDREC', blockedReason: 'older than the stall' });
  writeRecord(p, 'blocked', 'T-NEWREC.json', { taskId: 'T-NEWREC', blockedReason: 'newer than the stall' });
  fs.utimesSync(path.join(p, 'queue', 'blocked', 'T-OLDREC.json'), new Date('2019-06-01T00:00:00Z'), new Date('2019-06-01T00:00:00Z'));
  fs.utimesSync(path.join(p, 'queue', 'blocked', 'T-NEWREC.json'), new Date('2021-01-01T00:00:00Z'), new Date('2021-01-01T00:00:00Z'));
  const s = start({ projects: [{ pipelineDir: p }], watch: fakeWatch().watch, log: quiet });
  const ids = stallsOf(p).map((e) => e.taskId).filter((id) => id !== 'T-OLD');
  assert.deepEqual(ids, ['T-NEWREC']);
  s.stop();
});

test('a blocked record with a long blockedReason is cut to 1000 characters', () => {
  const p = mkPipeline();
  const fw = fakeWatch();
  const s = start({ projects: [{ pipelineDir: p }], watch: fw.watch, log: quiet });
  writeRecord(p, 'blocked', 'T-LONG.json', { taskId: 'T-LONG', blockedReason: 'b'.repeat(3000) });
  fw.fire(p, 'blocked', 'T-LONG.json');
  const evs = stallsOf(p);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].reason, 'b'.repeat(1000));
  s.stop();
});

test('a blocked record with no blockedReason gives "no reason recorded" with its last history detail', () => {
  const p = mkPipeline();
  const fw = fakeWatch();
  const s = start({ projects: [{ pipelineDir: p }], watch: fw.watch, log: quiet });
  writeRecord(p, 'blocked', 'T-NOREASON.json', { taskId: 'T-NOREASON', history: [{ detail: 'first' }, { detail: 'verifier failed' }] });
  fw.fire(p, 'blocked', 'T-NOREASON.json');
  const evs = stallsOf(p);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].reason, 'no reason recorded: verifier failed');
  s.stop();
});
