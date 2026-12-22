'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { mapStatus, mapStatusFile } = require('./map-status.js');
const { tempDir, makeRepo } = require('./fixture.js');

const MAP = 'docs/agents/codebase-map.md';

test('each repo is one row: missing since the first time seen, failing links named, a fork left out, a gone folder said', (t) => {
  const dir = tempDir(t, 'mstat');
  const bare = makeRepo(path.join(dir, 'bare'), { 'a.js': 'a' });
  const mapped = makeRepo(path.join(dir, 'mapped'), { [MAP]: '| What | Context |\n|---|---|\n| `gone.js` | see |\n', 'a.js': 'a' });
  const copy = makeRepo(path.join(dir, 'copy'), { 'a.js': 'a' });
  fs.symlinkSync(bare, path.join(dir, 'link'));
  const repos = [{ name: 'bare', repoRoot: bare }, { name: 'bare', repoRoot: path.join(dir, 'link') }, { name: 'mapped', repoRoot: mapped },
    { name: 'copy', repoRoot: copy, copy: true }, { name: 'none', repoRoot: path.join(dir, 'none') }];
  const env = { WIKI_INDEX_STATE_DIR: path.join(dir, 'state') };
  const first = mapStatus({ env, repos, now: () => 'T1' });
  assert.deepStrictEqual(first.repos.map((r) => [r.name, r.state, r.hasMap]),
    [['bare', 'read', false], ['mapped', 'read', true], ['copy', 'copy', undefined], ['none', 'unreadable', undefined]]);
  assert.strictEqual(first.repos[0].missingSince, 'T1');
  assert.deepStrictEqual(first.repos[1].failures.files, ['gone.js -> gone.js']);
  assert.match(first.repos[1].failures.links[0], /not a plain/);
  assert.match(first.repos[3].reason, /cannot be read/);
  const second = mapStatus({ env, repos, now: () => 'T2' });
  assert.deepStrictEqual([second.repos[0].missingSince, JSON.parse(fs.readFileSync(mapStatusFile(env), 'utf8')).at], ['T1', 'T2']);
});

test('links that could not be checked are said, a check that throws is that repo\'s row, and an unreadable list is the answer', (t) => {
  const dir = tempDir(t, 'mstat2');
  const repo = makeRepo(path.join(dir, 'r'), { [MAP]: '| What | Context |\n|---|---|\n| x | [[doc/a]] |\n' });
  const env = { WIKI_INDEX_STATE_DIR: path.join(dir, 'state'), WIKILINK_BIN: '' };
  assert.match(mapStatus({ env, repos: [{ name: 'r', repoRoot: repo }] }).repos[0].linksUnchecked, /wikilink command/);
  const thrown = mapStatus({ env, repos: [{ name: 'r', repoRoot: repo }], check: () => { throw new Error('boom'); } });
  assert.match(thrown.repos[0].reason, /boom/);
  assert.match(mapStatus({ env: { ...env, AGENT_MANAGER_PROJECTS_PATH: path.join(dir, 'no.json') } }).reason, /not recorded/);
});
