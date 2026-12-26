'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { mapStatus, mapStatusFile } = require('./map-status.js');
const { execFileSync } = require('child_process');
const { tempDir, makeRepo, git } = require('./fixture.js');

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

test('a repo whose head did not move keeps its row from the last record: only the moved repo is checked, and both rows are recorded', (t) => {
  const dir = tempDir(t, 'mstat3');
  const repos = twoClones(dir);
  const env = { WIKI_INDEX_STATE_DIR: path.join(dir, 'state') };
  const counter = countingCheck();
  const first = mapStatus({ env, repos, check: counter.check, fetch: false, now: () => 'T1' });
  assert.deepStrictEqual(counter.calls.sort(), ['one', 'two']);
  git(repos[0].repoRoot, 'commit', '-q', '--allow-empty', '-m', 'move');
  git(repos[0].repoRoot, 'push', '-q', 'origin', 'HEAD:main');
  counter.calls.length = 0;
  const second = mapStatus({ env, repos, check: counter.check, fetch: false, now: () => 'T2' });
  assert.deepStrictEqual(counter.calls, ['one']);
  assert.deepStrictEqual(second.repos.map((r) => [r.name, r.state, r.hasMap]), [['one', 'read', true], ['two', 'read', true]]);
  assert.notStrictEqual(second.repos[0].commit, first.repos[0].commit);
  assert.strictEqual(second.repos[1].commit, first.repos[1].commit);
  assert.strictEqual(JSON.parse(fs.readFileSync(mapStatusFile(env), 'utf8')).repos.length, 2);
});

test('a row with a failure is checked again although its head did not move', (t) => {
  const dir = tempDir(t, 'mstat4');
  const repos = twoClones(dir);
  const env = { WIKI_INDEX_STATE_DIR: path.join(dir, 'state') };
  const counter = countingCheck(new Set(['one']));
  mapStatus({ env, repos, check: counter.check, fetch: false, now: () => 'T1' });
  counter.calls.length = 0;
  const second = mapStatus({ env, repos, check: counter.check, fetch: false, now: () => 'T2' });
  assert.deepStrictEqual(counter.calls, ['one']);
  assert.strictEqual(second.repos[0].failures.files.length, 1);
});

test('a record without commits checks every repo', (t) => {
  const dir = tempDir(t, 'mstat5');
  const repos = twoClones(dir);
  const env = { WIKI_INDEX_STATE_DIR: path.join(dir, 'state') };
  const counter = countingCheck();
  mapStatus({ env, repos, check: counter.check, fetch: false, now: () => 'T1' });
  const file = mapStatusFile(env);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  record.repos = record.repos.map(({ commit, ...row }) => row);
  fs.writeFileSync(file, JSON.stringify(record));
  counter.calls.length = 0;
  mapStatus({ env, repos, check: counter.check, fetch: false, now: () => 'T2' });
  assert.deepStrictEqual(counter.calls.sort(), ['one', 'two']);
});

// Two clones of one origin, each with the map on main. Fetch is off in the tests, so each clone reads its own origin/main as cloned.
function twoClones(dir) {
  const src = makeRepo(path.join(dir, 'src'), { [MAP]: '| What | Context |\n|---|---|\n| x | - |\n', 'a.js': 'a' });
  const origin = path.join(dir, 'origin.git');
  execFileSync('git', ['clone', '-q', '--bare', src, origin]);
  return ['one', 'two'].map((name) => {
    const clone = path.join(dir, name);
    execFileSync('git', ['clone', '-q', origin, clone]);
    return { name, repoRoot: clone };
  });
}

// A counting stand-in for options.check: it records which repo it was asked about and reports a failure for the repos in `failing`.
function countingCheck(failing = new Set()) {
  const calls = [];
  const check = (root, o) => {
    const name = path.basename(o.ignoreRoot);
    calls.push(name);
    const answer = { ok: true, map: 'present', missing: [], drifted: [], overruns: [], links: { checked: true, malformed: [], unresolved: [] } };
    return failing.has(name) ? { ...answer, ok: false, missing: ['gone.js -> gone.js'] } : answer;
  };
  return { check, calls };
}
