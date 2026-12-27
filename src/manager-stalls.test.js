'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { stalledWork } = require('./manager-stalls');

const STOPPED = ['blocked', 'needs-clarification'];

test('blocked and needs-clarification records are returned with the right since', () => {
  const entries = [
    {
      state: 'blocked',
      record: {
        id: 'T-1',
        status: 'pending',
        history: [
          { stage: 'pending', at: '2026-01-01T00:00:00Z' },
          { stage: 'blocked', at: '2026-01-02T00:00:00Z' },
          { stage: 'coordinating', at: '2026-01-03T00:00:00Z' },
          { stage: 'blocked', at: '2026-01-04T00:00:00Z' },
        ],
      },
    },
    {
      state: 'needs-clarification',
      record: {
        id: 'T-2',
        history: [
          { stage: 'drafting', at: '2026-02-01T00:00:00Z' },
          { stage: 'needs-clarification', at: '2026-02-05T00:00:00Z' },
        ],
      },
    },
  ];
  assert.deepStrictEqual(stalledWork(entries, STOPPED), [
    { id: 'T-1', state: 'blocked', since: '2026-01-04T00:00:00Z' },
    { id: 'T-2', state: 'needs-clarification', since: '2026-02-05T00:00:00Z' },
  ]);
});

test('records in pending, adhoc, coordinating and done are not returned', () => {
  const entries = ['pending', 'adhoc', 'coordinating', 'done'].map((state, i) => ({
    state,
    record: { id: `X-${i}`, history: [{ stage: state, at: '2026-03-01T00:00:00Z' }] },
  }));
  assert.deepStrictEqual(stalledWork(entries, STOPPED), []);
});

test('since falls back to the last history entry when none matches the state', () => {
  const entries = [
    {
      state: 'blocked',
      record: {
        id: 'F-1',
        history: [
          { stage: 'drafting', at: '2026-04-01T00:00:00Z' },
          { stage: 'review', at: '2026-04-02T00:00:00Z' },
        ],
      },
    },
  ];
  assert.deepStrictEqual(stalledWork(entries, STOPPED), [
    { id: 'F-1', state: 'blocked', since: '2026-04-02T00:00:00Z' },
  ]);
});

test('since is null and the task is still listed when there is no history', () => {
  const entries = [
    { state: 'needs-clarification', record: { id: 'N-1' } },
    { state: 'blocked', record: { id: 'N-2', history: [] } },
  ];
  assert.deepStrictEqual(stalledWork(entries, STOPPED), [
    { id: 'N-1', state: 'needs-clarification', since: null },
    { id: 'N-2', state: 'blocked', since: null },
  ]);
});

test('a record.status of pending does not hide a blocked record', () => {
  const entries = [{ state: 'blocked', record: { id: 'S-1', status: 'pending', history: [] } }];
  assert.strictEqual(stalledWork(entries, STOPPED).length, 1);
});

test('manager-stalls.js contains no setInterval, setTimeout or sleep', () => {
  const src = fs.readFileSync(path.join(__dirname, 'manager-stalls.js'), 'utf8');
  for (const word of ['setInterval', 'setTimeout', 'sleep']) {
    assert.ok(!src.includes(word), `found ${word}`);
  }
});
