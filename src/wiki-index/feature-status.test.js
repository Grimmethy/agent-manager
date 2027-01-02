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
const os = require('os');
const { spawnSync } = require('child_process');
const { subscribeFeatureCompleted } = require('../post-op/completion-events.js');
const { STATE_FILE } = require('./feature-status-state.js');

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

test('the announcement survives between processes: run 1 is silent, run 2 announces once, run 3 is silent', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'featstatus-procs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const features = path.join(root, 'features');
  put(features, { 'feat-001/request.md': '# Feature 1\n\nRepo: sample-repo-1\n', 'feat-001/checklist.md': '- [x] one\n- [ ] two\n' });
  const env = { PATH: process.env.PATH, HOME: root, WIKI_INDEX_STATE_DIR: path.join(root, 'state'), FEATURE_FORGE_FEATURES_DIR: features, WIKILINK_BIN: fakeWikilink(root) };
  const runChild = () => {
    const script = [
      `const { subscribeFeatureCompleted } = require(${JSON.stringify(path.join(__dirname, '..', 'post-op', 'completion-events.js'))});`,
      `const { writeFeatureStatus } = require(${JSON.stringify(path.join(__dirname, 'feature-status.js'))});`,
      'const announced = [];',
      'subscribeFeatureCompleted((slug) => announced.push(slug));',
      'const out = writeFeatureStatus({ repos: [] });',
      'process.stdout.write(JSON.stringify({ out, announced }));',
    ].join('\n');
    const r = spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const run1 = runChild();
  assert.deepStrictEqual(run1.announced, []);
  assert.strictEqual(run1.out.noPreviousStatus, true);
  put(features, { 'feat-001/checklist.md': '- [x] one\n- [x] two\n' });
  const run2 = runChild();
  assert.deepStrictEqual(run2.announced, ['feat-001']);
  const run3 = runChild();
  assert.deepStrictEqual(run3.announced, []);
});

test('only the move from open to complete emits the completion event, and it emits once', (t) => {
  const w = world(t);
  const seen = [];
  t.after(subscribeFeatureCompleted((slug) => seen.push(slug)));
  // first run: no previous status, so nothing is announced
  writeFeatureStatus({ env: w.env, repos: [] });
  assert.deepStrictEqual(seen, []);
  // open -> complete: announced once
  put(w.features, { 'feat-001/checklist.md': '- [x] one\n- [x] two\n- [x] three\n' });
  writeFeatureStatus({ env: w.env, repos: [] });
  assert.deepStrictEqual(seen, ['feat-001']);
  // complete -> complete: no new announcement
  writeFeatureStatus({ env: w.env, repos: [] });
  assert.deepStrictEqual(seen, ['feat-001']);
  // complete -> open: no announcement
  put(w.features, { 'feat-001/checklist.md': '- [x] one\n- [ ] two\n- [x] three\n' });
  writeFeatureStatus({ env: w.env, repos: [] });
  assert.deepStrictEqual(seen, ['feat-001']);
  // open -> open: no announcement
  writeFeatureStatus({ env: w.env, repos: [] });
  assert.deepStrictEqual(seen, ['feat-001']);
});

test('a state file that is not JSON announces nothing', (t) => {
  const w = world(t);
  put(w.features, { 'feat-002/checklist.md': '- [x] a\n' });
  fs.mkdirSync(w.env.WIKI_INDEX_STATE_DIR, { recursive: true });
  fs.writeFileSync(path.join(w.env.WIKI_INDEX_STATE_DIR, STATE_FILE), '{not json');
  const seen = [];
  t.after(subscribeFeatureCompleted((slug) => seen.push(slug)));
  const out = writeFeatureStatus({ env: w.env, repos: [] });
  assert.strictEqual(out.noPreviousStatus, true);
  assert.deepStrictEqual(seen, []);
});

test('a state file that cannot be written: ok false, and nothing announced', (t) => {
  const w = world(t);
  put(w.features, { 'feat-002/checklist.md': '- [x] a\n' });
  fs.mkdirSync(path.join(w.env.WIKI_INDEX_STATE_DIR, STATE_FILE), { recursive: true });
  const seen = [];
  t.after(subscribeFeatureCompleted((slug) => seen.push(slug)));
  const out = writeFeatureStatus({ env: w.env, repos: [] });
  assert.strictEqual(out.ok, false);
  assert.match(out.reason, /previous feature statuses were not written/);
  assert.deepStrictEqual(seen, []);
});

test('the page splits at 50 rows: 51 features make two section pages', (t) => {
  const w = world(t, 51);
  const out = writeFeatureStatus({ env: w.env, repos: [] });
  assert.deepStrictEqual([out.features, out.pages], [51, 3]);
  assert.ok(page(w, 'feature-status-1').includes('feat-050/request.md'));
  assert.ok(page(w, 'feature-status-2').includes('feat-051/request.md'));
});

test('a section title is cut to the first 24 characters of its first and last feature slug', (t) => {
  const dir = tempDir(t, 'featstatus-long');
  const features = path.join(dir, 'features');
  const slug = 'y'.repeat(30);
  put(features, { [`${slug}/request.md`]: '# Long\n' });
  const env = { WIKI_INDEX_STATE_DIR: path.join(dir, 'state'), FEATURE_FORGE_FEATURES_DIR: features, WIKILINK_BIN: fakeWikilink(dir) };
  writeFeatureStatus({ env, repos: [] });
  const text = fs.readFileSync(path.join(statusDir(env), 'feature-status-1.md'), 'utf8');
  assert.ok(text.startsWith(`# Feature status: ${'y'.repeat(24)} to ${'y'.repeat(24)}\n`), text);
});
