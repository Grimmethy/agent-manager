'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { machineRows, readLastPages, writeLastPages, FILE_NAME } = require('./machine-rows.js');

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'machine-rows-'));

test('linked row for a machine with pages, not-indexed row with since date otherwise', () => {
  const rows = machineRows({
    machines: ['alpha', 'beta'],
    pagesByMachine: { alpha: [{ folder: '.', name: 'folder-x.md' }] },
    lastPagesByMachine: { beta: '2026-01-02T00:00:00.000Z' },
    now: '2026-12-24T00:00:00.000Z',
  });
  assert.deepEqual(rows, [
    { machine: 'alpha', kind: 'linked', href: 'machine.md', text: 'alpha' },
    { machine: 'beta', kind: 'not-indexed', text: 'not indexed yet', since: '2026-01-02T00:00:00.000Z' },
  ]);
});

test('a machine with an empty pages list is not-indexed', () => {
  const rows = machineRows({ machines: ['gamma'], pagesByMachine: { gamma: { pages: [] } }, now: 'T' });
  assert.equal(rows[0].kind, 'not-indexed');
});

test('a machine missing from lastPagesByMachine uses now as its since date', () => {
  const rows = machineRows({ machines: ['delta'], pagesByMachine: {}, lastPagesByMachine: {}, now: '2026-12-24T00:00:00.000Z' });
  assert.equal(rows[0].since, '2026-12-24T00:00:00.000Z');
});

test('one row per machine, in input order', () => {
  const machines = ['c', 'a', 'b'];
  const rows = machineRows({ machines, now: 'T' });
  assert.deepEqual(rows.map((r) => r.machine), machines);
});

test('readLastPages returns {} when the state file is missing', () => {
  const dir = tempDir();
  assert.deepEqual(readLastPages(dir), {});
});

test('readLastPages throws an error naming the path when the file is corrupt', () => {
  const dir = tempDir();
  const file = path.join(dir, FILE_NAME);
  fs.writeFileSync(file, '{not json');
  assert.throws(() => readLastPages(dir), (e) => e.message.includes(file));
});

test('writeLastPages then readLastPages round-trips the map in machine-last-pages.json', () => {
  const dir = tempDir();
  const map = { alpha: '2026-01-02T00:00:00.000Z', beta: '2026-03-04T00:00:00.000Z' };
  writeLastPages(dir, map);
  assert.ok(fs.existsSync(path.join(dir, 'machine-last-pages.json')));
  assert.deepEqual(readLastPages(dir), map);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
});
