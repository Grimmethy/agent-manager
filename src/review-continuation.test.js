'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Isolate any HOME-dependent state from the real user directory.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'review-continuation-test-'));

const mod = require('./review-continuation.js');
const {
  CONTINUATION,
  ENUMERATE,
  BLOCKED,
  NOT_CONTINUATION,
  classifyContinuation,
  signatureFor,
  buildContinuationPrompt,
  buildEnumerationPrompt,
  recordRemainingWork,
  closeRemainingWork,
} = mod;

function fakeWriter() {
  const calls = [];
  const fn = (task, stage, detail) => {
    calls.push({ task, stage, detail });
    task.history = task.history || [];
    task.history.push({ stage, detail });
    return task.history[task.history.length - 1];
  };
  return { fn, calls };
}

test('a continuation finding with items resumes with the same items', () => {
  const items = ['write the parser', 'add the tests'];
  const r = classifyContinuation({ category: 'continuation', remainingWork: items });
  assert.equal(r.disposition, CONTINUATION);
  assert.deepEqual(r.items, items);
});

test('a continuation finding with no items is enumerated and not blocked', () => {
  for (const f of [
    { category: 'continuation' },
    { category: 'continuation', remainingWork: [] },
    { category: 'continuation', remainingWork: ['', '   '] },
  ]) {
    const r = classifyContinuation(f);
    assert.equal(r.disposition, ENUMERATE);
    assert.notEqual(r.disposition, BLOCKED);
    assert.deepEqual(r.items, []);
  }
});

test('non-continuation findings are NOT_CONTINUATION and not mutated', () => {
  const finding = { category: 'correctness', verdict: 'reject', remainingWork: ['x'] };
  const before = JSON.stringify(finding);
  const r = classifyContinuation(finding);
  assert.equal(r.disposition, NOT_CONTINUATION);
  assert.deepEqual(r.items, []);
  assert.equal(JSON.stringify(finding), before);
  assert.equal(classifyContinuation(null).disposition, NOT_CONTINUATION);
});

test('the prompts include the items in order and the spec text', () => {
  const items = ['first item here', 'second item here'];
  const p = buildContinuationPrompt(items);
  const i1 = p.indexOf('first item here');
  const i2 = p.indexOf('second item here');
  assert.ok(i1 >= 0 && i2 > i1, 'items present and in order');

  const spec = 'SPEC-MARKER: implement the widget';
  const e = buildEnumerationPrompt(spec);
  assert.ok(e.includes(spec), 'enumeration prompt contains the full spec');
});

test('signatures contain no vote text', () => {
  const f = { category: 'continuation', remainingWork: ['a'] };
  for (const d of [CONTINUATION, ENUMERATE, NOT_CONTINUATION]) {
    const s = signatureFor(d, f);
    assert.equal(typeof s, 'string');
    assert.doesNotMatch(s, /vote|majority/i);
  }
});

test('record and close archive the full list in history', () => {
  const items = ['alpha item', 'beta item', 'gamma item'];
  const task = { id: 't1' };
  const w = fakeWriter();

  recordRemainingWork(task, items, w.fn);
  assert.deepEqual(task.remainingWork, items);
  assert.equal(w.calls.length, 1);
  assert.equal(w.calls[0].stage, 'advisory');
  for (const it of items) assert.ok(w.calls[0].detail.includes(it));

  const archived = closeRemainingWork(task, w.fn);
  assert.deepEqual(archived, items);
  assert.equal(w.calls.length, 2);
  assert.equal(w.calls[1].stage, 'advisory');
  for (const it of items) assert.ok(w.calls[1].detail.includes(it));
  assert.deepEqual(task.remainingWork, []);
});

test('the module has no timers and no model routes', () => {
  const src = fs.readFileSync(path.join(__dirname, 'review-continuation.js'), 'utf8');
  assert.doesNotMatch(src, /setInterval|setTimeout/);
  assert.doesNotMatch(src, /local-client/);
  assert.doesNotMatch(src, /callOnce|\bcall\(/);
});
