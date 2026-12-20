'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { stage1Check } = require('./stage1-check.js');
const { generateRepoIndex } = require('./generate.js');
const { tempDir, git, put, makeRepo, fakeWikilink, fakeChecker } = require('./fixture.js');

test('passes only with no island, names the islands, and says when it cannot check', async (t) => {
  const dir = tempDir(t, 'stage1');
  const repo = makeRepo(path.join(dir, 'sample'), { 'src/a.js': 'a\n' });
  const env = { WIKI_INDEX_STATE_DIR: path.join(dir, 'state'), AGENT_MANAGER_PIPELINE_DIR: '/unused', WIKILINK_BIN: fakeWikilink(dir), ...fakeChecker(dir) };
  const options = { env, repoRoot: repo, repos: [{ name: 'sample', repoRoot: repo }] };
  const before = stage1Check(options);
  assert.deepStrictEqual([before.pass, before.lines], [false, ['FAIL: 1 files, 0 reachable, 1 islands', 'island: src/a.js']]);
  const built = await generateRepoIndex(repo, { env, call: async () => ({ response: 'A.' }) });
  put(repo, Object.fromEntries(built.changed.map((c) => [c.path, c.text])));
  git(repo, 'add', '-A');
  const after = stage1Check(options);
  assert.deepStrictEqual([after.pass, after.lines], [true, ['PASS: 3 files, 3 reachable, 0 islands']]);
  assert.match(stage1Check({ ...options, env: { ...env, WIKILINK_BIN: '' } }).lines[0], /FAIL: not checked/);
});
