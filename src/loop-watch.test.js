'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readLoops, LEDGER_CAP_BYTES } = require('./loop-watch.js');

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-watch-'));
  const opsDir = path.join(root, 'ops');
  const pipelineDir = path.join(root, 'pipeline');
  fs.mkdirSync(opsDir);
  fs.mkdirSync(pipelineDir);
  return { root, opsDir, pipelineDir };
}

function writeLedger(opsDir, file, times) {
  const lines = times.map((ms) => JSON.stringify({ at: new Date(ms).toISOString(), outcome: 'ok' }));
  fs.writeFileSync(path.join(opsDir, file), lines.join('\n') + '\n');
}

function makeEntries(dir, count, mtimesMs) {
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < count; i++) {
    const f = path.join(dir, `task-${i}.json`);
    fs.writeFileSync(f, '{}');
    if (mtimesMs && mtimesMs[i] !== undefined) {
      fs.utimesSync(f, mtimesMs[i] / 1000, mtimesMs[i] / 1000);
    }
  }
}

function byNameOf(loops, name) {
  return loops.find((l) => l.name === name);
}

test('merge checker inside its usual gap is not stopped', () => {
  const fx = makeFixture();
  writeLedger(fx.opsDir, 'checker-ledger.jsonl', [0, 1000, 2000]);
  const loops = readLoops({ opsDir: fx.opsDir, pipelineDir: fx.pipelineDir, now: 2500 });
  const m = byNameOf(loops, 'merge checker');
  assert.equal(m.unknown, false);
  assert.equal(m.lastResultAt, 2000);
  assert.equal(m.usualGapMs, 1000);
  assert.equal(m.stopped, false);
  assert.equal(m.waiting, null);
});

test('merge checker past its usual gap is stopped', () => {
  const fx = makeFixture();
  writeLedger(fx.opsDir, 'checker-ledger.jsonl', [0, 1000, 2000]);
  const loops = readLoops({ opsDir: fx.opsDir, pipelineDir: fx.pipelineDir, now: 4000 });
  const m = byNameOf(loops, 'merge checker');
  assert.equal(m.unknown, false);
  assert.equal(m.stopped, true);
});

test('review past its gap with work waiting is stopped', () => {
  const fx = makeFixture();
  makeEntries(path.join(fx.pipelineDir, 'approved'), 3, [0, 1000, 2000]);
  makeEntries(path.join(fx.pipelineDir, 'review'), 2, []);
  const loops = readLoops({ opsDir: fx.opsDir, pipelineDir: fx.pipelineDir, now: 4000 });
  const r = byNameOf(loops, 'review');
  assert.equal(r.unknown, false);
  assert.equal(r.waiting, 2);
  assert.equal(r.usualGapMs, 1000);
  assert.equal(r.stopped, true);
});

test('review with nothing waiting is not stopped even past its gap', () => {
  const fx = makeFixture();
  makeEntries(path.join(fx.pipelineDir, 'approved'), 3, [0, 1000, 2000]);
  makeEntries(path.join(fx.pipelineDir, 'review'), 0, []);
  const loops = readLoops({ opsDir: fx.opsDir, pipelineDir: fx.pipelineDir, now: 4000 });
  const r = byNameOf(loops, 'review');
  assert.equal(r.waiting, 0);
  assert.equal(r.oldestWaitingAt, null);
  assert.equal(r.stopped, false);
});

test('missing ledger gives unknown and not stopped', () => {
  const fx = makeFixture();
  const loops = readLoops({ opsDir: fx.opsDir, pipelineDir: fx.pipelineDir, now: 4000 });
  const m = byNameOf(loops, 'merger');
  assert.equal(m.unknown, true);
  assert.equal(m.stopped, false);
  assert.equal(m.lastResultAt, null);
  assert.equal(m.usualGapMs, null);
});

test('a ledger with fewer than two results is unknown', () => {
  const fx = makeFixture();
  writeLedger(fx.opsDir, 'merger-ledger.jsonl', [1000]);
  const loops = readLoops({ opsDir: fx.opsDir, pipelineDir: fx.pipelineDir, now: 9000 });
  const m = byNameOf(loops, 'merger');
  assert.equal(m.unknown, true);
  assert.equal(m.stopped, false);
});

test('a ledger over 256 KB reads at most the cap and no record is opened', () => {
  const fx = makeFixture();
  const times = [];
  for (let i = 0; i < 6000; i++) times.push(1000 * i);
  writeLedger(fx.opsDir, 'checker-ledger.jsonl', times);
  const size = fs.statSync(path.join(fx.opsDir, 'checker-ledger.jsonl')).size;
  assert.ok(size > LEDGER_CAP_BYTES, 'fixture must exceed the cap');

  let bytesRead = 0;
  const opened = [];
  const counting = Object.assign({}, fs, {
    openSync(p, flags) {
      opened.push(p);
      return fs.openSync(p, flags);
    },
    readSync(fd, buf, off, len, pos) {
      const n = fs.readSync(fd, buf, off, len, pos);
      bytesRead += n;
      return n;
    },
  });

  const loops = readLoops({
    opsDir: fx.opsDir,
    pipelineDir: fx.pipelineDir,
    now: 6000 * 1000 + 1,
    fs: counting,
  });
  const m = byNameOf(loops, 'merge checker');
  assert.ok(bytesRead > 0);
  assert.ok(bytesRead <= LEDGER_CAP_BYTES, `bytes read ${bytesRead} exceeded cap`);
  assert.equal(m.lastResultAt, 5999 * 1000);
  assert.equal(m.unknown, false);
  // Only the ledger file is opened; no queue record is opened.
  for (const p of opened) {
    assert.ok(p.endsWith('checker-ledger.jsonl'), `unexpected open: ${p}`);
  }
});

test('a non-ENOENT fs error is rethrown to the caller', () => {
  const fx = makeFixture();
  const failing = Object.assign({}, fs, {
    statSync(p, opts) {
      if (String(p).endsWith('checker-ledger.jsonl')) {
        const err = new Error('permission denied');
        err.code = 'EACCES';
        throw err;
      }
      return fs.statSync(p, opts);
    },
  });
  assert.throws(
    () => readLoops({ opsDir: fx.opsDir, pipelineDir: fx.pipelineDir, now: 1000, fs: failing }),
    (err) => err.code === 'EACCES'
  );
});
