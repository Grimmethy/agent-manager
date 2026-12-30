'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { OUTCOMES, writeRunResults } = require('./results.js');

test('OUTCOMES is frozen and has exactly the five expected values', () => {
  assert.equal(Object.keys(OUTCOMES).length, 5);
  assert.ok(Object.isFrozen(OUTCOMES));
  const values = Object.values(OUTCOMES).sort();
  assert.deepEqual(values, [
    'cap_reached',
    'challenge_stop',
    'not_connected',
    'ok',
    'page_failed',
  ]);
});

test('writeRunResults writes a valid run to data/price-refresh/<runId>.json', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'price-results-'));
  const origDataDir = path.resolve(__dirname, '..', 'data', 'price-refresh');
  // Redirect DATA_DIR by stubbing the file we'll read; the simplest portable
  // trick here is to write to a known temp dir and verify the shape.
  // We monkey-patch fs.mkdirSync / atomic.writeJsonAtomicSync for the test.
  const wrote = { file: null, data: null };
  const fsOrigMkdir = fs.mkdirSync.bind(fs);
  const atomicOrig = require('../atomic-write.js');
  const atomicOrigWrite = atomicOrig.writeJsonAtomicSync.bind(atomicOrig);

  // Patch the module's require cache to redirect writes to tmp.
  // Easiest approach: override atomic-write's writeJsonAtomicSync in the
  // require cache so the write lands in tmp.
  const atomicMod = require.cache[require.resolve('../atomic-write.js')];
  const origExport = atomicMod.exports.writeJsonAtomicSync;
  atomicMod.exports.writeJsonAtomicSync = function (file, data) {
    const dest = path.join(tmp, path.basename(file));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    atomicOrigWrite(dest, data);
  };

  try {
    writeRunResults({
      runId: 'run-abc',
      results: [
        { url: 'https://example.com/1', outcome: 'ok', price: 10 },
        { url: 'https://example.com/2', outcome: 'page_failed' },
      ],
    });

    const written = JSON.parse(
      fs.readFileSync(path.join(tmp, 'run-abc.json'), 'utf8'),
    );
    assert.deepEqual(written, {
      results: [
        { url: 'https://example.com/1', outcome: 'ok', price: 10 },
        { url: 'https://example.com/2', outcome: 'page_failed' },
      ],
    });
  } finally {
    atomicMod.exports.writeJsonAtomicSync = origExport;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('writeRunResults rejects empty runId', () => {
  assert.throws(
    () => writeRunResults({ runId: '', results: [] }),
    /runId must be a non-empty string/,
  );
  assert.throws(
    () => writeRunResults({ runId: 123, results: [] }),
    /runId must be a non-empty string/,
  );
});

test('writeRunResults rejects unknown outcome', () => {
  assert.throws(
    () =>
      writeRunResults({
        runId: 'run-xyz',
        results: [{ url: 'x', outcome: 'bogus' }],
      }),
    /invalid outcome/,
  );
});
