'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { generateRepoIndex, baseRef } = require('./generate.js');
const { writeSystemIndex, systemIndexPath } = require('./system.js');
const { measureReach, reachFile, docLinks } = require('./reach.js');
const { indexMode, registeredRepos, repoNameFor } = require('./state.js');
const { tempDir, git, put, makeRepo, fakeWikilink, fakeChecker } = require('./fixture.js');

function world(t, files = { 'readme.md': '# s\n', 'src/a.js': 'a\n', 'src/b.js': 'b\n', 'img/x.bin': Buffer.from([0, 1]) }) {
  const dir = tempDir(t, 'gen');
  const repo = makeRepo(path.join(dir, 'sample'), files);
  const env = { WIKI_INDEX_STATE_DIR: path.join(dir, 'state'), AGENT_MANAGER_PIPELINE_DIR: '/unused', WIKILINK_BIN: fakeWikilink(dir), ...fakeChecker(dir) };
  const call = async (opts) => ({ response: `About ${/File: (.*)/.exec(opts.prompt)[1]}.` });
  return { dir, repo, env, call };
}
// What publishing does: the changed pages become tracked files of the repo.
function publish(w, out) {
  put(w.repo, Object.fromEntries(out.changed.map((c) => [c.path, c.text])));
  git(w.repo, 'add', '-A');
  git(w.repo, 'commit', '-q', '--allow-empty', '-m', 'pages');
}
const one = (repo) => [{ name: 'sample', label: 'Sample', repoRoot: repo }];

test('the switch is dry-run unless it is off or on', () => {
  assert.deepStrictEqual(['', 'off', 'ON', 'yes'].map((v) => indexMode({ WIKI_INDEX: v })), ['dry-run', 'off', 'on', 'dry-run']);
});

test('the pages of a repo are built in the state folder and the repo is not written', async (t) => {
  const w = world(t);
  const out = await generateRepoIndex(w.repo, { env: w.env, call: w.call });
  assert.deepStrictEqual([out.ok, out.mode, out.repoName], [true, 'dry-run', 'sample']);
  assert.deepStrictEqual(out.changed.map((c) => c.path), ['docs/index/sample.md', 'docs/index/sample-root.md', 'docs/index/sample-src.md']);
  assert.ok(!fs.existsSync(path.join(w.repo, 'docs')), 'nothing written into the repo');
  const src = fs.readFileSync(path.join(w.env.WIKI_INDEX_STATE_DIR, 'sample', 'pages', 'docs/index/sample-src.md'), 'utf8');
  assert.ok(src.includes('- `src/a.js` -- About src/a.js.'), src);
  publish(w, out);
  const again = await generateRepoIndex(w.repo, { env: w.env, call: async () => { throw new Error('nothing changed, so nothing is asked'); } });
  assert.deepStrictEqual([again.changed, again.missing], [[], []]);
});

test('off builds nothing', async (t) => {
  const w = world(t);
  const out = await generateRepoIndex(w.repo, { env: { ...w.env, WIKI_INDEX: 'off' }, call: w.call });
  assert.deepStrictEqual([out.ok, out.mode, out.changed], [true, 'off', []]);
  assert.ok(!fs.existsSync(w.env.WIKI_INDEX_STATE_DIR));
});

