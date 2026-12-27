'use strict';

// Page generation, the codebase map and the publish step read the remote's base head, never a lagging working tree.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { generateRepoIndex } = require('./generate.js');
const { writeMapIfMissing } = require('./codebase-map.js');
const { publishPages } = require('./publish.js');
const { inScope } = require('./on-merge.js');
const { tempDir, git, put, fakeWikilink, fakeChecker } = require('./fixture.js');

const ORIGIN_FILES = { 'a.js': 'a\n', 'src/one.js': '// one\n', 'src/two.js': '// two\n', 'lib/three.js': '// three\n', 'lib/four.js': '// four\n', 'docs/note.md': '# n\nSome words about the notes of this thing here.\nMore words here.\n', 'x.txt': 'x text\n' };

// The local checkout sits on an old side branch with 2 files, one unpushed commit and a dirty file; origin holds 7 files.
function lagging(t) {
  const dir = tempDir(t, 'genremote');
  const origin = path.join(dir, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const work = path.join(dir, 'work');
  execFileSync('git', ['clone', '-q', origin, work]);
  git(work, 'checkout', '-q', '-b', 'main');
  put(work, { 'a.js': 'a\n' });
  git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', 'start'); git(work, 'push', '-q', 'origin', 'main');
  const local = path.join(dir, 'lag');
  execFileSync('git', ['clone', '-q', origin, local]);
  git(local, 'checkout', '-q', '-b', 'agent/old');
  put(local, { 'local-only.js': 'x\n' });
  git(local, 'add', '-A'); git(local, 'commit', '-q', '-m', 'unpushed');
  put(local, { 'a.js': 'dirty\n' });
  put(work, ORIGIN_FILES);
  git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', 'more'); git(work, 'push', '-q', 'origin', 'main');
  const env = { WIKI_INDEX_STATE_DIR: path.join(dir, 'state'), AGENT_MANAGER_PIPELINE_DIR: '/unused', WIKILINK_BIN: fakeWikilink(dir), ...fakeChecker(dir) };
  return { dir, local, origin, env };
}
const snapshot = (dir) => `${git(dir, 'rev-parse', 'HEAD', '--abbrev-ref', 'HEAD')}|${git(dir, 'status', '--porcelain=v1')}|${fs.readFileSync(path.join(dir, 'a.js'), 'utf8')}|${git(dir, 'stash', 'list')}|${git(dir, 'worktree', 'list')}`;
const asked = [];
const call = async (opts) => { const f = /File: (.*)/.exec(opts.prompt)[1]; asked.push(f); return { response: `About ${f}.` }; };

test('pages, the map and the published branch come from origin\'s head; the lagging dirty checkout is unchanged', async (t) => {
  const w = lagging(t);
  const before = snapshot(w.local);
  asked.length = 0;
  const out = await generateRepoIndex(w.local, { env: w.env, call });
  assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
  assert.strictEqual(out.head.kind, 'ref');
  const text = out.changed.map((c) => c.text).join('\n');
  for (const f of Object.keys(ORIGIN_FILES)) assert.ok(text.includes(`\`${f}\``), `${f} is on a page`);
  assert.ok(!text.includes('local-only.js'), 'a file only the local checkout has is not listed');
  assert.ok(!asked.includes('local-only.js'));
  assert.ok(asked.includes('src/one.js'), 'text is read from origin');

  // Descriptions are cached by file sha: a second run asks nothing.
  asked.length = 0;
  const again = await generateRepoIndex(w.local, { env: w.env, call });
  assert.deepStrictEqual(asked, []);
  assert.strictEqual(again.changed.length, out.changed.length, 'no page of origin yet, so all are still new');

  // The map: origin has none, so one is made from origin's files.
  const map = await writeMapIfMissing(w.local, { env: { ...w.env, WIKI_INDEX: 'dry-run' }, built: out });
  assert.deepStrictEqual([map.ok, map.written], [true, true]);
  assert.ok(map.page.text.includes('`lib/three.js`') && !map.page.text.includes('local-only.js'));

  // The publish step builds on origin's head: its tree holds origin's files plus the pages.
  const pub = publishPages(w.local, [...out.changed, map.page], { env: w.env, pipelineDir: path.join(w.dir, 'pipe') });
  assert.strictEqual(pub.ok, true, pub.reason);
  assert.strictEqual(pub.action, 'published');
  const tree = git(w.origin, 'ls-tree', '-r', '--name-only', pub.branch).split('\n').filter(Boolean);
  for (const f of Object.keys(ORIGIN_FILES)) assert.ok(tree.includes(f), `${f} is kept on the index branch`);
  assert.ok(tree.includes('docs/agents/codebase-map.md') && tree.some((f) => f.startsWith('docs/index/')));
  assert.ok(!tree.includes('local-only.js'));

  assert.strictEqual(snapshot(w.local), before, 'checkout, branch, dirty file, stash and worktrees are as they were');
});

test('an origin that cannot be read is named and nothing is built; a repo with no origin is read in place', async (t) => {
  const w = lagging(t);
  git(w.local, 'remote', 'set-url', 'origin', path.join(w.dir, 'gone.git'));
  git(w.local, 'update-ref', '-d', 'refs/remotes/origin/main');
  git(w.local, 'update-ref', '-d', 'refs/remotes/origin/HEAD');
  const out = await generateRepoIndex(w.local, { env: w.env, call });
  assert.strictEqual(out.ok, false);
  assert.match(out.failed[0].reason, /^remote unreadable/);
  assert.deepStrictEqual(out.changed, []);
  const map = await writeMapIfMissing(w.local, { env: w.env });
  assert.match(map.reason, /^remote unreadable/);

  const solo = path.join(w.dir, 'solo');
  fs.mkdirSync(solo);
  execFileSync('git', ['init', '-q', '-b', 'main', solo]);
  put(solo, { 'p.js': '// p\n' });
  git(solo, 'add', '-A'); git(solo, 'commit', '-q', '-m', 's');
  const local = await generateRepoIndex(solo, { env: w.env, call });
  assert.deepStrictEqual([local.ok, local.head.kind], [true, 'local']);
  assert.ok(local.changed.some((c) => c.text.includes('`p.js`')));
});

test('a repo is in scope for merge indexing when origin\'s head has its map page, though the checkout lags', async (t) => {
  assert.strictEqual(inScope(lagging(t).local), false);
  const w = lagging(t);
  const work = path.join(w.dir, 'work');
  put(work, { 'docs/index/lag.md': '# lag\n' });
  git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', 'page'); git(work, 'push', '-q', 'origin', 'main');
  assert.strictEqual(inScope(w.local), true);
  assert.ok(!fs.existsSync(path.join(w.local, 'docs/index/lag.md')));
});

test('a map is judged by origin\'s head: a map only in the lagging checkout does not count, one only on origin does', async (t) => {
  const w = lagging(t);
  put(w.local, { 'docs/agents/codebase-map.md': 'local only\n' });
  const env = { ...w.env, WIKI_INDEX: 'dry-run' };
  const made = await writeMapIfMissing(w.local, { env, call });
  assert.deepStrictEqual([made.ok, made.written], [true, true]);
  const w2 = lagging(t);
  const work = path.join(w2.dir, 'work');
  put(work, { 'docs/agents/codebase-map.md': 'on origin\n' });
  git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', 'map'); git(work, 'push', '-q', 'origin', 'main');
  const kept = await writeMapIfMissing(w2.local, { env: { ...w2.env, WIKI_INDEX: 'dry-run' }, call });
  assert.deepStrictEqual([kept.ok, kept.written, kept.reason], [true, false, 'a map already exists']);
});
