'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { decideSync, pickEntry, STATE_FILE, LOG_FILE, NETWORK_COOLDOWN_MS } = require('./node-code-sync');

const HEAD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const NEWER = 'c'.repeat(40);
const T0 = Date.parse('2026-12-03T10:00:00Z');

function world(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-sync-'));
  const tokenFile = path.join(dir, 'token');
  fs.writeFileSync(tokenFile, 'secret-token\n');
  const pipelineDir = path.join(dir, 'pipeline');
  const calls = { run: [], fetch: [] };
  const answer = overrides.answer || { status: 200, text: JSON.stringify([{ repo: 'agent-manager', sha: NEW, bundle: `agent-manager-${NEW.slice(0, 8)}.bundle`, branch: 'master' }]) };
  const deps = {
    env: { AGENT_MANAGER_CODE_PULL: 'on', AGENT_MANAGER_CODE_URL: 'http://wok:7473/', AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_NODE_TOKEN_FILE: tokenFile, ...(overrides.env || {}) },
    nodeRepoDir: '/node/repo',
    pipelineDir,
    now: () => (overrides.now ? overrides.now() : T0),
    run: (cmd, args) => { calls.run.push([cmd, ...args]); if (overrides.runThrows) throw new Error('git exploded'); return `${HEAD}\n`; },
    fetchJson: async (url, headers) => { calls.fetch.push({ url, headers }); if (overrides.fetchThrows) throw new Error('ECONNREFUSED'); return answer; },
  };
  return { dir, deps, calls, pipelineDir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const logOf = (w) => { try { return fs.readFileSync(path.join(w.pipelineDir, 'instances', LOG_FILE), 'utf8'); } catch (e) { return ''; } };
const stateOf = (w) => { try { return JSON.parse(fs.readFileSync(path.join(w.pipelineDir, 'instances', STATE_FILE), 'utf8')); } catch (e) { return null; } };

test('off (unset, empty, another case) touches nothing: no network, no git, no files', async () => {
  for (const value of [undefined, '', 'ON', 'dry_run']) {
    const w = world({ env: { AGENT_MANAGER_CODE_PULL: value } });
    const r = await decideSync(w.deps);
    assert.strictEqual(r.result, 'off');
    assert.strictEqual(w.calls.run.length, 0);
    assert.strictEqual(w.calls.fetch.length, 0);
    assert.strictEqual(fs.existsSync(w.pipelineDir), false);
    w.cleanup();
  }
});

test('missing settings are reported as unconfigured without a network call', async () => {
  const w = world({ env: { AGENT_MANAGER_CODE_URL: '' } });
  const r = await decideSync(w.deps);
  assert.strictEqual(r.result, 'unconfigured');
  assert.strictEqual(w.calls.fetch.length, 0);
  w.cleanup();
});

test('current: the published sha is HEAD, one audit line, nothing else', async () => {
  const w = world({ answer: { status: 200, text: JSON.stringify([{ repo: 'agent-manager', sha: HEAD, bundle: 'x.bundle', branch: 'master' }]) } });
  const r = await decideSync(w.deps);
  assert.strictEqual(r.result, 'current');
  assert.strictEqual(r.sha8, HEAD.slice(0, 8));
  assert.match(logOf(w), /old=aaaaaaaa wanted=aaaaaaaa mode=on result=current/);
  w.cleanup();
});

test('the request carries the bearer token and the node id, and the url has no double slash', async () => {
  const w = world();
  await decideSync(w.deps);
  assert.strictEqual(w.calls.fetch[0].url, 'http://wok:7473/code/latest');
  assert.deepStrictEqual(w.calls.fetch[0].headers, { Authorization: 'Bearer secret-token', 'X-Node-Id': 'grimm' });
  w.cleanup();
});

test('dry-run audits would pull SHA8 and returns no entry', async () => {
  const w = world({ env: { AGENT_MANAGER_CODE_PULL: 'dry-run' } });
  const r = await decideSync(w.deps);
  assert.strictEqual(r.result, 'dry-run');
  assert.strictEqual(r.reason, `would pull ${NEW.slice(0, 8)}`);
  assert.strictEqual(r.entry, undefined);
  assert.match(logOf(w), /mode=dry-run result=dry-run reason=would pull bbbbbbbb/);
  w.cleanup();
});

test('on: a newer sha resolves moved with the entry for the download step', async () => {
  const w = world();
  const r = await decideSync(w.deps);
  assert.strictEqual(r.result, 'moved');
  assert.deepStrictEqual(r.entry, { sha: NEW, bundle: `agent-manager-${NEW.slice(0, 8)}.bundle`, branch: 'master' });
  w.cleanup();
});

test('the old single-object latest.json counts as the default repo', async () => {
  const w = world({ answer: { status: 200, text: JSON.stringify({ sha: NEW, bundle: 'a.bundle', branch: 'master' }) } });
  assert.strictEqual((await decideSync(w.deps)).result, 'moved');
  w.cleanup();
});

test('pickEntry refuses a bad sha, a bundle path and an entry for another repo', () => {
  assert.strictEqual(pickEntry([{ repo: 'agent-manager', sha: 'abc', bundle: 'a.bundle' }], 'agent-manager'), null);
  assert.strictEqual(pickEntry([{ repo: 'agent-manager', sha: NEW, bundle: '../a.bundle' }], 'agent-manager'), null);
  assert.strictEqual(pickEntry([{ repo: 'agent-manager', sha: NEW, bundle: 'd/a.bundle' }], 'agent-manager'), null);
  assert.strictEqual(pickEntry([{ repo: 'other', sha: NEW, bundle: 'a.bundle' }], 'agent-manager'), null);
});

test('a sha refused as dirty-or-diverged is skipped, a new sha is tried', async () => {
  const w = world();
  fs.mkdirSync(path.join(w.pipelineDir, 'instances'), { recursive: true });
  fs.writeFileSync(path.join(w.pipelineDir, 'instances', STATE_FILE), JSON.stringify({ refusedSha: NEW }));
  assert.strictEqual((await decideSync(w.deps)).result, 'skipped');
  const w2 = world({ answer: { status: 200, text: JSON.stringify([{ repo: 'agent-manager', sha: NEWER, bundle: 'n.bundle', branch: 'master' }]) } });
  fs.mkdirSync(path.join(w2.pipelineDir, 'instances'), { recursive: true });
  fs.writeFileSync(path.join(w2.pipelineDir, 'instances', STATE_FILE), JSON.stringify({ refusedSha: NEW }));
  assert.strictEqual((await decideSync(w2.deps)).result, 'moved');
  w.cleanup();
  w2.cleanup();
});

test('a network failure is audited, not thrown, and not retried inside 5 minutes', async () => {
  let t = T0;
  const w = world({ fetchThrows: true, now: () => t });
  const first = await decideSync(w.deps);
  assert.strictEqual(first.result, 'network');
  assert.strictEqual(stateOf(w).retryAfter, T0 + NETWORK_COOLDOWN_MS);
  t = T0 + NETWORK_COOLDOWN_MS - 1000;
  const second = await decideSync(w.deps);
  assert.strictEqual(second.result, 'cooldown');
  assert.strictEqual(w.calls.fetch.length, 1);
  t = T0 + NETWORK_COOLDOWN_MS + 1000;
  await decideSync(w.deps);
  assert.strictEqual(w.calls.fetch.length, 2);
  w.cleanup();
});

test('an HTTP 500 counts as a network failure and a good answer clears the cooldown', async () => {
  let t = T0;
  const w = world({ answer: { status: 500, text: 'oops' }, now: () => t });
  assert.strictEqual((await decideSync(w.deps)).result, 'network');
  const good = world({ now: () => t });
  fs.mkdirSync(path.join(good.pipelineDir, 'instances'), { recursive: true });
  fs.writeFileSync(path.join(good.pipelineDir, 'instances', STATE_FILE), JSON.stringify({ retryAfter: T0 - 1, refusedSha: NEWER }));
  assert.strictEqual((await decideSync(good.deps)).result, 'moved');
  assert.deepStrictEqual(stateOf(good), { refusedSha: NEWER });
  w.cleanup();
  good.cleanup();
});

test('401 and 403 are audited and never throw', async () => {
  for (const status of [401, 403]) {
    const w = world({ answer: { status, text: '' } });
    const r = await decideSync(w.deps);
    assert.strictEqual(r.result, 'refused-auth');
    assert.match(logOf(w), new RegExp(`result=refused-auth reason=the package intake answered HTTP ${status}`));
    assert.strictEqual(stateOf(w).retryAfter, T0 + NETWORK_COOLDOWN_MS);
    w.cleanup();
  }
});

test('any exception is audited, not thrown', async () => {
  const w = world({ runThrows: true });
  const r = await decideSync(w.deps);
  assert.strictEqual(r.result, 'error');
  assert.match(logOf(w), /result=error reason=git exploded/);
  w.cleanup();
});

test('the source runs only git rev-parse: no git write command, no timer, no restart', () => {
  const src = fs.readFileSync(path.join(__dirname, 'node-code-sync.js'), 'utf8');
  const gitCalls = src.split('\n').filter((line) => /run\('git'|execFileSync\('git'|spawn\w*\('git'/.test(line));
  assert.ok(gitCalls.length >= 1);
  for (const line of gitCalls) assert.match(line, /rev-parse/);
  assert.doesNotMatch(src, /setInterval|setTimeout\(|systemctl|--force|reset --hard/);
});