test('a damaged page is named and the other pages are still built; hand text is read from the remote branch', async (t) => {
  const w = world(t);
  put(w.repo, { 'docs/index/sample-src.md': '<!-- wiki-index:start -->\n', 'docs/index/sample.md': 'Hand words.\n' });
  git(w.repo, 'add', '-A');
  git(w.repo, 'commit', '-q', '-m', 'hand');
  git(w.repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(w.repo, 'reset', '-q', '--hard', 'HEAD~1');
  put(w.repo, { 'docs/index/keep': 'x' });
  assert.strictEqual(baseRef(w.repo), 'refs/remotes/origin/main');
  const out = await generateRepoIndex(w.repo, { env: w.env, call: w.call });
  assert.strictEqual(out.ok, false);
  assert.deepStrictEqual(out.failed.map((f) => f.path), ['docs/index/sample-src.md']);
  assert.ok(out.changed.find((c) => c.path === 'docs/index/sample.md').text.startsWith('Hand words.\n'));
});

test('a repo git cannot list is answered with the reason', async (t) => {
  const w = world(t);
  const out = await generateRepoIndex(path.join(w.dir, 'none'), { env: w.env, call: w.call });
  assert.strictEqual(out.ok, false);
  assert.match(out.failed[0].reason, /git cannot list/);
});

test('the system index links repos that have a map page and names the others with since when', async (t) => {
  const w = world(t);
  const other = makeRepo(path.join(w.dir, 'other'), { 'a.txt': 'a' });
  put(w.repo, { 'docs/index/sample.md': '# m\n' });
  const repos = [...one(w.repo), { name: 'other', repoRoot: other }];
  const first = writeSystemIndex(repos, { env: w.env, now: () => 'T1' });
  assert.deepStrictEqual([first.indexed, first.notIndexed.map((r) => [r.name, r.since])], [['sample'], [['other', 'T1']]]);
  const second = writeSystemIndex(repos, { env: w.env, now: () => 'T2' });
  assert.strictEqual(second.notIndexed[0].since, 'T1');
  const page = fs.readFileSync(systemIndexPath(w.env), 'utf8');
  assert.deepStrictEqual(docLinks(page), ['doc/index/sample']);
  assert.match(page, /other -- not indexed since T1/);
  assert.strictEqual(path.dirname(second.path), w.env.WIKI_INDEX_STATE_DIR);
});

test('the projects list gives each real folder once, named after its folder; an unreadable list is said', (t) => {
  const w = world(t);
  fs.symlinkSync(w.repo, path.join(w.dir, 'alias'));
  const list = path.join(w.dir, 'projects.json');
  fs.writeFileSync(list, JSON.stringify([{ label: 'A label', repoRoot: path.join(w.dir, 'alias') }, { repoRoot: w.repo }]));
  assert.deepStrictEqual(registeredRepos({ AGENT_MANAGER_PROJECTS_PATH: list }), [{ name: 'sample', label: 'A label', repoRoot: fs.realpathSync(w.repo) }]);
  assert.strictEqual(repoNameFor(path.join(w.dir, 'alias')), 'sample');
  const out = writeSystemIndex(undefined, { env: { ...w.env, AGENT_MANAGER_PROJECTS_PATH: path.join(w.dir, 'none.json') } });
  assert.deepStrictEqual([out.ok, /was not written/.test(out.reason)], [false, true]);
});

const reach = (w, extra = {}) => measureReach(w.repo, { env: { ...w.env, ...extra.env }, now: extra.now });

async function indexed(w) {
  publish(w, await generateRepoIndex(w.repo, { env: w.env, call: w.call }));
  writeSystemIndex(one(w.repo), { env: w.env });
}

test('every file of an indexed repo is within three steps', async (t) => {
  const w = world(t);
  await indexed(w);
  const out = reach(w);
  assert.deepStrictEqual([out.state, out.files, out.reachable, out.islands, out.brokenLinks, out.missingDescriptions], ['checked', 7, 7, 0, [], 0]);
  assert.deepStrictEqual(fs.readdirSync(w.env.WIKI_INDEX_STATE_DIR).filter((n) => n.startsWith('walk-')), [], 'the walk folder is removed');
});

test('a planted island and a broken link are found, and since when holds while the condition does', async (t) => {
  const w = world(t);
  await indexed(w);
  assert.strictEqual(reach(w, { now: () => 'T0' }).since, 'T0');
  put(w.repo, { 'src/new.js': 'n\n' });
  fs.appendFileSync(path.join(w.repo, 'docs/index/sample.md'), '\nSee [[doc/nowhere]] and `[[doc/in-code]]`.\n');
  git(w.repo, 'add', '-A');
  const out = reach(w, { now: () => 'T1' });
  assert.deepStrictEqual([out.islands, out.islandPaths, out.brokenLinks, out.since], [1, ['src/new.js'], ['doc/nowhere'], 'T1']);
  assert.strictEqual(reach(w, { now: () => 'T2' }).since, 'T1');
});

test('a file four steps away is an island', async (t) => {
  const w = world(t);
  await indexed(w);
  put(w.repo, {
    'docs/deep.md': '# d\n',
    'docs/index/sample-src.md': '<!-- wiki-index:start -->\n[[doc/index/further]]\n<!-- wiki-index:end -->\n',
    'docs/index/further.md': '<!-- wiki-index:start -->\n- `src/a.js`\n- `docs/deep.md`\n<!-- wiki-index:end -->\n',
  });
  git(w.repo, 'add', '-A');
  const out = reach(w);
  assert.deepStrictEqual(out.islandPaths, ['docs/deep.md', 'src/a.js', 'src/b.js']);
});

test('a repo that cannot be checked is stored as unchecked, never as 0 islands', async (t) => {
  const w = world(t);
  await indexed(w);
  for (const [env, why] of [[{ WIKILINK_BIN: '' }, /not set/], [{ WIKILINK_BIN: '/no/such' }, /cannot run/]]) {
    const out = reach(w, { env });
    assert.strictEqual(out.state, 'unchecked');
    assert.match(out.reason, why);
    assert.ok(!('islands' in out));
  }
  assert.strictEqual(JSON.parse(fs.readFileSync(reachFile(w.env), 'utf8')).repos.sample.state, 'unchecked');
});

test('the real wikilink command walks the same pages', { skip: fs.existsSync(process.env.WIKILINK_BIN || '') ? false : 'WIKILINK_BIN names no built command' }, async (t) => {
  const w = world(t);
  await indexed(w);
  const out = reach(w, { env: { WIKILINK_BIN: process.env.WIKILINK_BIN } });
  assert.deepStrictEqual([out.state, out.islands, out.brokenLinks], ['checked', 0, []]);
});
