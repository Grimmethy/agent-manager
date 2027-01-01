'use strict';
require('./test-tmp-cleanup');

// Tasks parked by the early-stop limit on a run with no turn limit are let back in once. Real sweep, temp queue, no model, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { sweepKnownFixedFailures } = require('./fix-signature-sweep.js');
const { KNOWN_FIXED } = require('./known-fixed-failures.js');

const ID = 'uncapped-run-parked-as-early-stop';
const entries = KNOWN_FIXED.filter((e) => e.id === ID);
const REASON = 'Agentic implement pass stopped early a second time (premature-budget-stop: 5 of 35 turns) -- early stops are capped at 2 and are not requeued again; needs a human';
const NOW = new Date('2026-12-30T00:00:00Z');

const parked = (extra = {}) => ({
  id: 't1', domain: 'adhoc', source: 'manual', title: 'x', promptContext: { rawText: 'do it' }, blockedReason: REASON, prematureStopCount: 2,
  implementTurns: { turnsUsed: 5, cap: null }, needsClarification: true, history: [{ stage: 'blocked', at: '2026-12-28T00:00:00Z' }], ...extra,
});

async function sweep(record, { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readmit-')), now = NOW } = {}) {
  fs.mkdirSync(path.join(dir, 'queue', 'blocked'), { recursive: true });
  if (record) fs.writeFileSync(path.join(dir, 'queue', 'blocked', `${record.id}.json`), JSON.stringify(record));
  const s = await sweepKnownFixedFailures({ pipelineDir: dir, entries, now, indexDir: path.join(dir, 'index') });
  return { dir, ids: s.requeued.map((r) => r.id) };
}

test('an uncapped run parked by the limit goes back once, with its count cleared', async () => {
  assert.equal(entries.length, 1);
  const { dir, ids } = await sweep(parked());
  assert.deepEqual(ids, ['t1']);
  const back = JSON.parse(fs.readFileSync(path.join(dir, 'queue', 'adhoc', 't1.json'), 'utf8'));
  assert.equal(back.prematureStopCount, undefined);
  assert.equal(back.blockedReason, undefined);
  assert.deepEqual(back.requeuedForFixes, [ID]);
  fs.unlinkSync(path.join(dir, 'queue', 'adhoc', 't1.json'));
  const again = await sweep(parked({ requeuedForFixes: [ID] }), { dir });
  assert.deepEqual(again.ids, [], 'never a second time');
});

test('a capped run, another reason, or a stop after the fix went live stays parked', async () => {
  assert.deepEqual((await sweep(parked({ implementTurns: { turnsUsed: 5, cap: 35 } }))).ids, []);
  assert.deepEqual((await sweep(parked({ implementTurns: undefined }))).ids, []);
  assert.deepEqual((await sweep(parked({ blockedReason: 'the tests fail' }))).ids, []);
  const { dir } = await sweep(null);
  const later = await sweep(parked({ history: [{ stage: 'blocked', at: '2026-12-31T00:00:00Z' }] }), { dir, now: new Date('2027-01-01T00:00:00Z') });
  assert.deepEqual(later.ids, []);
});
