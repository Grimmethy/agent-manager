'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { writeMapIfMissing } = require('./codebase-map.js');
const { checkCodebaseMap } = require('../codebase-map-check.js');
const { publishPages } = require('./publish.js');
const { tempDir, git, put, makeRepo, fakeWikilink, fakeChecker } = require('./fixture.js');

const MAP = 'docs/agents/codebase-map.md';

function world(t, files = { 'src/a.js': 'a\n', 'src/b|c.js': 'b\n', 'img/x.bin': Buffer.from([0, 1]) }) {
  const dir = tempDir(t, 'cmap');
  const repo = makeRepo(path.join(dir, 'sample'), files);
  const env = { WIKI_INDEX_STATE_DIR: path.join(dir, 'state'), AGENT_MANAGER_PIPELINE_DIR: '/unused', WIKILINK_BIN: fakeWikilink(dir), ...fakeChecker(dir) };
  const call = async (opts) => {
    const file = /File: (.*)/.exec(opts.prompt)[1];
    if (file === 'src/b|c.js') return { response: '' };
    return { response: `About ${file} | more.` };
  };
  return { dir, repo, env, call };
}

test('a repo without a map gets one whose links and files pass the shared check', async (t) => {
  const w = world(t);
  const out = await writeMapIfMissing(w.repo, { env: w.env, call: w.call });
  assert.deepStrictEqual([out.ok, out.written, out.rows, out.undescribed], [true, true, 2, 1]);
  assert.ok(out.page.text.includes('| `src/a.js` | About src/a.js / more. | [[doc/index/sample-src]] |'), out.page.text);
  assert.ok(out.page.text.includes('| `img/` | 1 binary or data file(s) | [[doc/index/sample]] |'), out.page.text);
  assert.ok(out.page.text.includes('| `src/b\\|c.js` | \u2014 |'), out.page.text);
  assert.ok(!fs.existsSync(path.join(w.repo, MAP)), 'dry run writes nothing into the repo');
  const kept = path.join(w.env.WIKI_INDEX_STATE_DIR, 'sample', 'pages');
  assert.strictEqual(fs.readFileSync(path.join(kept, MAP), 'utf8'), out.page.text);
  put(w.repo, { [MAP]: out.page.text, 'docs/index/sample.md': '# m\n', 'docs/index/sample-src.md': '# s\n' });
  const checked = checkCodebaseMap(w.repo, { env: w.env, wikilinkBin: w.env.WIKILINK_BIN, skillsDir: '' });
  assert.deepStrictEqual([checked.ok, checked.links.checked], [true, true]);
});

test('an existing map is never written over, in the checkout or on the remote branch; off writes nothing', async (t) => {
  const never = async () => { throw new Error('nothing is asked'); };
  const own = world(t, { [MAP]: 'by hand\n' });
  assert.deepStrictEqual(await writeMapIfMissing(own.repo, { env: own.env, call: never }), { ok: true, written: false, reason: 'a map already exists' });
  const remote = world(t, { [MAP]: 'by hand\n', 'a.js': 'a' });
  git(remote.repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(remote.repo, 'rm', '-q', MAP);
  assert.strictEqual((await writeMapIfMissing(remote.repo, { env: remote.env, call: never })).written, false);
  const off = world(t);
  const stopped = await writeMapIfMissing(off.repo, { env: { ...off.env, WIKI_INDEX: 'off' }, call: never });
  assert.deepStrictEqual(stopped, { ok: true, written: false, reason: 'WIKI_INDEX is off' });
});

test('switched on, the map and the index pages go out on one branch; a map on main is left out of a publish', async (t) => {
  const w = world(t);
  const origin = path.join(w.dir, 'origin.git');
  git(w.repo, 'init', '-q', '--bare', origin);
  git(w.repo, 'config', 'user.name', 't');
  git(w.repo, 'config', 'user.email', 't@example.invalid');
  git(w.repo, 'remote', 'add', 'origin', origin);
  git(w.repo, 'push', '-q', 'origin', 'main');
  const pipelineDir = path.join(w.dir, 'pipeline');
  const env = { ...w.env, WIKI_INDEX: 'on' };
  const out = await writeMapIfMissing(w.repo, { env, call: w.call, pipelineDir });
  assert.deepStrictEqual([out.ok, out.published.action], [true, 'published'], JSON.stringify(out));
  const files = git(w.repo, 'ls-remote', '--heads', 'origin').includes(out.published.branch);
  assert.ok(files);
  git(w.repo, 'fetch', '-q', 'origin');
  const names = git(w.repo, 'diff', '--name-only', 'origin/main', `origin/${out.published.branch}`).trim().split('\n');
  assert.ok(names.includes(MAP) && names.includes('docs/index/sample.md'), names.join());
  git(w.repo, 'push', '-q', 'origin', `origin/${out.published.branch}:main`);
  const again = publishPages(w.repo, [{ path: MAP, text: 'other\n' }], { env, pipelineDir });
  assert.deepStrictEqual(again, { ok: true, action: 'none' });
});
