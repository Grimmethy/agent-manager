'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { forkPage } = require('./fork-page.js');
const { writeSystemIndex } = require('./system.js');
const { rolloutMode, registeredRepos, pinArbiter } = require('./state.js');
const { tempDir, git, makeRepo } = require('./fixture.js');

test('a fork gets one page naming its origin and top folders, linked from the system index', (t) => {
  const dir = tempDir(t, 'fork');
  const repo = makeRepo(path.join(dir, 'copied'), { 'lib/x.js': 'x', 'docs/y.md': 'y', 'readme.md': 'r' });
  git(repo, 'remote', 'add', 'origin', 'https://someone:secret@example.invalid/up/copied.git');
  const env = { WIKI_INDEX_STATE_DIR: path.join(dir, 'state') };
  const repos = [{ name: 'copied', repoRoot: repo, copy: true }];
  assert.deepStrictEqual(writeSystemIndex(repos, { env }).notIndexed.map((r) => r.reason), ['it has no fork page']);
  const out = forkPage(repo, { env });
  assert.deepStrictEqual([out.ok, out.origin, out.folders], [true, 'https://example.invalid/up/copied.git', ['docs', 'lib']]);
  const page = fs.readFileSync(out.path, 'utf8');
  assert.ok(page.includes('- Origin: https://example.invalid/up/copied.git') && page.includes('- lib/') && !page.includes('x.js'), page);
  const index = writeSystemIndex(repos, { env });
  assert.deepStrictEqual(index.indexed, ['copied']);
  assert.ok(fs.readFileSync(index.path, 'utf8').includes('[[doc/forks/copied|copied]]'));
});

test('an origin that cannot be read is said as unknown; a missing folder is answered with the reason', (t) => {
  const dir = tempDir(t, 'fork2');
  const env = { WIKI_INDEX_STATE_DIR: path.join(dir, 'state') };
  assert.strictEqual(forkPage(makeRepo(path.join(dir, 'alone'), { a: 'a' }), { env }).origin, 'unknown');
  assert.match(forkPage(path.join(dir, 'none'), { env }).reason, /was not written/);
});

test('the projects list marks a fork or copy; the roll-out publishes only with both switches on', (t) => {
  const dir = tempDir(t, 'fork3');
  const list = path.join(dir, 'projects.json');
  fs.writeFileSync(list, JSON.stringify([{ repoRoot: '/a', fork: true }, { repoRoot: '/b', copy: true }, { repoRoot: '/c' }]));
  assert.deepStrictEqual(registeredRepos({ AGENT_MANAGER_PROJECTS_PATH: list }).map((r) => !!r.copy), [true, true, false]);
  const modes = [['', ''], ['on', ''], ['on', 'on'], ['off', 'on'], ['dry-run', 'on']]
    .map(([a, b]) => rolloutMode({ WIKI_INDEX: a, WIKI_INDEX_ROLLOUT: b }));
  assert.deepStrictEqual(modes, ['dry-run', 'dry-run', 'on', 'off', 'dry-run']);
  assert.match(pinArbiter({}).AGENT_MANAGER_INSTANCES_DIR, /instances$/);
  assert.strictEqual(pinArbiter({ AGENT_MANAGER_INSTANCES_DIR: '/x' }).AGENT_MANAGER_INSTANCES_DIR, '/x');
});

test('the walk does not count the system index links of other repos as broken', (t) => {
  const { measureReach } = require('./reach.js');
  const { fakeWikilink, put } = require('./fixture.js');
  const dir = tempDir(t, 'fork4');
  const repo = makeRepo(path.join(dir, 'sample'), { 'a.txt': 'a' });
  const other = makeRepo(path.join(dir, 'other'), { 'b.txt': 'b' });
  for (const r of [repo, other]) {
    put(r, { [`docs/index/${path.basename(r)}.md`]: '# m\n' });
    git(r, 'add', '-A');
    git(r, 'commit', '-q', '-m', 'map');
  }
  const env = { WIKI_INDEX_STATE_DIR: path.join(dir, 'state'), WIKILINK_BIN: fakeWikilink(dir) };
  writeSystemIndex([{ name: 'sample', repoRoot: repo }, { name: 'other', repoRoot: other }], { env });
  assert.deepStrictEqual(measureReach(repo, { env }).brokenLinks, []);
});
