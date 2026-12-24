'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { indexMode, wikilinkBin } = require('./state.js');
const { measureReach, reachFile } = require('./reach.js');
const { fakeWikilink } = require('./fixture.js');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-local-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function config(dir, value) {
  const file = path.join(dir, '.config', 'agent-manager', 'wiki-index.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

test('the local config gives mode and binary when the variables are unset; a variable wins', (t) => {
  const dir = temp(t);
  const file = config(dir, { mode: 'on', wikilinkBin: '/opt/wikilink' });
  for (const env of [{ HOME: dir }, { WIKI_INDEX_CONFIG: file }]) {
    assert.deepStrictEqual([indexMode(env), wikilinkBin(env)], ['on', '/opt/wikilink']);
  }
  const set = { HOME: dir, WIKI_INDEX: 'off', WIKILINK_BIN: '/env/wikilink' };
  assert.deepStrictEqual([indexMode(set), wikilinkBin(set)], ['off', '/env/wikilink']);
});

test('no HOME, no file, a broken file or a value that is not text give the defaults', (t) => {
  const dir = temp(t);
  // The process's own HOME holds a config; an environment that carries no HOME does not read it.
  const home = process.env.HOME;
  t.after(() => { process.env.HOME = home; });
  process.env.HOME = temp(t);
  config(process.env.HOME, { mode: 'on', wikilinkBin: '/opt/wikilink' });
  assert.deepStrictEqual([indexMode({}), wikilinkBin({})], ['dry-run', '']);
  assert.deepStrictEqual([indexMode({ HOME: dir }), wikilinkBin({ HOME: dir })], ['dry-run', '']);
  config(dir, '{ broken');
  const warned = t.mock.method(console, 'warn', () => {});
  assert.deepStrictEqual([indexMode({ HOME: dir }), wikilinkBin({ HOME: dir })], ['dry-run', '']);
  assert.strictEqual(warned.mock.callCount(), 2);
  config(dir, { mode: 7, wikilinkBin: ['x'] });
  assert.deepStrictEqual([indexMode({ HOME: dir }), wikilinkBin({ HOME: dir })], ['dry-run', '']);
});

test('the binary from the config counts, and an unchecked run keeps the checked counts', (t) => {
  const dir = temp(t);
  const repo = path.join(dir, 'sample');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  for (const args of [['init', '-q'], ['add', 'a.txt']]) assert.strictEqual(spawnSync('git', ['-C', repo, ...args]).status, 0);
  const env = { WIKI_INDEX_STATE_DIR: path.join(dir, 'state') };
  const projects = path.join(dir, 'projects.json');
  fs.writeFileSync(projects, JSON.stringify([{ repoRoot: repo }]));
  env.AGENT_MANAGER_PROJECTS_PATH = projects;
  const stored = () => JSON.parse(fs.readFileSync(reachFile(env), 'utf8')).repos.sample;

  // Never checked: the unchecked result is stored with its reason.
  assert.strictEqual(measureReach(repo, { env }).state, 'unchecked');
  assert.strictEqual(stored().state, 'unchecked');

  const file = config(dir, { wikilinkBin: fakeWikilink(dir) });
  const good = measureReach(repo, { env: { ...env, WIKI_INDEX_CONFIG: file } });
  assert.strictEqual(good.state, 'checked', good.reason);

  const before = stored();
  const bad = measureReach(repo, { env });
  assert.strictEqual(bad.state, 'unchecked');
  assert.match(bad.reason, /WIKILINK_BIN is not set/);
  assert.deepStrictEqual(stored(), before);
});
