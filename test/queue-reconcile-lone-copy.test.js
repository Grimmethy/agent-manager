'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sweepDuplicates } = require('../src/queue-reconcile.js');

function queueWith(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lone-copy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(dir, 'queue', f)), { recursive: true });
    fs.writeFileSync(path.join(dir, 'queue', f), '{}');
  }
  return dir;
}

test('a single copy in a folder without a progress rank is not listed as a duplicate', (t) => {
  const dir = queueWith(t, ['done/a.json', 'approved/b.json', 'blocked/c.json', 'needs-clarification/d.json', 'pending/e.json']);
  const out = sweepDuplicates(dir);
  assert.equal(out.scanned, 5);
  assert.deepEqual(out.records, []);
});

test('two copies are still listed when one sits in a folder without a rank', (t) => {
  const dir = queueWith(t, ['done/two.json', 'pending/two.json', 'done/lone.json']);
  const out = sweepDuplicates(dir);
  assert.deepEqual(out.records.map((r) => [r.id, r.copies.length, r.decision.reason]), [['two', 2, 'unranked-state']]);
});
