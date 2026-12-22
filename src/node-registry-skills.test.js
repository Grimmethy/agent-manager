'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Skills sha (owner 2026-12-09, Q14): a session's push is recorded on the registry (POST /skills-sha from a node, or the CLI on wok), the heartbeat reply carries it,
// the node's reported skillsSha keeps skillsBehindSince, and a node behind too long gets one notice per episode (src/node-registry.js, src/node-registry-server.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createServer } = require('./node-registry-server.js');
const { registerNode, loadNodes, recordSkillsSha, readSkillsSha, recordHeartbeat, markBehindNotified, main } = require('./node-registry.js');

const T0 = Date.UTC(2026, 11, 9, 10, 0, 0);
const MIN = 60000;
const PUSHED = 'a'.repeat(40);
const OLD = 'b'.repeat(40);

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-skills-'));
  const env = { HOME: '/nonexistent-home', AGENT_MANAGER_NODES_DIR: path.join(dir, 'nodes'), AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(dir, 'switch') };
  const { token } = registerNode({ id: 'grimm', address: '127.0.0.1', cores: 4 }, env);
  return { dir, env, token };
}

test('recordSkillsSha stores {sha, at, by} and readSkillsSha reads it back; a bad sha is refused and nothing is written', () => {
  const { env } = setup();
  assert.equal(readSkillsSha(env), null);
  for (const bad of ['', 'A'.repeat(40), 'a'.repeat(39), null, 42]) assert.throws(() => recordSkillsSha(bad, 'grimm', env, T0), /40 lowercase hex/);
  assert.equal(readSkillsSha(env), null);
  assert.deepEqual(recordSkillsSha(PUSHED, 'grimm', env, T0), { sha: PUSHED, at: new Date(T0).toISOString(), by: 'grimm' });
  assert.equal(readSkillsSha(env), PUSHED);
  const logged = [];
  assert.equal(main(['skills-sha', OLD, '--by', 'wok-session'], env, (s) => logged.push(s)), 0);
  assert.equal(readSkillsSha(env), OLD);
  assert.equal(JSON.parse(logged[0]).by, 'wok-session');
});

test('a heartbeat whose skillsSha differs sets skillsBehindSince once, keeps it, and a match deletes it; with no recorded sha nothing is set', () => {
  const { env } = setup();
  let rec = recordHeartbeat({ id: 'grimm', skillsSha: OLD }, env, T0);
  assert.equal(rec.skillsSha, OLD);
  assert.equal('skillsBehindSince' in rec, false, 'nothing pushed yet: unknown, left alone');
  recordSkillsSha(PUSHED, 'wok', env, T0);
  rec = recordHeartbeat({ id: 'grimm', skillsSha: OLD }, env, T0 + MIN);
  assert.equal(rec.skillsBehindSince, new Date(T0 + MIN).toISOString());
  rec = recordHeartbeat({ id: 'grimm', skillsSha: OLD }, env, T0 + 5 * MIN);
  assert.equal(rec.skillsBehindSince, new Date(T0 + MIN).toISOString(), 'kept, not restarted');
  rec = recordHeartbeat({ id: 'grimm', skillsSha: PUSHED }, env, T0 + 6 * MIN);
  assert.equal('skillsBehindSince' in rec, false);
  assert.equal(rec.previousSkillsBehindSince, new Date(T0 + MIN).toISOString());
  assert.equal(recordHeartbeat({ id: 'grimm', skillsSha: 'junk' }, env, T0 + 7 * MIN).skillsSha, null);
  assert.throws(() => markBehindNotified('grimm', 'x', env, 'state'), /unknown field/);
});

async function start() {
  const s = setup();
  const clock = { now: T0 };
  const notices = [];
  const server = createServer({ env: s.env, now: () => clock.now, sweep: async () => {}, notify: async (msg) => { notices.push(msg); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const post = (urlPath, body, token = s.token) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: urlPath, method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  const beat = (skillsSha) => post('/heartbeat', { id: 'grimm', state: 'up', paused: false, ...(skillsSha ? { skillsSha } : {}) });
  return { ...s, clock, notices, post, beat, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}

test('POST /skills-sha with the node token records the push and the next heartbeat reply carries it; a bad sha is 400 and a wrong token 401', async () => {
  const s = await start();
  try {
    assert.equal((await s.beat()).body.skillsSha, null);
    assert.equal((await s.post('/skills-sha', { id: 'grimm', sha: 'nope' })).status, 400);
    assert.equal((await s.post('/skills-sha', { id: 'grimm', sha: PUSHED }, 'wrong-token')).status, 401);
    assert.equal(readSkillsSha(s.env), null);
    const r = await s.post('/skills-sha', { id: 'grimm', sha: PUSHED });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true, sha: PUSHED, at: new Date(T0).toISOString(), by: 'grimm' });
    assert.equal((await s.beat(OLD)).body.skillsSha, PUSHED);
  } finally { await s.close(); }
});

test('a node behind the pushed skills for over N minutes gets one notice per episode, and one recovered notice; the code notices are untouched', async () => {
  const s = await start();
  try {
    recordSkillsSha(PUSHED, 'wok', s.env, T0);
    await s.beat(OLD);
    s.clock.now = T0 + 29 * MIN;
    await s.beat(OLD);
    assert.equal(s.notices.length, 0);
    s.clock.now = T0 + 31 * MIN;
    await s.beat(OLD);
    s.clock.now = T0 + 40 * MIN;
    await s.beat(OLD);
    assert.equal(s.notices.length, 1);
    assert.equal(s.notices[0].key, `node-skills-behind:grimm:${new Date(T0).toISOString()}`);
    assert.match(s.notices[0].text, /bbbbbbbb while aaaaaaaa was pushed, for 31 minutes/);
    assert.equal(loadNodes(s.env).grimm.skillsBehindNotified, new Date(T0).toISOString());
    s.clock.now = T0 + 41 * MIN;
    await s.beat(PUSHED);
    assert.equal(s.notices.length, 2);
    assert.equal(s.notices[1].key, `node-skills-recovered:grimm:${new Date(T0).toISOString()}`);
    assert.equal('skillsBehindNotified' in loadNodes(s.env).grimm, false);
    assert.equal(s.notices.some((n) => /^node-behind/.test(n.key)), false);
  } finally { await s.close(); }
});

// HUB1331 2/3: recording a sha pulls the skills checkout to it, off the reply path (the hook is in src/node-registry.js recordSkillsSha).
const { skillsPullSettled } = require('./node-registry.js');
const { execFileSync } = require('node:child_process');

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } }).trim();
}

