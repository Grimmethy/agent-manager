'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { escalateParkedPremium } = require('./needs-clarification-escalation');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nc-escalation-'));
}

function makeWriter(dir) {
  return (record) => fs.writeFileSync(path.join(dir, record.id + '.json'), JSON.stringify(record));
}

function makeRecord(overrides) {
  return Object.assign({
    id: 'HUB0001',
    premiumPriority: true,
    ncTriageDecision: 'leave-for-human',
    ncTriageReviewedAt: '2026-01-01T00:00:00.000Z',
    history: [],
  }, overrides);
}

function stubAsk() {
  const calls = [];
  const fn = (record) => { calls.push(record.id); };
  fn.calls = calls;
  return fn;
}

test('premium stamped record gets exactly one owner question across two passes', () => {
  const dir = tempDir();
  const write = makeWriter(dir);
  const record = makeRecord({});
  const ask = stubAsk();
  const first = escalateParkedPremium([record], { passStartedAt: '2026-06-01T00:00:00.000Z', askOwner: ask, writeRecord: write, flagValue: 'on' });
  const second = escalateParkedPremium([record], { passStartedAt: '2026-06-02T00:00:00.000Z', askOwner: ask, writeRecord: write, flagValue: 'on' });
  assert.equal(ask.calls.length, 1);
  assert.equal(first.asked, 1);
  assert.equal(second.asked, 0);
  assert.equal(record.ncOwnerAskState, 'sent');
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'HUB0001.json'), 'utf8'));
  assert.equal(persisted.ncOwnerAskState, 'sent');
});

test('non-premium parked record gets zero owner questions', () => {
  const dir = tempDir();
  const record = makeRecord({ premiumPriority: false });
  const ask = stubAsk();
  escalateParkedPremium([record], { passStartedAt: '2026-06-01T00:00:00.000Z', askOwner: ask, writeRecord: makeWriter(dir), flagValue: 'on' });
  assert.equal(ask.calls.length, 0);
});

test('record stamped on the current pass gets zero owner questions', () => {
  const dir = tempDir();
  const record = makeRecord({ ncTriageReviewedAt: '2026-06-01T00:00:00.000Z' });
  const ask = stubAsk();
  escalateParkedPremium([record], { passStartedAt: '2026-06-01T00:00:00.000Z', askOwner: ask, writeRecord: makeWriter(dir), flagValue: 'on' });
  assert.equal(ask.calls.length, 0);
});

test('throwing askOwner clears claim, counts attempts, and stops at 3', () => {
  const dir = tempDir();
  const write = makeWriter(dir);
  const record = makeRecord({ id: 'HUB0002' });
  let calls = 0;
  const failing = () => { calls += 1; throw new Error('boom'); };
  const days = ['2026-06-01', '2026-06-02', '2026-06-03'];
  for (let i = 0; i < 3; i++) {
    escalateParkedPremium([record], { passStartedAt: days[i] + 'T00:00:00.000Z', askOwner: failing, writeRecord: write, flagValue: 'on' });
    assert.ok(!record.ncOwnerAskedAt);
    assert.equal(record.ncOwnerAskAttempts, i + 1);
  }
  assert.equal(record.ncOwnerAskState, 'failed');
  assert.equal(calls, 3);
  escalateParkedPremium([record], { passStartedAt: '2026-06-04T00:00:00.000Z', askOwner: failing, writeRecord: write, flagValue: 'on' });
  assert.equal(calls, 3);
});

test('flag off gives zero owner questions', () => {
  const dir = tempDir();
  const record = makeRecord({});
  const ask = stubAsk();
  escalateParkedPremium([record], { passStartedAt: '2026-06-01T00:00:00.000Z', askOwner: ask, writeRecord: makeWriter(dir), flagValue: 'off' });
  assert.equal(ask.calls.length, 0);
});
