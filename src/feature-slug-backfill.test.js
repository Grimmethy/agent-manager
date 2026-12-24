require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { runBackfill } = require('./feature-slug-backfill.js');

const SCRIPT = path.join(__dirname, 'feature-slug-backfill.js');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slug-backfill-'));
  const put = (state, name, obj) => {
    const d = path.join(dir, 'queue', state);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, name), JSON.stringify(obj, null, 2));
  };
  put('adhoc', 'own.json', { id: 'own', promptContext: { rawText: "Build the thing of feature 'alpha-one': do it" } });
  put('coordinating', 'hub-1.json', { id: 'hub-1', featureSlug: 'beta', promptContext: { rawText: 'hub text' } });
  put('pending', 'piece.json', { id: 'piece', parentHub: 'hub-1', promptContext: { rawText: 'a plain piece with no feature' } });
  put('pending', 'has.json', { id: 'has', featureSlug: 'keep', promptContext: { rawText: "of feature 'other': x" } });
  put('needs-clarification', 'none.json', { id: 'none', promptContext: { rawText: 'nothing named here' } });
  return dir;
}

function snapshot(dir) {
  const out = {};
  const root = path.join(dir, 'queue');
  for (const state of fs.readdirSync(root)) {
    for (const name of fs.readdirSync(path.join(root, state))) {
      const f = path.join(root, state, name);
      out[f] = fs.readFileSync(f, 'utf8');
    }
  }
  return out;
}

const read = (dir, state, name) => JSON.parse(fs.readFileSync(path.join(dir, 'queue', state, name), 'utf8'));

test('own text stamps the named slug', () => {
  const dir = fixture();
  runBackfill(dir, { write: true });
  assert.equal(read(dir, 'adhoc', 'own.json').featureSlug, 'alpha-one');
});

test('a hub piece inherits its parent hub slug', () => {
  const dir = fixture();
  const r = runBackfill(dir, { write: true });
  assert.equal(read(dir, 'pending', 'piece.json').featureSlug, 'beta');
  assert.ok(r.lines.some((l) => l.includes('piece.json') && l.includes('(from hub parent)')));
});

test('a record that already has a featureSlug is left alone', () => {
  const dir = fixture();
  const before = snapshot(dir)[path.join(dir, 'queue', 'pending', 'has.json')];
  runBackfill(dir, { write: true });
  assert.equal(snapshot(dir)[path.join(dir, 'queue', 'pending', 'has.json')], before);
  assert.equal(read(dir, 'pending', 'has.json').featureSlug, 'keep');
});

test('a record with no feature is left alone', () => {
  const dir = fixture();
  const before = snapshot(dir)[path.join(dir, 'queue', 'needs-clarification', 'none.json')];
  runBackfill(dir, { write: true });
  assert.equal(snapshot(dir)[path.join(dir, 'queue', 'needs-clarification', 'none.json')], before);
});

test('a dry run writes nothing, byte for byte', () => {
  const dir = fixture();
  const before = snapshot(dir);
  const r = runBackfill(dir, { write: false });
  assert.deepEqual(snapshot(dir), before);
  assert.equal(r.totals.stamp, 2);
  // the CLI dry run too
  execFileSync(process.execPath, [SCRIPT, '--pipeline-dir', dir], { encoding: 'utf8' });
  assert.deepEqual(snapshot(dir), before);
});

test('--write changes only featureSlug', () => {
  const dir = fixture();
  const before = snapshot(dir);
  execFileSync(process.execPath, [SCRIPT, '--write', '--pipeline-dir', dir], { encoding: 'utf8' });
  for (const file of Object.keys(before)) {
    const a = JSON.parse(before[file]);
    const b = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete a.featureSlug;
    delete b.featureSlug;
    assert.deepEqual(b, a, `changed beyond featureSlug: ${file}`);
  }
});
