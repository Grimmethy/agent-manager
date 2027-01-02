'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeFeatureStatus } = require('../../wiki-index/feature-status.js');
const { subscribeFeatureCompleted } = require('../completion-events.js');
const { STATE_FILE } = require('../../wiki-index/feature-status-state.js');
const { put, fakeWikilink } = require('../../wiki-index/fixture.js');

// A temp feature folder and temp state folder only; the real index state is never touched.
function world(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'postop-featstatus-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const features = path.join(root, 'features');
  put(features, { 'feat-001/request.md': '# Feature 1\n\nRepo: sample-repo-1\n', 'feat-001/checklist.md': '- [ ] one\n' });
  const env = { HOME: root, WIKI_INDEX_STATE_DIR: path.join(root, 'state'), FEATURE_FORGE_FEATURES_DIR: features, WIKILINK_BIN: fakeWikilink(root) };
  return { features, env, stateFile: path.join(env.WIKI_INDEX_STATE_DIR, STATE_FILE) };
}
const tick = (w, text) => put(w.features, { 'feat-001/checklist.md': text });
const stored = (w) => JSON.parse(fs.readFileSync(w.stateFile, 'utf8'));
const run = (w) => writeFeatureStatus({ env: w.env, repos: [] });
// Subscribes a listener for the rest of the test and returns the list it fills.
function listen(t) {
  const seen = [];
  t.after(subscribeFeatureCompleted((payload) => seen.push(payload.featureId)));
  return seen;
}

test('a run with no listener leaves the slug open on disk; a later run with a listener announces it', (t) => {
  const w = world(t);
  run(w); // first run: open
  tick(w, '- [x] one\n');
  const quiet = run(w); // complete, but no listener is subscribed
  assert.strictEqual(quiet.ok, true);
  assert.deepStrictEqual(stored(w), { 'feat-001': 'open' });
  const seen = listen(t);
  run(w);
  assert.deepStrictEqual(seen, ['feat-001']);
  assert.deepStrictEqual(stored(w), { 'feat-001': 'complete' });
});

test('complete, then open, then complete again: the second completion is announced again', (t) => {
  const w = world(t);
  const seen = listen(t);
  tick(w, '- [x] one\n');
  run(w); // first run, already complete: not announced
  assert.deepStrictEqual(seen, []);
  tick(w, '- [ ] one\n');
  run(w); // open again
  assert.deepStrictEqual(seen, []);
  assert.deepStrictEqual(stored(w), { 'feat-001': 'open' });
  tick(w, '- [x] one\n');
  run(w); // complete again: announced
  assert.deepStrictEqual(seen, ['feat-001']);
});
