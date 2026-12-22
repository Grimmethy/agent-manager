'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { writeFeatureStatus, countItems, repoLine, statusDir } = require('./feature-status.js');
const { measureReach } = require('./reach.js');
const { refreshFeatureStatus } = require('./on-merge.js');
const { systemIndexPath } = require('./system.js');
const { tempDir, git, put, makeRepo, fakeWikilink } = require('./fixture.js');

function world(t, count = 3) {
  const dir = tempDir(t, 'featstatus');
  const features = path.join(dir, 'features');
  const files = {};
  for (let i = 1; i <= count; i += 1) files[`feat-${String(i).padStart(3, '0')}/request.md`] = `# Feature ${i}\n\nRepo: sample-repo-${i}\nText.\n`;
  put(features, files);
  put(features, {
    'feat-001/checklist.md': '# Checklist\n\n- [x] one\n  - [ ] nested is not an item\n- [ ] two\n- [X] three\n  Repo: not-this\n',
    'feat-002/checklist.md': '# Checklist\n\nno items here\n',
    // feat-003 has no checklist at all
  });
  const env = { WIKI_INDEX_STATE_DIR: path.join(dir, 'state'), FEATURE_FORGE_FEATURES_DIR: features, WIKILINK_BIN: fakeWikilink(dir) };
  return { dir, features, env };
}
const page = (w, name) => fs.readFileSync(path.join(statusDir(w.env), `${name}.md`), 'utf8');

test('a row says N of M from the top-level checklist lines, the repo line, and status unknown when unreadable', (t) => {
  const w = world(t);
  const out = writeFeatureStatus({ env: w.env, repos: [] });
  assert.deepStrictEqual([out.ok, out.features, out.unknown, out.done], [true, 3, 1, 0]);
  const text = page(w, 'feature-status-1');
  assert.ok(text.includes('- `features/feat-001/request.md` -- 2 of 3 items done; repo: sample-repo-1'), text);
  assert.ok(text.includes('- `features/feat-002/request.md` -- 0 of 0 items done; repo: sample-repo-2'), text);
  assert.ok(text.includes('- `features/feat-003/request.md` -- status unknown; repo: sample-repo-3'), text);
  assert.deepStrictEqual(countItems(path.join(w.dir, 'missing.md')), null);
  assert.strictEqual(repoLine(path.join(w.dir, 'missing.md')), '');
});

test('a feature with every item ticked is counted, and a request page that is missing is said', (t) => {
  const w = world(t);
  put(w.features, { 'feat-002/checklist.md': '- [x] a\n- [x] b\n' });
  fs.rmSync(path.join(w.features, 'feat-003', 'request.md'));
  const out = writeFeatureStatus({ env: w.env, repos: [] });
  assert.strictEqual(out.done, 1);
  assert.ok(page(w, 'feature-status-1').includes('feat-003/request.md` -- status unknown; no request page'));
  assert.match(page(w, 'feature-status'), /3 features: 1 with every item done, 1 with status unknown/);
});

test('a long list is split in sections linked from the index page, and leftover sections go', (t) => {
  const w = world(t, 120);
  const out = writeFeatureStatus({ env: w.env, repos: [] });
  assert.deepStrictEqual([out.features, out.pages], [120, 4]);
  const index = page(w, 'feature-status');
  assert.deepStrictEqual([1, 2, 3].map((n) => index.includes(`[[doc/feature-status-${n}|`)), [true, true, true]);
  assert.ok(!index.includes('features/feat-'), 'the index page holds links only');
  assert.ok(page(w, 'feature-status-3').includes('feat-120/request.md'));
  fs.rmSync(path.join(w.features, 'feat-120'), { recursive: true });
  for (let i = 51; i <= 119; i += 1) fs.rmSync(path.join(w.features, `feat-${String(i).padStart(3, '0')}`), { recursive: true });
  writeFeatureStatus({ env: w.env, repos: [] });
  assert.deepStrictEqual(fs.readdirSync(statusDir(w.env)).sort(), ['feature-status-1.md', 'feature-status.md']);
});

test('the system index links it, the walk reaches its sections in two steps, and untracked feature files are no islands', (t) => {
  const w = world(t);
  const repo = makeRepo(path.join(w.dir, 'sample'), { 'a.txt': 'a', 'docs/index/sample.md': '# m\n' });
  const repos = [{ name: 'sample', repoRoot: repo }];
  const out = writeFeatureStatus({ env: w.env, repos });
  assert.ok(out.ok);
  assert.ok(fs.readFileSync(systemIndexPath(w.env), 'utf8').includes('[[doc/feature-status|Feature status]]'));
  const reach = measureReach(repo, { env: w.env });
  assert.deepStrictEqual([reach.state, reach.brokenLinks], ['checked', []]);
  assert.ok(!reach.islandPaths.some((p) => p.startsWith('features/')));
  // A section page that is gone is a broken link, so it shows.
  fs.rmSync(path.join(statusDir(w.env), 'feature-status-1.md'));
  assert.deepStrictEqual(measureReach(repo, { env: w.env }).brokenLinks, ['doc/feature-status-1']);
});

test('no feature folder: nothing is written; the merge refresh logs a failure and never throws', (t) => {
  const w = world(t);
  const none = { ...w.env, FEATURE_FORGE_FEATURES_DIR: path.join(w.dir, 'nowhere') };
  assert.ok(writeFeatureStatus({ env: none, repos: [] }).skipped);
  assert.ok(!fs.existsSync(statusDir(none)));
  const a = refreshFeatureStatus(w.env, { repos: [] });
  assert.strictEqual(a.features, 3);
  assert.ok(fs.readFileSync(path.join(w.env.WIKI_INDEX_STATE_DIR, 'on-merge.log'), 'utf8').includes('"featureStatus"'));
  const blocked = { ...w.env, WIKI_INDEX_STATE_DIR: path.join(w.dir, 'features', 'feat-001', 'request.md', 'x') };
  assert.strictEqual(refreshFeatureStatus(blocked, { repos: [] }).ok, false);
});
