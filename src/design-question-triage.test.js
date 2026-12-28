'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runDesignQuestionTriage } = require('./design-question-triage');

// Temp repo with a three-line source file for the Q3 fact check.
const REPO = fs.mkdtempSync(path.join(os.tmpdir(), 'dqt-repo-'));
fs.mkdirSync(path.join(REPO, 'src'));
fs.writeFileSync(path.join(REPO, 'src', 'a.js'), 'one\ntwo\nthree\n');

function tmpLedger() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dqt-ledger-'));
  const file = path.join(dir, 'ledger.ndjson');
  return {
    file,
    append: (text) => fs.appendFileSync(file, text),
    rows: () => fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)),
  };
}

function fakeAsk(replies) {
  const calls = [];
  const ask = async (arg) => {
    calls.push(arg);
    const next = replies.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { ask, calls };
}

const registeredFor = (project) => (project === 'repo-a' ? { repoRoot: REPO } : null);
const isOwnerOnly = (kind) => ['money', 'product-choice'].includes(kind);
const BODY = 'Please fix the parser now.';

test('critical not archived', async () => {
  const ledger = tmpLedger();
  const { ask, calls } = fakeAsk([{ answer: 'none', quote: 'fix the parser' }]);
  const r = await runDesignQuestionTriage({
    task: { body: BODY, project: 'repo-a' },
    ask, registeredFor, isOwnerOnly,
    stalledCritical: { id: 'stalled-1' },
    ledger,
  });
  assert.equal(r.action, 'skip-critical');
  assert.notEqual(r.action, 'archive-suggested');
  assert.equal(calls.length, 0);
  assert.equal(ledger.rows().length, 1);
});

test('empty project up', async () => {
  const ledger = tmpLedger();
  const { ask, calls } = fakeAsk([{ answer: 'none', quote: 'fix the parser' }]);
  const r = await runDesignQuestionTriage({
    task: { body: BODY, project: '' },
    ask, registeredFor, isOwnerOnly,
    stalledCritical: null,
    ledger,
  });
  assert.equal(r.action, 'up');
  assert.notEqual(r.action, 'archive-suggested');
  assert.equal(calls.length, 1);
  assert.equal(ledger.rows()[0].action, 'up');
});

test('owner-only kind to owner', async () => {
  const ledger = tmpLedger();
  const { ask, calls } = fakeAsk([]);
  const r = await runDesignQuestionTriage({
    task: { body: BODY, project: 'repo-a', reply: { kind: 'money' } },
    ask, registeredFor, isOwnerOnly,
    stalledCritical: null,
    ledger,
  });
  assert.equal(r.action, 'owner');
  assert.equal(calls.length, 0);
});

test('first settling question ends run', async () => {
  const ledger = tmpLedger();
  const { ask, calls } = fakeAsk([
    { answer: 'none', quote: 'fix the parser' },
    { answer: 'yes', file: 'src/a.js', line: 2 },
  ]);
  const r = await runDesignQuestionTriage({
    task: { body: BODY, project: 'repo-a' },
    ask, registeredFor, isOwnerOnly,
    stalledCritical: null,
    ledger,
  });
  assert.equal(r.action, 'archive-suggested');
  assert.equal(calls.length, 1);
  const rows = ledger.rows();
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['action', 'at', 'quote', 'reason', 'step']);
  assert.equal(rows[0].quote, 'fix the parser');
});

test('fact without file and line refused', async () => {
  const ledger = tmpLedger();
  const { ask } = fakeAsk([
    { answer: 'yes', quote: 'fix the parser' },
    { answer: 'yes' },
  ]);
  const refused = await runDesignQuestionTriage({
    task: { body: BODY, project: 'repo-a' },
    ask, registeredFor, isOwnerOnly,
    stalledCritical: null,
    ledger,
  });
  assert.equal(refused.action, 'up');

  const ledger2 = tmpLedger();
  const ok = fakeAsk([
    { answer: 'yes', quote: 'fix the parser' },
    { answer: 'yes', file: 'src/a.js', line: 2, fact: 'two' },
  ]);
  const answered = await runDesignQuestionTriage({
    task: { body: BODY, project: 'repo-a' },
    ask: ok.ask, registeredFor, isOwnerOnly,
    stalledCritical: null,
    ledger: ledger2,
  });
  assert.deepEqual(answered, { action: 'answered', reason: 'fact verified at file and line', file: 'src/a.js', line: 2, fact: 'two' });
  assert.equal(ledger2.rows().at(-1).line, 2);
});

test('a quoted text that does not stand on the named line is refused', async () => {
  for (const wrong of [{ line: 3, fact: 'two' }, { line: 2 }, { line: 2, fact: ' ' }, { line: 9, fact: 'two' }, { line: '2', fact: 'two' }, { line: 1, fact: 'x', file: '../a.js' }]) {
    const ledger = tmpLedger();
    const { ask } = fakeAsk([{ answer: 'yes', quote: 'fix the parser' }, { answer: 'yes', file: 'src/a.js', ...wrong }]);
    const r = await runDesignQuestionTriage({ task: { body: BODY, project: 'repo-a' }, ask, registeredFor, isOwnerOnly, stalledCritical: null, ledger });
    assert.equal(r.action, 'up', JSON.stringify(wrong));
  }
});

test('model error goes up', async () => {
  const ledger = tmpLedger();
  const { ask } = fakeAsk([new Error('timeout')]);
  const r = await runDesignQuestionTriage({
    task: { body: BODY, project: 'repo-a' },
    ask, registeredFor, isOwnerOnly,
    stalledCritical: null,
    ledger,
  });
  assert.equal(r.action, 'up');
});
