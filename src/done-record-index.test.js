'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// done-record-index.js: the facts of one done folder, cached per folder in an index file.
// Run: node --test src/done-record-index.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadDoneFacts, factsOf, indexFileFor, INDEX_VERSION } = require('./done-record-index.js');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
function rec(dir, id, extra = {}) {
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, source: 'derived_task', title: `t ${id}`, terminalDisposition: 'merged', ...extra }));
}
// A reader that counts the record files it opens.
function counting() {
  const c = { n: 0, paths: [] };
  c.read = (p) => {
    c.n += 1;
    c.paths.push(path.basename(p));
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
  };
  return c;
}
function logger() {
  const lines = [];
  return { lines, log: (line) => lines.push(line) };
}

test('an unchanged done folder opens no record file on the second call', () => {
  const done = tmp('done-');
  const idx = tmp('idx-');
  rec(done, 'a'); rec(done, 'b'); rec(done, 'c');
  const c1 = counting();
  const f1 = loadDoneFacts(done, { indexDir: idx, read: c1.read });
  assert.equal(c1.n, 3);
  assert.equal(f1.length, 3);
  const c2 = counting();
  const f2 = loadDoneFacts(done, { indexDir: idx, read: c2.read });
  assert.equal(c2.n, 0);
  assert.deepEqual(f2, f1);
});

test('a record whose size changed is read again; a record moved to the archive is read there; the others are not', () => {
  const done = tmp('done-');
  const arch = tmp('arch-');
  const idx = tmp('idx-');
  rec(done, 'a'); rec(done, 'b'); rec(done, 'moved');
  loadDoneFacts(done, { indexDir: idx, read: counting().read });
  rec(done, 'a', { title: 'a much longer title than it had before' });
  const c = counting();
  loadDoneFacts(done, { indexDir: idx, read: c.read });
  assert.deepEqual(c.paths, ['a.json']);
  fs.renameSync(path.join(done, 'moved.json'), path.join(arch, 'moved.json'));
  const ca = counting();
  const fa = loadDoneFacts(arch, { indexDir: idx, read: ca.read });
  assert.deepEqual(ca.paths, ['moved.json']);
  assert.equal(fa.length, 1);
  const cd = counting();
  const fd = loadDoneFacts(done, { indexDir: idx, read: cd.read });
  assert.equal(cd.n, 0);
  assert.equal(fd.length, 2);
});

test('a corrupt index gives the same facts as a direct read, and exactly one log line with the reason', () => {
  const done = tmp('done-');
  const idx = tmp('idx-');
  rec(done, 'a', { mergedAt: '2026-01-01T00:00:00Z' }); rec(done, 'b');
  const direct = loadDoneFacts(done, { indexDir: '', read: counting().read });
  fs.writeFileSync(indexFileFor(idx, done), '{not json');
  const { lines, log } = logger();
  const viaIndex = loadDoneFacts(done, { indexDir: idx, log });
  assert.deepEqual(viaIndex, direct);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /corrupt/);
});

test('an entry whose file is gone is dropped from the index', () => {
  const done = tmp('done-');
  const idx = tmp('idx-');
  rec(done, 'a'); rec(done, 'b');
  loadDoneFacts(done, { indexDir: idx, read: counting().read });
  fs.unlinkSync(path.join(done, 'b.json'));
  const f = loadDoneFacts(done, { indexDir: idx, read: counting().read });
  assert.deepEqual(f.map((x) => x.file), ['a.json']);
  const data = JSON.parse(fs.readFileSync(indexFileFor(idx, done), 'utf8'));
  assert.deepEqual(Object.keys(data.entries), ['a.json']);
});

test('a fixture record with a 1 MB implementResponse gives an index entry under 2 KB', () => {
  const done = tmp('done-');
  const idx = tmp('idx-');
  rec(done, 'big', {
    implementResponse: `### AC-1\nStrength: Strong\n${'x'.repeat(1024 * 1024)}`,
    promptContext: { rawText: 'y'.repeat(5000), symbol: 'foo', definedIn: 'src/a.js' },
  });
  const f = loadDoneFacts(done, { indexDir: idx });
  assert.equal(f[0].genuineStrong, true);
  assert.equal(f[0].symbol, 'foo');
  assert.equal(f[0].rawTextHead.length, 80);
  const data = JSON.parse(fs.readFileSync(indexFileFor(idx, done), 'utf8'));
  assert.equal(data.version, INDEX_VERSION);
  const size = JSON.stringify(data.entries['big.json']).length;
  assert.ok(size < 2048, `entry is ${size} bytes`);
});

test('indexDir empty reads every record and writes no index', () => {
  const done = tmp('done-');
  rec(done, 'a');
  const c = counting();
  const { lines, log } = logger();
  loadDoneFacts(done, { indexDir: '', read: c.read, log });
  loadDoneFacts(done, { indexDir: '', read: c.read, log });
  assert.equal(c.n, 2);
  assert.deepEqual(lines, []);
  assert.equal(fs.existsSync(indexFileFor(os.tmpdir(), done)), false);
});

test('factsOf keeps raisedFrom: own field first, then promptContext, else null', () => {
  assert.equal(factsOf({ id: 'a', raisedFrom: 'brain-dump-1 (x)' }, 'a.json').raisedFrom, 'brain-dump-1 (x)');
  assert.equal(factsOf({ id: 'b', promptContext: { raisedFrom: 'brain-dump-2' } }, 'b.json').raisedFrom, 'brain-dump-2');
  assert.equal(factsOf({ id: 'c', raisedFrom: 5 }, 'c.json').raisedFrom, null);
  assert.equal(factsOf({ id: 'd' }, 'd.json').raisedFrom, null);
});

test('an index of another version is rebuilt silently', () => {
  const done = tmp('done-');
  const idx = tmp('idx-');
  rec(done, 'a');
  fs.writeFileSync(indexFileFor(idx, done), JSON.stringify({ version: INDEX_VERSION - 1, doneDir: done, entries: {} }));
  const c = counting();
  const { lines, log } = logger();
  const f = loadDoneFacts(done, { indexDir: idx, read: c.read, log });
  assert.equal(c.n, 1);
  assert.equal(f.length, 1);
  assert.deepEqual(lines, []);
});