// A local bare origin with one commit, and a clone of it standing in for the skills checkout. No network.
function skillsCheckout() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-pull-'));
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const checkout = path.join(root, 'checkout');
  git(root, 'init', '-q', '--bare', origin);
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(root, 'init', '-q', seed);
  git(seed, 'checkout', '-q', '-b', 'main');
  fs.writeFileSync(path.join(seed, 'README.md'), 'one\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'one');
  git(seed, 'push', '-q', origin, 'HEAD:refs/heads/main');
  git(root, 'clone', '-q', origin, checkout);
  return { root, origin, seed, checkout };
}

// Pushes one new commit to the origin (from the seed clone) and returns its sha.
function pushNewCommit(s, name) {
  fs.writeFileSync(path.join(s.seed, name), name + '\n');
  git(s.seed, 'add', '.');
  git(s.seed, 'commit', '-q', '-m', name);
  git(s.seed, 'push', '-q', s.origin, 'HEAD:refs/heads/main');
  return git(s.seed, 'rev-parse', 'HEAD');
}

// Commits locally in the checkout so it no longer matches the origin.
function commitLocally(checkout) {
  fs.writeFileSync(path.join(checkout, 'local.txt'), 'local\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-q', '-m', 'local');
  return git(checkout, 'rev-parse', 'HEAD');
}

// Sets AGENT_MANAGER_SKILLS_DIR for the duration of fn (the hook reads it at call time), then restores it.
async function withSkillsDir(dir, fn) {
  const before = process.env.AGENT_MANAGER_SKILLS_DIR;
  process.env.AGENT_MANAGER_SKILLS_DIR = dir;
  try { await fn(); } finally {
    if (before === undefined) delete process.env.AGENT_MANAGER_SKILLS_DIR;
    else process.env.AGENT_MANAGER_SKILLS_DIR = before;
  }
}

test('recordSkillsSha pulls the skills checkout to the recorded sha', async () => {
  const s = skillsCheckout();
  try {
    const { env } = setup();
    const next = pushNewCommit(s, 'two.txt');
    assert.notEqual(git(s.checkout, 'rev-parse', 'HEAD'), next);
    await withSkillsDir(s.checkout, async () => {
      assert.deepEqual(recordSkillsSha(next, 'grimm', env, T0), { sha: next, at: new Date(T0).toISOString(), by: 'grimm' });
      await skillsPullSettled();
    });
    assert.equal(git(s.checkout, 'rev-parse', 'HEAD'), next);
  } finally { fs.rmSync(s.root, { recursive: true, force: true }); }
});

test('a diverged skills checkout: recordSkillsSha still returns, the pull fails quietly and HEAD keeps its local commit', async () => {
  const s = skillsCheckout();
  try {
    const { env } = setup();
    const local = commitLocally(s.checkout);
    const next = pushNewCommit(s, 'two.txt');
    await withSkillsDir(s.checkout, async () => {
      assert.deepEqual(recordSkillsSha(next, 'grimm', env, T0), { sha: next, at: new Date(T0).toISOString(), by: 'grimm' });
      await skillsPullSettled();
    });
    assert.equal(git(s.checkout, 'rev-parse', 'HEAD'), local);
  } finally { fs.rmSync(s.root, { recursive: true, force: true }); }
});

test('POST /skills-sha still replies 200 when the skills checkout is diverged', async () => {
  const s = await start();
  const co = skillsCheckout();
  try {
    commitLocally(co.checkout);
    const next = pushNewCommit(co, 'two.txt');
    await withSkillsDir(co.checkout, async () => {
      const r = await s.post('/skills-sha', { id: 'grimm', sha: next });
      assert.equal(r.status, 200);
      assert.equal(r.body.sha, next);
      await skillsPullSettled();
    });
  } finally {
    await s.close();
    fs.rmSync(co.root, { recursive: true, force: true });
  }
});
