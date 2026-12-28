'use strict';

// FF-13: every move of origin/master publishes the node code bundle. Real temporary git repositories and the real publisher; the notifier is injected.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { publishFromSweep } = require('./live-checkout-sync.js');
const { readPublished } = require('./node-code-publish.js');
const { readCorrections } = require('./queue-events.js');

const MIN = 60000;
const git = (cwd, args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// origin (bare), `work` (another clone that moves master) and `checkout` (the live one). `files` are committed into the first commit.
function world(t, files = () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  git(root, ['init', '-q', '--bare', '-b', 'master', origin]);
  git(root, ['clone', '-q', origin, work]);
  files(work);
  let n = 0;
  const move = () => {
    n += 1;
    fs.writeFileSync(path.join(work, `f${n}.txt`), `${n}\n`);
    git(work, ['add', '-A']);
    git(work, ['commit', '-q', '-m', `c${n}`]);
    git(work, ['push', '-q', 'origin', 'HEAD:master']);
    return git(work, ['rev-parse', 'HEAD']);
  };
  move();
  const checkout = path.join(root, 'checkout');
  git(root, ['clone', '-q', origin, checkout]);
  const home = path.join(root, 'home');
  const pipelineDir = path.join(root, 'pipeline');
  fs.mkdirSync(home);
  fs.mkdirSync(pipelineDir);
  const notices = [];
  const env = { HOME: home, AGENT_MANAGER_LIVE_CHECKOUT_SYNC: 'on' };
  const outDir = path.join(pipelineDir, 'code-publish');
  return {
    root, work, checkout, pipelineDir, outDir, home, env, notices, move,
    run: (more = {}) => publishFromSweep(checkout, pipelineDir, { env, codeRoot: checkout, notify: async (n2) => { notices.push(n2.key); }, ...more }),
    sha: () => (readPublished(outDir, 'agent-manager') || {}).sha || null,
    audit: () => { try { return fs.readFileSync(path.join(pipelineDir, 'live-checkout-sync.audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse); } catch { return []; } },
    publishedAt: () => fs.statSync(path.join(outDir, 'latest.json')).mtimeMs,
  };
}

test('a master moved from another clone is fetched and published; a run with nothing new writes nothing', async (t) => {
  const w = world(t);
  const pushed = w.move();
  assert.equal((await w.run()).published, true);
  assert.equal(w.sha(), pushed);
  const lines = w.audit().length;
  assert.equal((await w.run()).published, false);
  assert.equal(w.audit().length, lines);
  assert.equal(git(w.checkout, ['rev-parse', 'HEAD']) === pushed, false, 'publishing moves no checkout');
});

test('a new sha waits out the gap, then the newest master is published', async (t) => {
  const w = world(t);
  await w.run();
  const first = w.sha();
  w.move();
  const last = w.publishedAt();
  assert.equal((await w.run({ now: last + 25 * MIN - 1000 })).action, 'publish-deferred');
  assert.equal((await w.run({ now: last + 25 * MIN - 1000 })).action, 'publish-deferred');
  assert.equal(w.sha(), first);
  assert.equal(w.audit().filter((e) => e.action === 'publish-deferred').length, 1);
  const newest = w.move();
  assert.equal((await w.run({ now: last + 25 * MIN })).published, true);
  assert.equal(w.sha(), newest);
});

test('the gap is a setting, and a value that is not a number keeps 25 minutes', async (t) => {
  const w = world(t);
  await w.run();
  w.move();
  w.env.AGENT_MANAGER_CODE_PUBLISH_GAP_MIN = 'soon';
  assert.equal((await w.run({ now: w.publishedAt() + 24 * MIN })).action, 'publish-deferred');
  w.env.AGENT_MANAGER_CODE_PUBLISH_GAP_MIN = '5';
  assert.equal((await w.run({ now: w.publishedAt() + 4 * MIN })).action, 'publish-deferred');
  assert.equal((await w.run({ now: w.publishedAt() + 5 * MIN })).published, true);
  w.move();
  w.env.AGENT_MANAGER_CODE_PUBLISH_GAP_MIN = '0';
  assert.equal((await w.run()).published, true);
});

test('the HOLD file stops a new sha, says so once, and removing it publishes', async (t) => {
  const w = world(t);
  await w.run();
  const first = w.sha();
  const hold = path.join(w.home, 'handoff', 'am-watch', 'HOLD-PUBLISH');
  fs.mkdirSync(path.dirname(hold), { recursive: true });
  fs.writeFileSync(hold, 'known bad\n');
  w.env.AGENT_MANAGER_CODE_PUBLISH_GAP_MIN = '0';
  w.move();
  assert.equal((await w.run()).action, 'publish-held');
  assert.equal((await w.run()).action, 'publish-held');
  w.move();
  assert.equal((await w.run()).action, 'publish-held');
  assert.equal(w.sha(), first);
  assert.deepEqual(w.notices, ['code-publish:held']);
  assert.equal(w.audit().filter((e) => e.action === 'publish-held').length, 2);
  fs.unlinkSync(hold);
  assert.equal((await w.run()).published, true);
  // A later hold is a new one and is said again.
  fs.writeFileSync(hold, 'again\n');
  w.move();
  await w.run();
  assert.deepEqual(w.notices, ['code-publish:held', 'code-publish:held']);
});

test('the HOLD file path is a setting, and it holds the first publish too', async (t) => {
  const w = world(t);
  w.env.AGENT_MANAGER_CODE_PUBLISH_HOLD = path.join(w.root, 'stop');
  fs.writeFileSync(w.env.AGENT_MANAGER_CODE_PUBLISH_HOLD, '');
  assert.equal((await w.run()).action, 'publish-held');
  assert.equal(w.sha(), null);
});

test('the publish folder setting is where the gap and the current sha are read', async (t) => {
  const w = world(t);
  w.env.AGENT_MANAGER_CODE_PUBLISH_DIR = path.join(w.root, 'elsewhere');
  await w.run();
  w.move();
  assert.equal((await w.run()).action, 'publish-deferred');
  assert.ok(readPublished(w.env.AGENT_MANAGER_CODE_PUBLISH_DIR, 'agent-manager'));
});

test('the sweep step does nothing unless publishing is on, and only for the checkout the code runs from', async (t) => {
  const w = world(t);
  for (const value of [undefined, 'dry-run', 'off']) {
    w.env.AGENT_MANAGER_LIVE_CHECKOUT_SYNC = value;
    assert.deepEqual(await w.run(), { action: 'skipped', reason: 'publish-not-on' });
  }
  w.env.AGENT_MANAGER_LIVE_CHECKOUT_SYNC = 'on';
  assert.deepEqual(await w.run({ codeRoot: w.work }), { action: 'skipped', reason: 'not-the-code-checkout' });
  assert.deepEqual(await w.run({ codeRoot: undefined }), { action: 'skipped', reason: 'not-the-code-checkout' });
  assert.equal(w.sha(), null);
  assert.deepEqual(w.audit(), []);
});

// The wiring: the watchdog's own publish step publishes after a push that no merge event announced; the re-admission sweep no longer does (one caller, 2026-12-28).
test('the publish step publishes the moved master, and the branch sweep command does not', (t) => {
  const w = world(t, (work) => {
    fs.cpSync(__dirname, path.join(work, 'src'), { recursive: true });
    fs.mkdirSync(path.join(work, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'publish-node-code.sh'), path.join(work, 'scripts', 'publish-node-code.sh'));
  });
  const pushed = w.move();
  const env = { PATH: process.env.PATH, HOME: w.home, AGENT_MANAGER_REPO_ROOT: w.checkout, AGENT_MANAGER_PIPELINE_DIR: w.pipelineDir, AGENT_MANAGER_LIVE_CHECKOUT_SYNC: 'on' };
  const sweep = spawnSync(process.execPath, [path.join(w.checkout, 'src', 'branch-conflict-readmit-sweep.js')], { env, encoding: 'utf8' });
  assert.equal(sweep.status, 0, sweep.stderr);
  assert.match(sweep.stdout, /^mode=/);
  assert.equal(w.sha(), null);
  const step = spawnSync('bash', [path.join(w.checkout, 'scripts', 'publish-node-code.sh')], { env, encoding: 'utf8' });
  assert.equal(step.status, 0, step.stderr);
  assert.match(step.stdout, /^publish/m);
  assert.equal(w.sha(), pushed);
});

test('the hand command honours the HOLD file and records the publish no event announced', (t) => {
  const w = world(t);
  const env = { PATH: process.env.PATH, HOME: w.home, AGENT_MANAGER_LIVE_CHECKOUT_SYNC: 'on', AGENT_MANAGER_LIVE_SYNC: 'off' };
  const cli = () => spawnSync(process.execPath, [path.join(__dirname, 'live-checkout-sync.js'), w.checkout, '--pipeline-dir', w.pipelineDir], { env, encoding: 'utf8' });
  env.AGENT_MANAGER_CODE_PUBLISH_HOLD = path.join(w.root, 'stop');
  fs.writeFileSync(env.AGENT_MANAGER_CODE_PUBLISH_HOLD, '');
  assert.equal(cli().status, 0);
  assert.equal(w.sha(), null);
  delete env.AGENT_MANAGER_CODE_PUBLISH_HOLD;
  const corrections = () => readCorrections(w.pipelineDir).byConsumer['live-checkout-sync'] || 0;
  assert.equal(corrections(), 0);
  assert.equal(cli().status, 0);
  assert.equal(w.sha(), git(w.checkout, ['rev-parse', 'origin/master']));
  assert.equal(corrections(), 1);
  assert.equal(cli().status, 0);
  assert.equal(corrections(), 1);
});
