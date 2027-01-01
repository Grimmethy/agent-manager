'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { run, parseArgs, DEFAULT_IDS } = require('../scripts/backfill-files-to-create.js');

// Fake owner: records every update call and never touches disk.
function fakeOwner(ids) {
  const calls = [];
  const records = new Map(ids.map((id) => [id, { rawText: `Create src/${id.slice(0, 6)}.js with the pure helper.` }]));
  return {
    calls,
    find(id) {
      const rec = records.get(id);
      return rec ? { data: { promptContext: rec }, state: 'blocked', path: `/fake/${id}.json` } : null;
    },
    update(id, patch) {
      calls.push({ id, patch });
      return { updated: true, state: 'blocked' };
    },
  };
}

const ARGS = ['--pipeline-dir', 'fake-pipeline'];

test('dry-run without --apply writes nothing', () => {
  const owner = fakeOwner(DEFAULT_IDS);
  const res = run(ARGS, owner, () => {});
  assert.strictEqual(res.ok, true);
  assert.strictEqual(owner.calls.length, 0);
});

test('--apply writes filesToCreate for the three named records through update()', () => {
  const owner = fakeOwner(DEFAULT_IDS);
  const res = run([...ARGS, '--apply'], owner, () => {});
  assert.strictEqual(res.ok, true);
  assert.strictEqual(owner.calls.length, 3);
  for (const c of owner.calls) {
    assert.ok(DEFAULT_IDS.includes(c.id));
    assert.ok(Array.isArray(c.patch.promptContext.filesToCreate));
    assert.ok(c.patch.promptContext.filesToCreate.length > 0);
  }
});

test('a missing record is reported and makes the run not ok, with no write for it', () => {
  const owner = fakeOwner(DEFAULT_IDS.slice(0, 2));
  const res = run([...ARGS, '--apply'], owner, () => {});
  assert.strictEqual(res.ok, false);
  assert.strictEqual(owner.calls.length, 2);
});

test('an owner with no update function fails and writes nothing', () => {
  const owner = fakeOwner(DEFAULT_IDS);
  const noWrite = { find: owner.find };
  assert.throws(() => run([...ARGS, '--apply'], noWrite, () => {}));
  assert.strictEqual(owner.calls.length, 0);
});

test('an unknown argument throws and does not run the backfill', () => {
  const owner = fakeOwner(DEFAULT_IDS);
  assert.throws(() => parseArgs(['--bogus']), /unknown argument: --bogus/);
  assert.throws(() => run([...ARGS, '--bogus'], owner, () => {}), /unknown argument: --bogus/);
  assert.strictEqual(owner.calls.length, 0);
});

test('a missing --pipeline-dir throws before any record is looked up', () => {
  const owner = fakeOwner(DEFAULT_IDS);
  let finds = 0;
  const counting = { ...owner, find(id, o) { finds++; return owner.find(id, o); } };
  assert.throws(() => run(['--apply'], counting, () => {}), /--pipeline-dir is required/);
  assert.strictEqual(finds, 0);
  assert.strictEqual(owner.calls.length, 0);
});

test('--ids limits the run to the listed records', () => {
  const owner = fakeOwner(DEFAULT_IDS);
  const res = run([...ARGS, '--apply', '--ids', DEFAULT_IDS[1]], owner, () => {});
  assert.strictEqual(res.ok, true);
  assert.strictEqual(owner.calls.length, 1);
  assert.strictEqual(owner.calls[0].id, DEFAULT_IDS[1]);
});

test('a write that reports updated:false makes the run not ok', () => {
  const owner = fakeOwner(DEFAULT_IDS.slice(0, 1));
  owner.update = (id, patch) => {
    owner.calls.push({ id, patch });
    return { updated: false, reason: 'locked' };
  };
  const lines = [];
  const res = run([...ARGS, '--apply'], owner, (l) => lines.push(l));
  assert.strictEqual(res.ok, false);
  assert.strictEqual(owner.calls.length, 1);
  assert.ok(lines.some((l) => l.includes('not written') && l.includes('locked')));
});
