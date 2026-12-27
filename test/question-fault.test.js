const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { holdOnFault } = require('../src/question-fault.js');

// A stub writer that upserts by cause, as the real friction writer is expected to.
function stubWriter() {
  const store = new Map();
  const calls = [];
  const fn = (record) => {
    calls.push(record);
    store.set(record.cause, record);
  };
  return { fn, store, calls };
}

// Silences the error path for one call and returns what it logged.
function quiet(run) {
  const logged = [];
  const orig = console.error;
  console.error = (msg) => logged.push(String(msg));
  try {
    return { result: run(), logged };
  } finally {
    console.error = orig;
  }
}

test('first failure writes one record with the question id', () => {
  const w = stubWriter();
  const out = holdOnFault({ id: 'question-a-1' }, 'cause-first-1', { writeFriction: w.fn });
  assert.equal(out.written, true);
  assert.equal(w.calls.length, 1);
  assert.deepEqual(w.store.get('cause-first-1').ids, ['question-a-1']);
  assert.equal(w.store.get('cause-first-1').cause, 'cause-first-1');
});

test('second failure with the same cause appends the id and creates no new record', () => {
  const w = stubWriter();
  holdOnFault({ id: 'question-b-1' }, 'cause-second-2', { writeFriction: w.fn });
  holdOnFault({ id: 'question-b-2' }, 'cause-second-2', { writeFriction: w.fn });
  assert.equal(w.store.size, 1);
  assert.deepEqual(w.store.get('cause-second-2').ids, ['question-b-1', 'question-b-2']);
});

test('a different cause opens its own record', () => {
  const w = stubWriter();
  holdOnFault({ id: 'question-c-1' }, 'cause-other-3a', { writeFriction: w.fn });
  holdOnFault({ id: 'question-c-2' }, 'cause-other-3b', { writeFriction: w.fn });
  assert.equal(w.store.size, 2);
});

test('a missing writer logs and does not throw; the question stays held', () => {
  const { result, logged } = quiet(() => holdOnFault({ id: 'question-d-1' }, 'cause-nowriter-4', {}));
  assert.equal(result.held, false);
  assert.equal(logged.length, 1);
});

test('a throwing writer logs and does not throw; the question stays held', () => {
  const { result, logged } = quiet(() => holdOnFault({ id: 'question-e-1' }, 'cause-throws-5', {
    writeFriction: () => { throw new Error('disk gone'); },
  }));
  assert.equal(result.held, true);
  assert.equal(result.written, false);
  assert.equal(logged.length, 1);
});

test('the module never decides a question and never writes a file itself', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'question-fault.js'), 'utf8');
  assert.equal(/questions\.decide/.test(src), false);
  assert.equal(/require\(['"]fs['"]\)/.test(src), false);
  assert.equal(/writeFile|process\.env/.test(src), false);
});
