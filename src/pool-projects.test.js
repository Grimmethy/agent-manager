'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// pool-projects.js + instances-dir.js: which suite projects an idle lane may borrow from, in what order, with what env; and that the shared
// (lock/heartbeat) instances dir can be pinned. Run: node --test src/pool-projects.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// hasPremium reads its stage directories through the RAM cache (queue-cache.js). Keep this file's cache files, and those of the CLI processes it spawns,
// out of the real /dev/shm location.
const CACHE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-projects-cache-'));
process.env.AGENT_MANAGER_QUEUE_CACHE_DIR = CACHE_ROOT;
process.on('exit', () => { try { fs.rmSync(CACHE_ROOT, { recursive: true, force: true }); } catch (_) { /* best-effort */ } });

const { poolProjects, poolEnvFor, poolEnvArgs, markBorrowed, enabled, orderPoolPipes } = require('./pool-projects.js');
const { sharedInstancesDir } = require('./instances-dir.js');

const { poolPassOrder } = require('./pool-projects.js');

test('poolPassOrder keeps only visited entries and orders them with orderPoolPipes, calling readFacts once per kept entry', () => {
  const entries = [{ pipelineDir: 'p1' }, { pipelineDir: 'p2' }, { pipelineDir: 'p3' }, { pipelineDir: 'p4' }];
  const stub = { p1: { lastPass: 5 }, p2: { critical: true, lastPass: 9 }, p3: { premium: true }, p4: { critical: true, lastPass: 1 } };
  const calls = [];
  const readFacts = (e) => { calls.push(e.pipelineDir); return stub[e.pipelineDir]; };
  const out = poolPassOrder(entries, ['p1', 'p2', 'p4'], readFacts);
  assert.deepEqual(out.map((e) => e.pipelineDir), ['p4', 'p2', 'p1']);
  assert.deepEqual(calls.sort(), ['p1', 'p2', 'p4']);
});

test('poolPassOrder re-run with a grown visited set moves a critical entry ahead of earlier list order', () => {
  const entries = [{ pipelineDir: 'p1' }, { pipelineDir: 'p2' }];
  const readFacts = (e) => (e.pipelineDir === 'p2' ? { critical: true } : {});
  assert.deepEqual(poolPassOrder(entries, ['p1'], readFacts).map((e) => e.pipelineDir), ['p1']);
  assert.deepEqual(poolPassOrder(entries, ['p1', 'p2'], readFacts).map((e) => e.pipelineDir), ['p2', 'p1']);
});

test('orderPoolPipes groups critical, premium, changed, rest and sorts each group by lastPass', () => {
  const pipes = ['a', 'b', 'c', 'd', 'e'];
  const facts = {
    a: { lastPass: 5 },
    b: { critical: true, lastPass: 9 },
    c: { premium: true, lastPass: 1 },
    d: { changed: true },
    e: { critical: true, lastPass: 2 },
  };
  assert.deepEqual(orderPoolPipes(pipes, facts), ['e', 'b', 'c', 'd', 'a']);
});

test('orderPoolPipes breaks ties by original index and puts a missing facts entry in rest', () => {
  assert.deepEqual(orderPoolPipes(['p2', 'p1'], { p2: { critical: true, lastPass: 1 }, p1: { critical: true, lastPass: 1 } }), ['p2', 'p1']);
  assert.deepEqual(orderPoolPipes(['x', 'y', 'z'], {}), ['x', 'y', 'z']);
  assert.deepEqual(orderPoolPipes(['n', 'c'], { c: { critical: true } }), ['c', 'n']);
});

test('orderPoolPipes keeps original index order for tied lastPass and orders untied values by value', () => {
  const facts = { p3: { lastPass: 5 }, p1: { lastPass: 5 }, p2: { lastPass: 2 }, p0: { lastPass: 5 } };
  assert.deepEqual(orderPoolPipes(['p3', 'p1', 'p2', 'p0'], facts), ['p2', 'p3', 'p1', 'p0']);
});

test('orderPoolPipes parses ISO strings, sorts unparseable strings last, and ignores non-string Date objects', () => {
  const facts = {
    a: { lastPass: '2026-01-02T00:00:00Z' },
    b: { lastPass: 'not a date' },
    c: { lastPass: '2026-01-01T00:00:00Z' },
  };
  assert.deepEqual(orderPoolPipes(['a', 'b', 'c'], facts), ['c', 'a', 'b']);
  const dateFacts = { x: { lastPass: new Date('2026-01-01T00:00:00Z') }, y: { lastPass: '2026-02-01T00:00:00Z' }, z: {} };
  assert.deepEqual(orderPoolPipes(['z', 'y', 'x'], dateFacts), ['y', 'z', 'x']);
});

test('premiumMayRunUnderPressure allows only tight pressure with a premium review waiting, and the kill switch forces false', () => {
  const { premiumMayRunUnderPressure } = require('./pool-projects.js');
  assert.equal(premiumMayRunUnderPressure({ state: 'tight', hasPremiumReview: true, env: {} }), true);
  assert.equal(premiumMayRunUnderPressure({ state: 'tight', hasPremiumReview: false, env: {} }), false);
  assert.equal(premiumMayRunUnderPressure({ state: 'critical', hasPremiumReview: true, env: {} }), false);
  assert.equal(premiumMayRunUnderPressure({ state: 'ok', hasPremiumReview: true, env: {} }), false);
  assert.equal(premiumMayRunUnderPressure({ state: 'tight', hasPremiumReview: true, env: { AGENT_MANAGER_PREMIUM_REVIEW_UNDER_TIGHT: 'false' } }), false);
  assert.equal(premiumMayRunUnderPressure({ state: 'tight', hasPremiumReview: true, env: { AGENT_MANAGER_PREMIUM_REVIEW_UNDER_TIGHT: 'FALSE' } }), false);
});

test('stalledReviews reports a review record only once it is at least minAgeMs old (the boundary is inclusive)', () => {
  const { stalledReviews } = require('./pool-projects.js');
  const fx = fixture([{ name: 'a', pool: true }]);
  const reviewDir = path.join(fx.list[0].pipelineDir, 'queue', 'review');
  fs.mkdirSync(reviewDir, { recursive: true });
  const minAgeMs = 600000;
  const now = new Date('2026-12-01T12:00:00Z');
  const ages = { 'young.json': minAgeMs - 1000, 'exact.json': minAgeMs, 'old.json': minAgeMs + 1000 };
  for (const [name, ageMs] of Object.entries(ages)) {
    const when = new Date(now.getTime() - ageMs);
    fs.writeFileSync(path.join(reviewDir, name), '{}');
    fs.utimesSync(path.join(reviewDir, name), when, when);
  }
  const got = stalledReviews({ projectsPath: fx.projectsPath, now, minAgeMs }).map((r) => r.file).sort();
  assert.deepEqual(got, ['exact.json', 'old.json']);
});

test('orderPoolPipes does not mutate its inputs and rejects a non-array', () => {
  const pipes = ['b', 'a'];
  const facts = { a: { critical: true, lastPass: 3 }, b: { critical: true, lastPass: 1 } };
  const pipesBefore = JSON.stringify(pipes);
  const factsBefore = JSON.stringify(facts);
  const out = orderPoolPipes(pipes, facts);
  assert.deepEqual(out, ['b', 'a']);
  assert.notEqual(out, pipes);
  assert.equal(JSON.stringify(pipes), pipesBefore);
  assert.equal(JSON.stringify(facts), factsBefore);
  assert.throws(() => orderPoolPipes('not-an-array', {}), TypeError);
});

test('orderPoolPipes orders several tied lastPass values by index, and sorts string dates by parsed time with unparseable ones last', () => {
  const facts = { q1: { lastPass: 5 }, q2: { lastPass: 2 }, q3: { lastPass: 5 }, q4: { lastPass: 2 } };
  assert.deepEqual(orderPoolPipes(['q1', 'q2', 'q3', 'q4'], facts), ['q2', 'q4', 'q1', 'q3']);
  const dated = { a: { lastPass: '2026-01-02T00:00:00Z' }, b: { lastPass: '2026-01-01T00:00:00Z' }, c: { lastPass: 'not a date' }, d: {}, e: { lastPass: 'garbage' } };
  assert.deepEqual(orderPoolPipes(['a', 'b', 'c', 'd', 'e'], dated), ['b', 'a', 'c', 'd', 'e']);
});

test('stalledReviews: a record is listed at exactly the age threshold, a non-positive claim owner does not protect it, and a live owner does', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-threshold-'));
  const home = path.join(root, 'home-pipeline');
  const dir = path.join(home, 'queue', 'review');
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date('2026-09-20T12:00:00Z');
  const min = 10 * 60 * 1000;
  const mk = (name, ageMs) => { const f = path.join(dir, name); fs.writeFileSync(f, '{}'); const t = new Date(now.getTime() - ageMs); fs.utimesSync(f, t, t); };
  mk('below.json', min - 1000); mk('exact.json', min); mk('above.json', min + 1000);
  const projectsPath = path.join(root, 'nope.json');
  const names = (extra = {}) => stalledReviews({ homePipelineDir: home, projectsPath, now, ...extra }).map((x) => x.file).sort();
  assert.deepEqual(names(), ['above.json', 'exact.json']);
  const claimDir = path.join(root, 'claims');
  fs.mkdirSync(path.join(claimDir, 'exact.json.d'), { recursive: true });
  fs.writeFileSync(path.join(claimDir, 'exact.json.d', 'owner'), '0 zero-owner\n');
  fs.mkdirSync(path.join(claimDir, 'above.json.d'), { recursive: true });
  fs.writeFileSync(path.join(claimDir, 'above.json.d', 'owner'), `${process.pid} live\n`);
  assert.deepEqual(names({ claimDir }), ['exact.json']);
});

test('a project found empty stays skipped while its queue signature is unchanged, is revisited at the reconcile window, and comes back once a task lands', () => {
  const { markEmpty } = require('./pool-projects.js');
  const fx = fixture([{ name: 'active' }, { name: 'a', pool: true }]);
  const active = { repoRoot: fx.list[0].repoRoot, pipelineDir: fx.list[0].pipelineDir };
  const pipe = fx.list[1].pipelineDir;
  const pendingDir = path.join(pipe, 'queue', 'pending');
  fs.mkdirSync(pendingDir, { recursive: true });
  const past = new Date('2026-09-01T00:00:00Z');
  fs.utimesSync(pendingDir, past, past);   // a fixed old mtime, so the later write is a real, distinct change to the signature
  const t0 = new Date('2026-09-20T10:00:00Z');
  markEmpty(pipe, { now: t0, file: fx.stateFile, ttlMs: 0 });   // flat timer off: only the queue signature can hold it
  const list = (now) => poolProjects({ projectsPath: fx.projectsPath, stateFile: fx.stateFile, active, now }).map((p) => p.label);
  assert.deepEqual(list(new Date(t0.getTime() + 1000)), [], 'unchanged queue: still backed off');
  assert.deepEqual(list(new Date(t0.getTime() + 31 * 60 * 1000)), ['a'], 'past the 30 min reconcile window: visited again');
  fs.writeFileSync(path.join(pipe, 'queue', 'pending', 'new-task.json'), '{}');
  assert.deepEqual(list(new Date(t0.getTime() + 2000)), ['a'], 'a task landed in the queue: visited again');
});

// The CLI tests run pool-projects.js from a temp copy of the package. Every module it loads must be in the copy, including the ones under src/lib:
// copy the whole folder instead of a hand list that goes stale each time a module gains a require.
function copyLib(pkgDir) {
  fs.cpSync(path.join(__dirname, 'lib'), path.join(pkgDir, 'src', 'lib'), { recursive: true });
}

function fixture(entries) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-projects-'));
  const list = entries.map((e) => {
    const repoRoot = path.join(root, `${e.name}-repo`);
    const pipelineDir = e.pipelineDir || path.join(root, `${e.name}-pipeline`);
    if (e.repo !== false) fs.mkdirSync(repoRoot, { recursive: true });
    if (e.queue !== false) fs.mkdirSync(path.join(pipelineDir, 'queue'), { recursive: true });
    const entry = { repoRoot, pipelineDir, domainsPath: path.join(pipelineDir, 'task-domains.json'), label: e.name };
    if (e.pool !== undefined) entry.pool = e.pool;
    if (e.applyRepoRoot) entry.applyRepoRoot = e.applyRepoRoot;
    if (e.grepDirs) entry.grepDirs = e.grepDirs;
    return entry;
  });
  const projectsPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsPath, JSON.stringify(list));
  return { root, list, projectsPath, stateFile: path.join(root, 'pool-state.json') };
}

test('only projects that opt in with pool:true are candidates; the active project, missing repos/queues and duplicate registrations are excluded', () => {
  const fx = fixture([
    { name: 'active', pool: true }, { name: 'a', pool: true }, { name: 'b', pool: true },
    { name: 'off' }, { name: 'off2', pool: false }, { name: 'norepo', pool: true, repo: false }, { name: 'noqueue', pool: true, queue: false },
  ]);
  // a duplicate registration of `a` under another repo path but the same pipelineDir
  const dup = { ...fx.list[1], repoRoot: path.join(fx.root, 'a-mirror-repo') };
  fs.mkdirSync(dup.repoRoot);
  fs.writeFileSync(fx.projectsPath, JSON.stringify([...fx.list, dup]));
  const got = poolProjects({ projectsPath: fx.projectsPath, stateFile: fx.stateFile, active: { repoRoot: fx.list[0].repoRoot, pipelineDir: fx.list[0].pipelineDir } });
  assert.deepEqual(got.map((p) => p.label), ['a', 'b']);
});

test('ordered least-recently-borrowed first; never-borrowed keep projects.json order; markBorrowed moves a project to the back', () => {
  const fx = fixture([{ name: 'active' }, { name: 'a', pool: true }, { name: 'b', pool: true }, { name: 'c', pool: true }]);
  const active = { repoRoot: fx.list[0].repoRoot, pipelineDir: fx.list[0].pipelineDir };
  const order = () => poolProjects({ projectsPath: fx.projectsPath, stateFile: fx.stateFile, active }).map((p) => p.label);
  assert.deepEqual(order(), ['a', 'b', 'c']);
  markBorrowed(fx.list[1].pipelineDir, { now: new Date('2026-09-20T10:00:00Z'), file: fx.stateFile });
  assert.deepEqual(order(), ['b', 'c', 'a']);
  markBorrowed(fx.list[2].pipelineDir, { now: new Date('2026-09-20T10:05:00Z'), file: fx.stateFile });
  assert.deepEqual(order(), ['c', 'a', 'b']);
  markBorrowed(fx.list[3].pipelineDir, { now: new Date('2026-09-20T10:06:00Z'), file: fx.stateFile });
  assert.deepEqual(order(), ['a', 'b', 'c'], 'a full rotation returns to the least recent');
});

test('AGENT_MANAGER_POOL_BORROW=false switches the pool off', () => {
  const fx = fixture([{ name: 'active' }, { name: 'a', pool: true }]);
  process.env.AGENT_MANAGER_POOL_BORROW = 'false';
  try {
    assert.equal(enabled(), false);
    assert.deepEqual(poolProjects({ projectsPath: fx.projectsPath, stateFile: fx.stateFile, active: { repoRoot: fx.list[0].repoRoot, pipelineDir: fx.list[0].pipelineDir } }), []);
  } finally { delete process.env.AGENT_MANAGER_POOL_BORROW; }
  assert.equal(enabled(), true);
});

test('poolEnvFor sets the project paths, PINS the lane\'s home instances dir, and UNSETS keys the project does not define', () => {
  const fx = fixture([{ name: 'active' }, { name: 'plain', pool: true }, { name: 'rich', pool: true, applyRepoRoot: '/x/apply', grepDirs: 'src,docs' }]);
  const [plain, rich] = poolProjects({ projectsPath: fx.projectsPath, stateFile: fx.stateFile, active: { repoRoot: fx.list[0].repoRoot, pipelineDir: fx.list[0].pipelineDir } });
  const home = '/home-project/instances';
  const p = poolEnvFor(plain, home);
  assert.equal(p.set.AGENT_MANAGER_PIPELINE_DIR, plain.pipelineDir);
  assert.equal(p.set.AGENT_MANAGER_REPO_ROOT, plain.repoRoot);
  assert.equal(p.set.AGENT_MANAGER_INSTANCES_DIR, home);
  assert.equal(p.set.AGENT_MANAGER_BORROWING_FROM, 'plain');
  assert.deepEqual(p.unset.sort(), ['AGENT_MANAGER_APPLY_MODE', 'AGENT_MANAGER_APPLY_REPO_ROOT', 'AGENT_MANAGER_GREP_DIRS']);
  const r = poolEnvFor(rich, home);
  assert.equal(r.set.AGENT_MANAGER_APPLY_REPO_ROOT, '/x/apply');
  assert.equal(r.set.AGENT_MANAGER_GREP_DIRS, 'src,docs');
  assert.deepEqual(r.unset, ['AGENT_MANAGER_APPLY_MODE']);
  const args = poolEnvArgs(plain, home);
  assert.ok(args.includes('-u') && args.includes('AGENT_MANAGER_APPLY_REPO_ROOT') && args.includes(`AGENT_MANAGER_INSTANCES_DIR=${home}`));
});

test('AGENT_MANAGER_APPLY_MODE is set only for applyMode exactly dedicated or in-place; every other value or none clears it', () => {
  const base = { repoRoot: '/r', pipelineDir: '/p', domainsPath: '/d', label: 'x' };
  const home = '/home/instances';
  const dedicated = poolEnvFor({ ...base, applyMode: 'dedicated' }, home);
  assert.equal(dedicated.set.AGENT_MANAGER_APPLY_MODE, 'dedicated');
  assert.ok(!dedicated.unset.includes('AGENT_MANAGER_APPLY_MODE'));
  for (const applyMode of ['IN-PLACE', 'Dedicated', ' dedicated', '']) {
    const e = poolEnvFor({ ...base, applyMode }, home);
    assert.ok(!('AGENT_MANAGER_APPLY_MODE' in e.set), `set for applyMode ${JSON.stringify(applyMode)}`);
    assert.ok(e.unset.includes('AGENT_MANAGER_APPLY_MODE'), `unset for applyMode ${JSON.stringify(applyMode)}`);
  }
  const none = poolEnvFor(base, home);
  assert.ok(!('AGENT_MANAGER_APPLY_MODE' in none.set));
  assert.ok(none.unset.includes('AGENT_MANAGER_APPLY_MODE'));
  assert.ok(poolEnvArgs({ ...base, applyMode: 'dedicated' }, home).includes('AGENT_MANAGER_APPLY_MODE=dedicated'));
  const inPlace = poolEnvFor({ ...base, applyMode: 'in-place' }, home);
  assert.equal(inPlace.set.AGENT_MANAGER_APPLY_MODE, 'in-place');
  assert.ok(!inPlace.unset.includes('AGENT_MANAGER_APPLY_MODE'));
  assert.ok(poolEnvArgs({ ...base, applyMode: 'in-place' }, home).includes('AGENT_MANAGER_APPLY_MODE=in-place'));
});

test('sharedInstancesDir follows the pipeline dir by default and is pinned by AGENT_MANAGER_INSTANCES_DIR', () => {
  delete process.env.AGENT_MANAGER_INSTANCES_DIR;
  assert.equal(sharedInstancesDir('/p/proj'), path.join('/p/proj', 'instances'));
  process.env.AGENT_MANAGER_INSTANCES_DIR = '/home/instances';
  try { assert.equal(sharedInstancesDir('/p/other'), '/home/instances'); } finally { delete process.env.AGENT_MANAGER_INSTANCES_DIR; }
  process.env.AGENT_MANAGER_INSTANCES_DIR = '   ';
  try { assert.equal(sharedInstancesDir('/p/proj'), path.join('/p/proj', 'instances')); } finally { delete process.env.AGENT_MANAGER_INSTANCES_DIR; }
});

test('a borrowed invocation keeps its lock/heartbeat dir in the HOME project: local-client resolves the pinned dir while project artifacts stay local', () => {
  const script = `
    process.env.AGENT_MANAGER_INSTANCES_DIR = '/home/proj/instances';
    const { sharedInstancesDir } = require('./src/instances-dir.js');
    const nextClaim = require('./src/next-claimable-task.js');
    console.log(JSON.stringify({ shared: sharedInstancesDir('/borrowed/pipeline'), hasClaim: typeof nextClaim.pickClaimableTasks }));
  `;
  const out = JSON.parse(execFileSync('node', ['-e', script], { cwd: path.join(__dirname, '..'), encoding: 'utf8' }));
  assert.equal(out.shared, '/home/proj/instances');
  assert.equal(out.hasClaim, 'function');
});

test('CLI: --list prints the pool as JSON, --env-args prints one env token per line, and an unknown project fails', () => {
  const fx = fixture([{ name: 'active' }, { name: 'a', pool: true, grepDirs: 'src' }]);
  const env = { ...process.env, AGENT_MANAGER_REPO_ROOT: fx.list[0].repoRoot, AGENT_MANAGER_PIPELINE_DIR: fx.list[0].pipelineDir, AGENT_MANAGER_POOL_STATE_PATH: fx.stateFile };
  const script = path.join(__dirname, 'pool-projects.js');
  // the CLI reads the real projects.json next to the package; point it at the fixture by copying the module beside it
  const dir = path.join(fx.root, 'pkg');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.copyFileSync(script, path.join(dir, 'src', 'pool-projects.js'));
  for (const f of ['hub-prerequisites.js', 'dependency-release.js', 'silent-noop.js']) fs.copyFileSync(path.join(__dirname, f), path.join(dir, 'src', f));   // pool-projects.js requires them
  fs.copyFileSync(path.join(__dirname, 'queue-cache.js'), path.join(dir, 'src', 'queue-cache.js'));   // and so does hasPremium's cache
  copyLib(dir);                                                                                          // queue-cache.js requires ./lib/shared-branch (and more may follow)
  fs.copyFileSync(fx.projectsPath, path.join(dir, 'projects.json'));
  const run = (...args) => execFileSync('node', [path.join(dir, 'src', 'pool-projects.js'), ...args], { env, encoding: 'utf8' });
  const list = JSON.parse(run('--list'));
  assert.deepEqual(list.map((p) => p.label), ['a']);
  const tokens = run('--env-args', 'a', '/home/instances').trim().split('\n');
  assert.ok(tokens.includes('AGENT_MANAGER_INSTANCES_DIR=/home/instances'));
  assert.ok(tokens.includes('AGENT_MANAGER_GREP_DIRS=src'));
  assert.throws(() => run('--env-args', 'nope'), /no pool project/);
  run('--mark', fx.list[1].pipelineDir);
  assert.ok(JSON.parse(fs.readFileSync(fx.stateFile, 'utf8')).lastBorrowedAt);
});

test('markEmpty puts a project on a backoff (excluded until it expires); markBorrowed clears it; includeBackedOff shows it anyway', () => {
  const { markEmpty } = require('./pool-projects.js');
  const fx = fixture([{ name: 'active' }, { name: 'a', pool: true }, { name: 'b', pool: true }]);
  const active = { repoRoot: fx.list[0].repoRoot, pipelineDir: fx.list[0].pipelineDir };
  const t0 = new Date('2026-09-20T10:00:00Z');
  const list = (now, extra = {}) => poolProjects({ projectsPath: fx.projectsPath, stateFile: fx.stateFile, active, now, ...extra }).map((p) => p.label);
  markEmpty(fx.list[1].pipelineDir, { now: t0, file: fx.stateFile, ttlMs: 5 * 60 * 1000 });
  assert.deepEqual(list(new Date(t0.getTime() + 60 * 1000)), ['b'], 'a is backed off');
  assert.deepEqual(list(new Date(t0.getTime() + 60 * 1000), { includeBackedOff: true }), ['a', 'b']);
  assert.deepEqual(list(new Date(t0.getTime() + 6 * 60 * 1000)), ['a', 'b'], 'the backoff expired');
  markEmpty(fx.list[1].pipelineDir, { now: t0, file: fx.stateFile, ttlMs: 5 * 60 * 1000 });
  markBorrowed(fx.list[1].pipelineDir, { now: new Date(t0.getTime() + 1000), file: fx.stateFile });
  assert.deepEqual(list(new Date(t0.getTime() + 60 * 1000)), ['b', 'a'], 'a borrow that did work clears the backoff (and moves it to the back)');
});

test('borrowing is tracked per role: a worker finding a project empty does not hide it from the reviewer, and orderings are independent', () => {
  const { markEmpty } = require('./pool-projects.js');
  const fx = fixture([{ name: 'active' }, { name: 'a', pool: true }, { name: 'b', pool: true }]);
  const active = { repoRoot: fx.list[0].repoRoot, pipelineDir: fx.list[0].pipelineDir };
  const t0 = new Date('2026-09-20T10:00:00Z');
  const list = (role) => poolProjects({ projectsPath: fx.projectsPath, stateFile: fx.stateFile, active, now: new Date(t0.getTime() + 1000), role }).map((p) => p.label);
  markEmpty(fx.list[1].pipelineDir, { now: t0, file: fx.stateFile, ttlMs: 300000, role: 'worker' });
  assert.deepEqual(list('worker'), ['b']);
  assert.deepEqual(list('reviewer'), ['a', 'b'], 'the reviewer still sees a');
  markBorrowed(fx.list[1].pipelineDir, { now: t0, file: fx.stateFile, role: 'reviewer' });
  assert.deepEqual(list('reviewer'), ['b', 'a']);
  assert.deepEqual(list('worker'), ['b'], 'the worker ordering/backoff is untouched by reviewer borrows');
});

// --- premium reach (2026-10-18): every registered project, premium work only -----------------------------------------------------------

const { registeredProjects, hasPremium, premiumTaskClaimable, dependencyReleased, premiumProjects, markPremiumBorrowed, markPremiumEmpty, premiumReachEnabled } = require('./pool-projects.js');

const writeTask = (pipelineDir, stage, name, task, compact = false) => {
  const dir = path.join(pipelineDir, 'queue', stage);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.json`), compact ? JSON.stringify(task) : JSON.stringify(task, null, 2));
};

test('registeredProjects includes non-pool projects with the same dedupe / active / missing-dir rules; poolProjects still needs pool:true', () => {
  const fx = fixture([
    { name: 'active', pool: true }, { name: 'a', pool: true }, { name: 'plain' }, { name: 'off', pool: false },
    { name: 'norepo', repo: false }, { name: 'noqueue', queue: false },
  ]);
  const dup = { ...fx.list[2], repoRoot: path.join(fx.root, 'plain-mirror-repo'), label: 'plain-dup' };
  fs.mkdirSync(dup.repoRoot);
  fs.writeFileSync(fx.projectsPath, JSON.stringify([...fx.list, dup]));
  const active = { repoRoot: fx.list[0].repoRoot, pipelineDir: fx.list[0].pipelineDir };
  assert.deepEqual(registeredProjects({ projectsPath: fx.projectsPath, active }).map((p) => p.label), ['a', 'plain', 'off']);
  assert.deepEqual(poolProjects({ projectsPath: fx.projectsPath, stateFile: fx.stateFile, active }).map((p) => p.label), ['a']);
  const plain = registeredProjects({ projectsPath: fx.projectsPath, active }).find((p) => p.label === 'plain');
  assert.deepEqual(Object.keys(plain).sort(), ['applyRepoRoot', 'domainsPath', 'grepDirs', 'label', 'pipelineDir', 'repoRoot']);
});

test('hasPremium looks only at the stages a role works from, and only at this lane\'s drafting dir', () => {
  const fx = fixture([{ name: 'p' }]);
  const pipe = fx.list[0].pipelineDir;
  const has = (role, lane) => hasPremium(pipe, { role, lane });
  assert.equal(has('worker', 'worker-a'), false, 'empty queue');
  writeTask(pipe, 'pending', 'plain', { id: 'plain', premiumPriority: false });
  writeTask(pipe, 'pending', 'nested', { id: 'nested', promptContext: { premiumPriority: true }, premiumPriority: 'true' });
  writeTask(pipe, 'blocked', 'stuck', { id: 'stuck', premiumPriority: true });
  fs.writeFileSync(path.join(pipe, 'queue', 'pending', 'partial.json'), '{"id":"partial","premiumPriority":tr');
  assert.equal(has('worker', 'worker-a'), false, 'premiumPriority:false, a nested or string flag, a corrupt file and a premium task in blocked/ do not count');
  writeTask(pipe, 'drafting/worker-b', 'theirs', { id: 'theirs', premiumPriority: true });
  assert.equal(has('worker', 'worker-a'), false, 'another lane\'s drafting dir is not this lane\'s');
  assert.equal(has('worker', 'worker-b'), true, 'the lane\'s own drafting dir counts');
  assert.equal(has('worker', '../x'), false, 'a malformed lane is ignored, not joined into a path');
  writeTask(pipe, 'derived', 'child', { id: 'child', premiumPriority: true });
  assert.equal(has('worker', 'worker-a'), true, 'derived/ counts for the worker');
  fs.rmSync(path.join(pipe, 'queue', 'derived', 'child.json'));
  writeTask(pipe, 'adhoc', 'waiting', { id: 'waiting', premiumPriority: true }, true);
  assert.equal(has('worker', 'worker-a'), true, 'adhoc/ counts for the worker (compact JSON too)');
  assert.equal(has('reviewer'), false);
  assert.equal(has('apply'), false);
  writeTask(pipe, 'review', 'r', { id: 'r', premiumPriority: true });
  writeTask(pipe, 'approved', 'ap', { id: 'ap', premiumPriority: true });
  assert.equal(has('reviewer'), true);
  assert.equal(has('apply'), true);
  assert.equal(has('worker-seed'), true, 'worker-seed sees the premium adhoc/ task');
  fs.rmSync(path.join(pipe, 'queue', 'adhoc', 'waiting.json'));
  writeTask(pipe, 'pending', 'queued', { id: 'queued', premiumPriority: true });
  assert.equal(has('worker', 'worker-a'), true, 'pending/ counts for the worker');
  assert.equal(has('worker-seed'), false, 'but worker-seed looks only at adhoc/ and derived/');
  writeTask(pipe, 'derived', 'child2', { id: 'child2', premiumPriority: true });
  assert.equal(has('worker-seed'), true, 'derived/ counts for worker-seed');
  assert.equal(has('nobody'), false, 'unknown role has no stages');
  assert.equal(hasPremium(path.join(fx.root, 'missing')), false, 'a missing pipeline dir is not an error');
});

test('premiumProjects: premium-holding registered projects only, least-recently-premium-borrowed first, per-lane backoff, kill switch, separate from idle borrowing', () => {
  const fx = fixture([{ name: 'active' }, { name: 'a', pool: true }, { name: 'b' }, { name: 'c' }]);
  const [act, a, b, c] = fx.list;
  const active = { repoRoot: act.repoRoot, pipelineDir: act.pipelineDir };
  writeTask(act.pipelineDir, 'pending', 'home', { id: 'home', premiumPriority: true });
  writeTask(a.pipelineDir, 'pending', 'pa', { id: 'pa', premiumPriority: true });
  writeTask(b.pipelineDir, 'adhoc', 'pb', { id: 'pb', premiumPriority: true });
  writeTask(c.pipelineDir, 'pending', 'pc', { id: 'pc' });
  const t0 = new Date('2026-10-18T09:00:00Z');
  const list = (lane = 'worker-x', now = new Date(t0.getTime() + 1000), role = 'worker') => premiumProjects({ projectsPath: fx.projectsPath, stateFile: fx.stateFile, active, role, lane, now }).map((p) => p.label);
  assert.deepEqual(list(), ['a', 'b'], 'the active project and the premium-free c are excluded');
  markPremiumBorrowed(a.pipelineDir, { lane: 'worker-x', now: t0, file: fx.stateFile, projectsPath: fx.projectsPath });
  assert.deepEqual(list(), ['b', 'a'], 'a borrow moves the project to the back');
  assert.deepEqual(list('worker-y'), ['a', 'b'], 'another lane has its own order');
  markPremiumEmpty(b.pipelineDir, { lane: 'worker-x', now: t0, file: fx.stateFile, ttlMs: 300000 });
  assert.deepEqual(list(), ['a'], 'b is backed off for worker-x');
  assert.deepEqual(list('worker-y'), ['a', 'b'], 'but not for worker-y');
  assert.deepEqual(list('worker-x', new Date(t0.getTime() + 301000)), ['b', 'a'], 'the backoff expires');
  const pooled = poolProjects({ projectsPath: fx.projectsPath, stateFile: fx.stateFile, active }).map((p) => p.label);
  assert.deepEqual(pooled, ['a'], 'idle borrowing still sees only the pool project and its order is untouched by premium borrows');
  const state = JSON.parse(fs.readFileSync(fx.stateFile, 'utf8'));
  assert.equal(state.lastBorrowedAt[fs.realpathSync(a.pipelineDir)], undefined, 'no idle-borrowing (worker) key was written');
  writeTask(a.pipelineDir, 'review', 'ra', { id: 'ra', premiumPriority: true });
  assert.deepEqual(list(null, undefined, 'reviewer'), ['a'], 'the reviewer role looks at review/');
  process.env.AGENT_MANAGER_PREMIUM_REACH = 'false';
  try {
    assert.equal(premiumReachEnabled(), false);
    assert.deepEqual(list(), []);
    assert.deepEqual(poolProjects({ projectsPath: fx.projectsPath, stateFile: fx.stateFile, active }).map((p) => p.label), ['a'], 'idle borrowing is not affected by the premium switch');
  } finally { delete process.env.AGENT_MANAGER_PREMIUM_REACH; }
});

test('CLI --premium-projects reviewer: with only AGENT_MANAGER_PIPELINE_DIR set, a draft claimed by a live owner in the HOME instances dir is not free; a dead owner leaves it free', () => {
  const fx = fixture([{ name: 'active' }, { name: 'plain', grepDirs: 'src' }]);
  const [act, plain] = fx.list;
  writeTask(plain.pipelineDir, 'review', 'r1', { id: 'r1', premiumPriority: true });
  const claim = path.join(act.pipelineDir, 'instances', 'review-claims', 'r1.json.d');
  fs.mkdirSync(claim, { recursive: true });
  const env = { ...process.env, AGENT_MANAGER_REPO_ROOT: act.repoRoot, AGENT_MANAGER_PIPELINE_DIR: act.pipelineDir, AGENT_MANAGER_POOL_STATE_PATH: fx.stateFile };
  delete env.AGENT_MANAGER_INSTANCES_DIR;
  delete env.AGENT_MANAGER_PREMIUM_REACH;
  const dir = path.join(fx.root, 'pkg');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  for (const f of ['pool-projects.js', 'pipeline-history.js', 'hub-prerequisites.js', 'queue-cache.js', 'dependency-release.js', 'silent-noop.js', 'review-unclaimed.js']) fs.copyFileSync(path.join(__dirname, f), path.join(dir, 'src', f));
  copyLib(dir);
  fs.copyFileSync(fx.projectsPath, path.join(dir, 'projects.json'));
  const cli = path.join(dir, 'src', 'pool-projects.js');
  const premium = () => execFileSync('node', [cli, '--premium-projects', 'reviewer'], { env, encoding: 'utf8' }).trim();
  const deadPid = require('child_process').spawnSync('node', ['-e', ''], { encoding: 'utf8' }).pid;
  fs.writeFileSync(path.join(claim, 'owner'), `${process.pid} live\n`);
  assert.equal(premium(), '', 'a live claim in the home instances dir takes the only premium draft');
  fs.writeFileSync(path.join(claim, 'owner'), `${deadPid} dead\n`);
  assert.equal(premium(), plain.pipelineDir, 'a dead owner leaves the draft free');
});

test('CLI: --env-args resolves a non-pool project, --has-premium exits 0/1, --premium-projects lists, --mark-premium writes one home history event', () => {
  const fx = fixture([{ name: 'active' }, { name: 'plain', grepDirs: 'src' }]);
  const [act, plain] = fx.list;
  writeTask(plain.pipelineDir, 'pending', 'p1', { id: 'p1', premiumPriority: true });
  const env = { ...process.env, AGENT_MANAGER_REPO_ROOT: act.repoRoot, AGENT_MANAGER_PIPELINE_DIR: act.pipelineDir, AGENT_MANAGER_POOL_STATE_PATH: fx.stateFile };
  delete env.AGENT_MANAGER_PREMIUM_REACH;
  const dir = path.join(fx.root, 'pkg');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  for (const f of ['pool-projects.js', 'pipeline-history.js', 'hub-prerequisites.js', 'queue-cache.js', 'dependency-release.js', 'silent-noop.js']) fs.copyFileSync(path.join(__dirname, f), path.join(dir, 'src', f));
  copyLib(dir);
  fs.copyFileSync(fx.projectsPath, path.join(dir, 'projects.json'));
  const cli = path.join(dir, 'src', 'pool-projects.js');
  const run = (...args) => execFileSync('node', [cli, ...args], { env, encoding: 'utf8' });
  const status = (...args) => spawnSyncStatus(cli, args, env);
  const tokens = run('--env-args', 'plain', '/home/instances').trim().split('\n');
  assert.ok(tokens.includes(`AGENT_MANAGER_PIPELINE_DIR=${plain.pipelineDir}`) && tokens.includes('AGENT_MANAGER_GREP_DIRS=src'));
  assert.throws(() => run('--env-args', 'nope'), /no pool project/);
  assert.equal(status('--has-premium', plain.pipelineDir, 'worker', 'worker-x'), 0);
  assert.equal(status('--has-premium', plain.pipelineDir, 'reviewer'), 1);
  assert.deepEqual(run('--premium-projects', 'worker', 'worker-x').trim().split('\n'), [plain.pipelineDir]);
  assert.equal(run('--premium-projects', 'reviewer').trim(), '');
  run('--mark-premium', plain.pipelineDir, 'worker', act.pipelineDir, 'worker-x');
  const log = path.join(act.pipelineDir, 'instances', 'pipeline-history.log');
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].type, 'premium-borrow');
  assert.equal(lines[0].role, 'worker');
  assert.equal(lines[0].lane, 'worker-x');
  assert.equal(lines[0].project, 'plain');
  assert.ok(!fs.existsSync(path.join(plain.pipelineDir, 'instances')), 'the event goes to the HOME project, not the borrowed one');
  assert.ok(JSON.parse(fs.readFileSync(fx.stateFile, 'utf8')).lastBorrowedAt[`premium-worker:worker-x|${fs.realpathSync(plain.pipelineDir)}`]);
});

function spawnSyncStatus(cli, args, env) {
  return require('child_process').spawnSync('node', [cli, ...args], { env, encoding: 'utf8' }).status;
}

// --- premium reach counts only premium tasks a lane could actually claim (2026-10-25) ---------------------------------------------------------------
// Six premium stacked hub children in the home adhoc/ were held by unmet dependsOn for 66-69 h, hasPremium counted them, every lane answered "home has
// premium work" and none borrowed another repo's premium task. hasPremium now mirrors the dependsOn / softDependsOn / prerequisiteHubs gates of adhoc/ and derived/.

const premiumFixture = () => {
  const fx = fixture([{ name: 'p' }]);
  const pipe = fx.list[0].pipelineDir;
  return { fx, pipe, counts: () => hasPremium(pipe, { role: 'worker', lane: 'worker-a' }) };
};

test('a premium adhoc task held by an unmet dependsOn does not count, whatever state its dependency is stuck in', () => {
  const { pipe, counts } = premiumFixture();
  writeTask(pipe, 'adhoc', 'child', { id: 'child', premiumPriority: true, dependsOn: ['dep'] });
  assert.equal(counts(), false, 'a dependency with no record at all is unreleased');
  for (const stage of ['needs-clarification', 'blocked', 'adhoc', 'pending', 'review', 'approved', 'drafting/worker-b']) {
    writeTask(pipe, stage, 'dep', { id: 'dep' });
    assert.equal(counts(), false, `a dependency still in ${stage} holds the task`);
    fs.rmSync(path.join(pipe, 'queue', stage, 'dep.json'));
  }
  writeTask(pipe, 'coordinating', 'dep', { id: 'dep', subTasks: [{ status: 'pending-merge' }] });
  assert.equal(counts(), false, 'a coordinating record without a stacked branch is not a built nested hub');
  writeTask(pipe, 'coordinating', 'dep', { id: 'dep', stacked: { branch: 'agent/x' }, subTasks: [{ status: 'done' }, { status: 'drafting' }] });
  assert.equal(counts(), false, 'a nested hub with one open piece is not built');
  writeTask(pipe, 'coordinating', 'dep', { id: 'dep', stacked: { branch: 'agent/x' }, subTasks: [] });
  assert.equal(counts(), false, 'a nested hub with no pieces is not built (fail closed)');
});

test('the same task counts once its dependency is released, by any of the signals the claim path accepts', () => {
  const { pipe, counts } = premiumFixture();
  writeTask(pipe, 'adhoc', 'child', { id: 'child', premiumPriority: true, dependsOn: ['dep'] });
  writeTask(pipe, 'done', 'dep', { id: 'dep', terminalDisposition: 'pending-merge' });
  assert.equal(counts(), false, 'a done record that is not merged, not stacked and not a no-code outcome is unreleased (fail closed, no git fallback)');
  const released = [
    ['mergedAt', { mergedAt: '2026-10-25T00:00:00Z' }],
    ['applied-direct', { terminalDisposition: 'applied-direct' }],
    ['a no-code disposition', { terminalDisposition: 'noop' }],
    ['a stacked branch', { stacked: { branch: 'agent/decompose-x', seq: 1, total: 3 } }],
  ];
  for (const [label, extra] of released) {
    writeTask(pipe, 'done', 'dep', { id: 'dep', ...extra });
    assert.equal(counts(), true, `released by ${label}`);
  }
  fs.rmSync(path.join(pipe, 'queue', 'done', 'dep.json'));
  writeTask(pipe, 'done/_archived_no_action', 'dep', { id: 'dep', mergedAt: '2026-10-25T00:00:00Z' });
  assert.equal(counts(), true, 'released from the archived-no-action dir too');
  fs.rmSync(path.join(pipe, 'queue', 'done', '_archived_no_action', 'dep.json'));
  writeTask(pipe, 'coordinating', 'dep', { id: 'dep', stacked: { branch: 'agent/x' }, subTasks: [{ status: 'pending-merge' }, { status: 'done' }, { status: 'noop' }] });
  assert.equal(counts(), true, 'released by a nested hub whose pieces are all finished');
});

test('dependsOn needs EVERY dependency released; blank entries block nothing; a non-array dependsOn is ignored', () => {
  const { pipe, counts } = premiumFixture();
  writeTask(pipe, 'done', 'a', { id: 'a', mergedAt: 'x' });
  writeTask(pipe, 'adhoc', 'child', { id: 'child', premiumPriority: true, dependsOn: ['a', 'b'] });
  assert.equal(counts(), false, 'one released and one missing dependency still holds the task');
  writeTask(pipe, 'done', 'b', { id: 'b', mergedAt: 'x' });
  assert.equal(counts(), true, 'all released');
  writeTask(pipe, 'adhoc', 'child', { id: 'child', premiumPriority: true, dependsOn: ['', '   ', null] });
  assert.equal(counts(), true, 'blank or malformed entries are released');
  writeTask(pipe, 'adhoc', 'child', { id: 'child', premiumPriority: true, dependsOn: 'not-an-array' });
  assert.equal(counts(), true, 'a malformed field falls back to counting the task, as before');
  assert.equal(dependencyReleased(pipe, 'a'), true);
  assert.equal(dependencyReleased(pipe, 'zzz'), false);
});

test('softDependsOn is released by any done record, and prerequisiteHubs holds while the hub is open', () => {
  const { pipe, counts } = premiumFixture();
  writeTask(pipe, 'adhoc', 'child', { id: 'child', premiumPriority: true, softDependsOn: ['s'] });
  assert.equal(counts(), false, 'no record');
  writeTask(pipe, 'pending', 's', { id: 's' });
  assert.equal(counts(), false, 'still pending');
  writeTask(pipe, 'done', 's', { id: 's' });
  assert.equal(counts(), true, 'reaching done/ at all releases a soft dependency');
  writeTask(pipe, 'adhoc', 'child', { id: 'child', premiumPriority: true, prerequisiteHubs: ['HUB0006'] });
  assert.equal(counts(), true, 'no open hub with that label');
  writeTask(pipe, 'coordinating', 'hub6', { id: 'hub6', hubLabel: 'HUB0006' });
  assert.equal(counts(), false, 'the prerequisite hub is still open');
  fs.rmSync(path.join(pipe, 'queue', 'coordinating', 'hub6.json'));
  assert.equal(counts(), true, 'the prerequisite hub merged');
});

test('the gates apply to adhoc/ and derived/ only; pending/, drafting/<lane>, review/ and approved/ keep counting on the flag alone', () => {
  const { pipe, fx } = premiumFixture();
  const gated = { premiumPriority: true, dependsOn: ['missing'] };
  const has = (role, lane) => hasPremium(pipe, { role, lane });
  writeTask(pipe, 'derived', 'd', { id: 'd', ...gated });
  assert.equal(has('worker', 'worker-a'), false, 'derived/ is gated too');
  assert.equal(has('worker-seed'), false, 'and worker-seed sees the same filter');
  writeTask(pipe, 'pending', 'pend', { id: 'pend', ...gated });
  assert.equal(has('worker', 'worker-a'), true, 'pending/ has no dependency gate in its claim path');
  fs.rmSync(path.join(pipe, 'queue', 'pending', 'pend.json'));
  writeTask(pipe, 'drafting/worker-a', 'mine', { id: 'mine', ...gated });
  assert.equal(has('worker', 'worker-a'), true, 'a resume of this lane\'s own drafting file always counts');
  writeTask(pipe, 'review', 'r', { id: 'r', ...gated });
  writeTask(pipe, 'approved', 'ap', { id: 'ap', ...gated });
  assert.equal(has('reviewer'), true);
  assert.equal(has('apply'), true);
  writeTask(pipe, 'adhoc', 'free', { id: 'free', premiumPriority: true });
  assert.equal(has('worker-seed'), true, 'a gate-free premium adhoc task still counts');
  assert.equal(premiumTaskClaimable(pipe, { dependsOn: ['missing'] }), false);
  assert.equal(premiumTaskClaimable(pipe, {}), true);
  assert.ok(fx.root);
});

test('premiumProjects: gated home premium tasks no longer hide other repos\' claimable premium work (the 2026-10-22 to 10-25 stall)', () => {
  const fx = fixture([{ name: 'home' }, { name: 'core', pool: true }, { name: 'gatedonly', pool: true }]);
  const [home, core, gatedonly] = fx.list;
  const active = { repoRoot: home.repoRoot, pipelineDir: home.pipelineDir };
  // the six real shapes in the home queue: premium stacked hub children whose dependency is stuck elsewhere
  const stuck = [['HUB0006-06', 'needs-clarification'], ['HUB0009-10', 'coordinating'], ['HUB0024-03', 'blocked']];
  for (const [dep, stage] of stuck) writeTask(home.pipelineDir, stage, dep, { id: dep });
  writeTask(home.pipelineDir, 'adhoc', 'HUB0006-07', { id: 'HUB0006-07', premiumPriority: true, stacked: { branch: 'agent/h', seq: 7, total: 7 }, dependsOn: ['HUB0006-06'] });
  writeTask(home.pipelineDir, 'adhoc', 'HUB0009-11', { id: 'HUB0009-11', premiumPriority: true, stacked: { branch: 'agent/h', seq: 11, total: 13 }, dependsOn: ['HUB0009-10'] });
  writeTask(home.pipelineDir, 'adhoc', 'HUB0009-12', { id: 'HUB0009-12', premiumPriority: true, stacked: { branch: 'agent/h', seq: 12, total: 13 }, dependsOn: ['HUB0009-11'] });
  writeTask(home.pipelineDir, 'adhoc', 'HUB0024-04', { id: 'HUB0024-04', premiumPriority: true, stacked: { branch: 'agent/i', seq: 4, total: 5 }, dependsOn: ['HUB0024-03'] });
  assert.equal(hasPremium(home.pipelineDir, { role: 'worker', lane: 'worker-3090' }), false, 'the home project holds no CLAIMABLE premium work, so it does not win the tie');
  writeTask(core.pipelineDir, 'pending', 'fix', { id: 'fix', premiumPriority: true });
  writeTask(gatedonly.pipelineDir, 'adhoc', 'waiting', { id: 'waiting', premiumPriority: true, dependsOn: ['nobody'] });
  const labels = premiumProjects({ role: 'worker', lane: 'worker-3090', projectsPath: fx.projectsPath, active, stateFile: fx.stateFile }).map((p) => p.label);
  assert.deepEqual(labels, ['core'], 'the foreign project with claimable premium work is reached; the one whose only premium task is gated is not');
  // and a CLAIMABLE home premium task still wins the tie
  writeTask(home.pipelineDir, 'done', 'HUB0024-03', { id: 'HUB0024-03', mergedAt: '2026-10-25T00:00:00Z' });
  fs.rmSync(path.join(home.pipelineDir, 'queue', 'blocked', 'HUB0024-03.json'));
  assert.equal(hasPremium(home.pipelineDir, { role: 'worker', lane: 'worker-3090' }), true, 'once HUB0024-04 is claimable the home project wins the tie again');
});

// --- hasPremium reads its stage directories through the RAM cache (queue-cache.js) ---------------------------------------------------------------

const withCacheEnv = (name, value, fn) => {
  const prev = process.env[name];
  process.env[name] = value;
  try { return fn(); } finally { if (prev === undefined) delete process.env[name]; else process.env[name] = prev; }
};

// Every directory under queue/ made an hour old: a directory untouched for a while is what lets the cache's fast path apply from the second call on
// (a freshly changed directory is always re-scanned).
const ageQueueDirs = (pipelineDir) => {
  const old = new Date(Date.now() - 3600 * 1000);
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) walk(path.join(dir, e.name));
    fs.utimesSync(dir, old, old);
  };
  walk(path.join(pipelineDir, 'queue'));
};

const askBoth = (pipe, role = 'worker', lane = 'worker-a') => [
  hasPremium(pipe, { role, lane }),
  withCacheEnv('AGENT_MANAGER_QUEUE_CACHE', 'false', () => hasPremium(pipe, { role, lane })),
  hasPremium(pipe, { role, lane }),
];

test('hasPremium gives the expected answer, with the cache on (cold and cached) and off, for each shape of queue', () => {
  const cases = [];
  const fresh = () => { const fx = fixture([{ name: 'p' }]); return fx.list[0].pipelineDir; };
  { const pipe = fresh(); cases.push(['an empty queue', pipe, false]); }
  { const pipe = fresh(); writeTask(pipe, 'pending', 'plain', { id: 'plain', premiumPriority: false }); cases.push(['only non-premium tasks', pipe, false]); }
  { const pipe = fresh(); writeTask(pipe, 'pending', 'hot', { id: 'hot', premiumPriority: true }); cases.push(['a premium task in pending', pipe, true]); }
  { const pipe = fresh(); writeTask(pipe, 'adhoc', 'held', { id: 'held', premiumPriority: true, dependsOn: ['missing-dep'] }); cases.push(['a premium adhoc task held by an unmet dependency', pipe, false]); }
  { const pipe = fresh(); fs.mkdirSync(path.join(pipe, 'queue', 'pending'), { recursive: true }); fs.writeFileSync(path.join(pipe, 'queue', 'pending', 'bad.json'), '{ not json'); cases.push(['a corrupt file only', pipe, false]); }
  { const pipe = fresh(); fs.mkdirSync(path.join(pipe, 'queue', 'pending'), { recursive: true }); fs.writeFileSync(path.join(pipe, 'queue', 'pending', 'bad.json'), '{ not json'); writeTask(pipe, 'pending', 'later', { id: 'later', premiumPriority: true }); cases.push(['a corrupt file next to a premium task', pipe, true]); }
  { const pipe = fresh(); writeTask(pipe, 'pending', 'str', { id: 'str', premiumPriority: 'true' }); cases.push(['a string flag', pipe, false]); }
  cases.push(['a pipeline directory that does not exist', path.join(os.tmpdir(), `no-such-pipeline-${process.pid}-${Date.now()}`), false]);
  for (const [label, pipe, want] of cases) assert.deepEqual(askBoth(pipe), [want, want, want], label);
});

test('a cached hasPremium call reads and stats no task file', (t) => {
  const fx = fixture([{ name: 'p' }]);
  const pipe = fx.list[0].pipelineDir;
  for (let i = 0; i < 25; i++) writeTask(pipe, 'pending', `plain-${i}`, { id: `plain-${i}`, premiumPriority: false });
  writeTask(pipe, 'adhoc', 'other', { id: 'other' });
  ageQueueDirs(pipe);
  assert.equal(hasPremium(pipe, { role: 'worker', lane: 'worker-a' }), false);
  const touched = [];
  const realRead = fs.readFileSync;
  const realStat = fs.statSync;
  t.mock.method(fs, 'readFileSync', function (p, ...rest) {
    if (String(p).startsWith(pipe) && String(p).endsWith('.json')) touched.push(`read ${path.basename(String(p))}`);
    return realRead.call(fs, p, ...rest);
  });
  t.mock.method(fs, 'statSync', function (p, ...rest) {
    if (String(p).startsWith(pipe) && String(p).endsWith('.json')) touched.push(`stat ${path.basename(String(p))}`);
    return realStat.call(fs, p, ...rest);
  });
  assert.equal(hasPremium(pipe, { role: 'worker', lane: 'worker-a' }), false);
  assert.deepEqual(touched, []);
});

test('a premium task added after a cached call is found by the next call, and found no more once it is gone', () => {
  const fx = fixture([{ name: 'p' }]);
  const pipe = fx.list[0].pipelineDir;
  writeTask(pipe, 'pending', 'plain', { id: 'plain' });
  ageQueueDirs(pipe);
  const counts = () => hasPremium(pipe, { role: 'worker', lane: 'worker-a' });
  assert.equal(counts(), false);
  assert.equal(counts(), false);
  writeTask(pipe, 'pending', 'late', { id: 'late', premiumPriority: true });
  assert.equal(counts(), true, 'added after the cache was filled');
  fs.rmSync(path.join(pipe, 'queue', 'pending', 'late.json'));
  assert.equal(counts(), false, 'removed again');
});

test('a task edited in place is re-read once its directory is re-validated', () => {
  const fx = fixture([{ name: 'p' }]);
  const pipe = fx.list[0].pipelineDir;
  writeTask(pipe, 'pending', 'edited', { id: 'edited', premiumPriority: false });
  ageQueueDirs(pipe);
  const counts = () => hasPremium(pipe, { role: 'worker', lane: 'worker-a' });
  assert.equal(counts(), false);
  writeTask(pipe, 'pending', 'edited', { id: 'edited', premiumPriority: true, note: 'made premium in place' });
  const bumped = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(pipe, 'queue', 'pending'), bumped, bumped);
  assert.equal(counts(), true);
});

test('the dependency gate is judged afresh on every call even while the premium task itself is served from the cache', () => {
  const { pipe, counts } = premiumFixture();
  writeTask(pipe, 'adhoc', 'child', { id: 'child', premiumPriority: true, dependsOn: ['dep'] });
  ageQueueDirs(pipe);
  assert.equal(counts(), false, 'its dependency has no record yet');
  assert.equal(counts(), false, 'still held, now from the cache');
  writeTask(pipe, 'done', 'dep', { id: 'dep', mergedAt: '2026-10-25T00:00:00Z' });
  assert.equal(counts(), true, 'the dependency was released without the adhoc/ directory or the task file changing');
});

test('if the cache layer itself breaks, hasPremium reads the stage directly and still answers correctly', (t) => {
  const fx = fixture([{ name: 'p' }]);
  const pipe = fx.list[0].pipelineDir;
  writeTask(pipe, 'pending', 'plain', { id: 'plain' });
  const counts = () => hasPremium(pipe, { role: 'worker', lane: 'worker-a' });
  t.mock.method(require('crypto'), 'createHash', () => { throw new Error('the cache layer cannot name its file'); });
  assert.equal(counts(), false);
  writeTask(pipe, 'pending', 'hot', { id: 'hot', premiumPriority: true });
  assert.equal(counts(), true, 'a premium task is still found when the cache layer throws');
  writeTask(pipe, 'adhoc', 'held', { id: 'held', premiumPriority: true, dependsOn: ['missing-dep'] });
  fs.rmSync(path.join(pipe, 'queue', 'pending', 'hot.json'));
  assert.equal(counts(), false, 'the dependency gate still applies on the direct path');
  assert.equal(hasPremium(path.join(os.tmpdir(), `no-such-pipeline-${process.pid}-${Date.now()}`), { role: 'worker' }), false);
});


// ---- stalled reviews: a record waiting in review/ with nobody reviewing it is made visible (2026-11-10) ----
const { stalledReviews, noteStalledReviews } = require('./pool-projects.js');
const HISTORY_FILE = path.join('instances', 'pipeline-history.log');

function stallWorld() {
  const fx = fixture([{ name: 'home' }, { name: 'other' }]);
  const home = fx.list[0].pipelineDir; const other = fx.list[1].pipelineDir;
  const put = (pipe, name, rec, ageMin) => {
    const dir = path.join(pipe, 'queue', 'review'); fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, name); fs.writeFileSync(f, JSON.stringify(rec));
    const t = new Date(Date.now() - ageMin * 60000); fs.utimesSync(f, t, t);
  };
  const claimDir = path.join(fx.root, 'claims'); fs.mkdirSync(claimDir, { recursive: true });
  const events = (pipe) => { try { return fs.readFileSync(path.join(pipe, HISTORY_FILE), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  return { ...fx, home, other, put, claimDir, events, stateFile: path.join(fx.root, 'stalled.json') };
}

test('stalledReviews lists records waiting 10+ minutes in the home and every registered project, flags premium, and skips young ones', () => {
  const w = stallWorld();
  w.put(w.other, 'old-premium.json', { premiumPriority: true }, 22);
  w.put(w.other, 'old-regular.json', { title: 'x' }, 15);
  w.put(w.other, 'young.json', { premiumPriority: true }, 3);
  w.put(w.home, 'home-old.json', {}, 40);
  const r = stalledReviews({ homePipelineDir: w.home, projectsPath: w.projectsPath, claimDir: w.claimDir });
  assert.deepEqual(r.map((x) => [x.label, x.file, x.premium]).sort(), [['home', 'home-old.json', false], ['other', 'old-premium.json', true], ['other', 'old-regular.json', false]]);
  assert.ok(r.every((x) => x.ageMs >= 10 * 60000));
});

test('stalledReviews skips a record a live reviewer has claimed but lists one whose claim owner is dead; a missing review dir or bad projects file never throws', () => {
  const w = stallWorld();
  w.put(w.other, 'claimed.json', {}, 30); w.put(w.other, 'abandoned.json', {}, 30);
  fs.mkdirSync(path.join(w.claimDir, 'claimed.json.d')); fs.writeFileSync(path.join(w.claimDir, 'claimed.json.d', 'owner'), `${process.pid} reviewer\n`);
  fs.mkdirSync(path.join(w.claimDir, 'abandoned.json.d')); fs.writeFileSync(path.join(w.claimDir, 'abandoned.json.d', 'owner'), '2147483646 reviewer\n');
  assert.deepEqual(stalledReviews({ projectsPath: w.projectsPath, claimDir: w.claimDir }).map((x) => x.file), ['abandoned.json']);
  assert.deepEqual(stalledReviews({ projectsPath: path.join(w.root, 'nope.json'), claimDir: w.claimDir }), []);
  fs.writeFileSync(path.join(w.root, 'bad.json'), 'not json');
  assert.deepEqual(stalledReviews({ projectsPath: path.join(w.root, 'bad.json') }), []);
});

test('noteStalledReviews writes ONE review-stalled event per stalled record on THAT record\'s project with the reason, then stays quiet for an hour', () => {
  const w = stallWorld();
  w.put(w.other, 'old-premium.json', { premiumPriority: true }, 22);
  w.put(w.home, 'home-old.json', {}, 40);
  const lines = [];
  const base = { homePipelineDir: w.home, projectsPath: w.projectsPath, claimDir: w.claimDir, stateFile: w.stateFile, log: (m) => lines.push(m) };
  const first = noteStalledReviews({ ...base, reason: 'host memory pressure (critical), so reviewers are yielding their ticks' });
  assert.equal(first.length, 2);
  const ev = w.events(w.other);
  assert.equal(ev.length, 1);
  assert.deepEqual([ev[0].type, ev[0].file, ev[0].premium, ev[0].project, ev[0].reason], ['review-stalled', 'old-premium.json', true, 'other', 'host memory pressure (critical), so reviewers are yielding their ticks']);
  assert.ok(ev[0].ageMinutes >= 22);
  assert.equal(w.events(w.home).length, 1);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\[review-stalled\] (other|home): .* has waited \d+ min for a review.*; reason: host memory pressure/);
  // the same records again within the hour: nothing new
  assert.equal(noteStalledReviews({ ...base, reason: 'again' }).length, 0);
  assert.equal(w.events(w.other).length, 1);
  // an hour later the same still-stalled record is noted again
  assert.equal(noteStalledReviews({ ...base, reason: 'later', now: new Date(Date.now() + 61 * 60000) }).length, 2);
  assert.equal(w.events(w.other).length, 2);
});

test('noteStalledReviews forgets a record that left review/, so a later stall of the same file is noted again; it never moves or edits a record', () => {
  const w = stallWorld();
  w.put(w.other, 'r.json', { premiumPriority: true }, 30);
  const before = fs.readFileSync(path.join(w.other, 'queue', 'review', 'r.json'), 'utf8');
  const base = { projectsPath: w.projectsPath, claimDir: w.claimDir, stateFile: w.stateFile, log: () => {} };
  assert.equal(noteStalledReviews({ ...base, reason: 'a' }).length, 1);
  assert.equal(fs.readFileSync(path.join(w.other, 'queue', 'review', 'r.json'), 'utf8'), before);
  fs.rmSync(path.join(w.other, 'queue', 'review', 'r.json'));
  assert.equal(noteStalledReviews({ ...base, reason: 'b' }).length, 0);
  w.put(w.other, 'r.json', { premiumPriority: true }, 30);
  assert.equal(noteStalledReviews({ ...base, reason: 'c' }).length, 1);
});

test('the stalled-review note is independent of the premium-reach kill switch, which still turns reach off', () => {
  const w = stallWorld();
  w.put(w.other, 'p.json', { premiumPriority: true }, 30);
  const saved = process.env.AGENT_MANAGER_PREMIUM_REACH;
  process.env.AGENT_MANAGER_PREMIUM_REACH = 'false';
  try {
    assert.equal(require('./pool-projects.js').premiumReachEnabled(), false);
    assert.equal(noteStalledReviews({ projectsPath: w.projectsPath, claimDir: w.claimDir, stateFile: w.stateFile, log: () => {}, reason: 'x' }).length, 1);
  } finally { if (saved === undefined) delete process.env.AGENT_MANAGER_PREMIUM_REACH; else process.env.AGENT_MANAGER_PREMIUM_REACH = saved; }
});

// ---- premium reviews under tight memory pressure (owner decision 2026-11-10; critical still yields) ----
const { premiumMayRunUnderPressure } = require('./pool-projects.js');

test('premiumMayRunUnderPressure: tight with a premium review waiting runs; tight without one yields; critical yields even with premium; ok is never changed', () => {
  assert.equal(premiumMayRunUnderPressure({ state: 'tight', hasPremiumReview: true, env: {} }), true);
  assert.equal(premiumMayRunUnderPressure({ state: 'tight', hasPremiumReview: false, env: {} }), false);
  assert.equal(premiumMayRunUnderPressure({ state: 'critical', hasPremiumReview: true, env: {} }), false);
  assert.equal(premiumMayRunUnderPressure({ state: 'critical', hasPremiumReview: false, env: {} }), false);
  // ok is not a pressure state: the shell never asks, and the function does not turn it into an override
  assert.equal(premiumMayRunUnderPressure({ state: 'ok', hasPremiumReview: true, env: {} }), false);
  assert.equal(premiumMayRunUnderPressure({ state: undefined, hasPremiumReview: true, env: {} }), false);
  assert.equal(premiumMayRunUnderPressure({ state: 'tight', hasPremiumReview: 'yes', env: {} }), false, 'only a real true counts');
});

test('premiumMayRunUnderPressure: AGENT_MANAGER_PREMIUM_REVIEW_UNDER_TIGHT=false restores the old answer (always yield); any other value keeps the new behaviour', () => {
  assert.equal(premiumMayRunUnderPressure({ state: 'tight', hasPremiumReview: true, env: { AGENT_MANAGER_PREMIUM_REVIEW_UNDER_TIGHT: 'false' } }), false);
  assert.equal(premiumMayRunUnderPressure({ state: 'tight', hasPremiumReview: true, env: { AGENT_MANAGER_PREMIUM_REVIEW_UNDER_TIGHT: 'FALSE' } }), false);
  assert.equal(premiumMayRunUnderPressure({ state: 'tight', hasPremiumReview: true, env: { AGENT_MANAGER_PREMIUM_REVIEW_UNDER_TIGHT: 'true' } }), true);
  assert.equal(premiumMayRunUnderPressure({ state: 'tight', hasPremiumReview: true, env: { AGENT_MANAGER_PREMIUM_REVIEW_UNDER_TIGHT: '' } }), true);
});

test('--premium-under-pressure: exit 0 only for tight with a premium review in the home review/ or another registered project; critical, no premium and the kill switch exit 1', () => {
  const w = stallWorld();
  const cli = path.join(__dirname, 'pool-projects.js');
  const env = (extra = {}) => ({ ...process.env, AGENT_MANAGER_PROJECTS_PATH: w.projectsPath, AGENT_MANAGER_POOL_STATE_PATH: w.stateFile, ...extra });
  const code = (state, e) => { try { execFileSync('node', [cli, '--premium-under-pressure', w.home, state], { env: env(e), stdio: 'pipe' }); return 0; } catch (err) { return err.status; } };
  assert.equal(code('tight'), 1, 'nothing waiting anywhere: yield');
  w.put(w.other, 'p.json', { id: 'p', premiumPriority: true, status: 'needs-review' }, 1);
  assert.equal(code('tight'), 0, 'a premium review waits in another registered project');
  assert.equal(code('critical'), 1, 'critical still yields');
  assert.equal(code('tight', { AGENT_MANAGER_PREMIUM_REVIEW_UNDER_TIGHT: 'false' }), 1, 'kill switch');
  w.put(w.home, 'h.json', { id: 'h', premiumPriority: true, status: 'needs-review' }, 1);
  assert.equal(code('tight'), 0, 'a premium review waits in the home review/');
});

test('review-runner.sh asks premiumMayRunUnderPressure before it yields, limits the tick to premium items and reviews one item per tick, and still yields otherwise', () => {
  const sh = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'review-runner.sh'), 'utf8');
  const guard = sh.indexOf('if mem_pressure_high; then');
  const ask = sh.indexOf('--premium-under-pressure "$PIPELINE_DIR" "$mem_state"');
  const yieldMsg = sh.indexOf('yielding this tick -- host RAM pressure');
  assert.ok(guard > 0 && ask > guard && yieldMsg > ask, 'the question is asked inside the pressure block, before the yield');
  assert.match(sh, /TICK_PREMIUM_ONLY=true; UNDER_PRESSURE=true/);
  assert.match(sh, /elif "\$TICK_PREMIUM_ONLY"; then ls -1tr/, 'the item list uses the per-tick premium-only flag');
  assert.equal((sh.match(/(^|[\s;])PREMIUM_ONLY=/gm) || []).length, 2, 'PREMIUM_ONLY is assigned only at the top of the script (false, then true for a borrowed child), never inside the loop, so the per-tick copy cannot carry a stale value');
  assert.match(sh, /tight memory pressure: reviewing premium item %s anyway/);
  assert.match(sh, /if "\$ONCE" \|\| "\$UNDER_PRESSURE"; then break; fi/, 'one item per tick under pressure');
  // the premium-only borrowed tick re-enters the same block, so it is allowed under tight pressure too; critical reaches the review code only through the node-draft exception (src/node-draft-pressure.test.js)
  assert.match(sh, /if "\$ONCE" && \[\[ "\$\{AGENT_MANAGER_PREMIUM_ONLY_TICK:-\}" == "true" \]\]; then PREMIUM_ONLY=true; fi/);
});

// ---- the once-per-hour stalled note is atomic across reviewer daemons (2026-11-10: two daemons ticking together wrote the same event twice) ----
test('two reviewer processes noting the same stalled record at the same moment write exactly ONE review-stalled event', async () => {
  const { execFile } = require('child_process');
  const poolFile = path.join(__dirname, 'pool-projects.js');
  const child = `
    const [t, poolFile, projectsPath, claimDir, stateFile, home] = process.argv.slice(1);
    const { noteStalledReviews } = require(poolFile);
    while (Date.now() < Number(t)) { /* start together */ }
    noteStalledReviews({ projectsPath, claimDir, stateFile, homePipelineDir: home, reason: 'race', log: () => {} });
  `;
  for (let trial = 0; trial < 4; trial++) {
    const w = stallWorld();
    w.put(w.other, 'p.json', { premiumPriority: true }, 30);
    const t = String(Date.now() + 700);
    const run = () => new Promise((resolve, reject) => execFile('node', ['-e', child, t, poolFile, w.projectsPath, w.claimDir, w.stateFile, w.home], { env: { ...process.env, AGENT_MANAGER_QUEUE_CACHE_DIR: CACHE_ROOT } }, (err) => (err ? reject(err) : resolve())));
    await Promise.all([run(), run()]);
    assert.equal(w.events(w.other).length, 1, `trial ${trial}: exactly one event for the one stalled record`);
  }
});

test('the stalled note keeps one claim per record: a fresh claim blocks a second note, a claim older than the hour is replaced once, and claims of records that left review/ are removed', () => {
  const w = stallWorld();
  w.put(w.other, 'a.json', { premiumPriority: true }, 30);
  w.put(w.other, 'b.json', {}, 30);
  const base = { projectsPath: w.projectsPath, claimDir: w.claimDir, stateFile: w.stateFile, log: () => {} };
  const claims = path.join(path.dirname(w.stateFile), 'stalled-reviews');
  assert.equal(noteStalledReviews({ ...base, reason: '1' }).length, 2);
  assert.equal(fs.readdirSync(claims).length, 2, 'one claim per stalled record');
  assert.equal(noteStalledReviews({ ...base, reason: '2', now: new Date(Date.now() + 59 * 60000) }).length, 0, 'a claim under an hour old blocks a second note');
  assert.equal(noteStalledReviews({ ...base, reason: '3', now: new Date(Date.now() + 61 * 60000) }).length, 2, 'older than the hour: replaced and noted again');
  assert.equal(fs.readdirSync(claims).length, 2, 'replacing leaves no stray directory behind');
  fs.rmSync(path.join(w.other, 'queue', 'review', 'b.json'));
  noteStalledReviews({ ...base, reason: '4', now: new Date(Date.now() + 62 * 60000) });
  assert.equal(fs.readdirSync(claims).length, 1, 'the claim of the record that left review/ is removed');
});

// Reviewer premium lookup skips a draft with a LIVE review claim in the home instances dir (src/review-unclaimed.js rule); a dead claim still counts.
const DEAD_PID = 2147483646;
function writeClaim(instancesDir, name, pid) {
  const d = path.join(instancesDir, 'review-claims', `${name}.d`);
  fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'owner'), `${pid} other-reviewer\n`);
}

test('reviewer hasPremium: a premium review with a live claim is not counted; no claim or a dead claim is', () => {
  const { hasPremium } = require('./pool-projects.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rev-claim-'));
  const pipe = path.join(root, 'pipe');
  const inst = path.join(root, 'instances');
  fs.mkdirSync(path.join(pipe, 'queue', 'review'), { recursive: true });
  fs.writeFileSync(path.join(pipe, 'queue', 'review', 'HUB1-01.json'), JSON.stringify({ premiumPriority: true }));
  try {
    assert.equal(hasPremium(pipe, { role: 'reviewer', instancesDir: inst }), true, 'no claim');
    writeClaim(inst, 'HUB1-01.json', process.pid);
    assert.equal(hasPremium(pipe, { role: 'reviewer', instancesDir: inst }), false, 'live claim');
    writeClaim(inst, 'HUB1-01.json', DEAD_PID);
    assert.equal(hasPremium(pipe, { role: 'reviewer', instancesDir: inst }), true, 'dead claim');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('reviewer hasPremium: one claimed and one unclaimed premium review in a project is true; both claimed is false', () => {
  const { hasPremium } = require('./pool-projects.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rev-mix-'));
  const pipe = path.join(root, 'pipe');
  const inst = path.join(root, 'instances');
  fs.mkdirSync(path.join(pipe, 'queue', 'review'), { recursive: true });
  for (const n of ['mix-a.json', 'mix-b.json']) fs.writeFileSync(path.join(pipe, 'queue', 'review', n), JSON.stringify({ premiumPriority: true }));
  try {
    writeClaim(inst, 'mix-a.json', process.pid);
    assert.equal(hasPremium(pipe, { role: 'reviewer', instancesDir: inst }), true, 'one unclaimed');
    writeClaim(inst, 'mix-b.json', process.pid);
    assert.equal(hasPremium(pipe, { role: 'reviewer', instancesDir: inst }), false, 'both claimed');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('reviewer premiumProjects leaves out a project whose only premium review is live-claimed, and lists one whose claim is dead', () => {
  const { premiumProjects } = require('./pool-projects.js');
  const fx = fixture([{ name: 'active' }, { name: 'live' }, { name: 'dead' }]);
  const active = { repoRoot: fx.list[0].repoRoot, pipelineDir: fx.list[0].pipelineDir };
  const inst = path.join(fx.root, 'instances');
  fs.mkdirSync(path.join(fx.list[1].pipelineDir, 'queue', 'review'), { recursive: true });
  fs.writeFileSync(path.join(fx.list[1].pipelineDir, 'queue', 'review', 'live-1.json'), JSON.stringify({ premiumPriority: true }));
  fs.mkdirSync(path.join(fx.list[2].pipelineDir, 'queue', 'review'), { recursive: true });
  fs.writeFileSync(path.join(fx.list[2].pipelineDir, 'queue', 'review', 'dead-1.json'), JSON.stringify({ premiumPriority: true }));
  writeClaim(inst, 'live-1.json', process.pid);
  writeClaim(inst, 'dead-1.json', DEAD_PID);
  const labels = premiumProjects({ role: 'reviewer', projectsPath: fx.projectsPath, stateFile: fx.stateFile, active, now: new Date(), instancesDir: inst }).map((p) => p.label);
  assert.deepEqual(labels, ['dead']);
});

test('worker hasPremium gives the same answer with and without a review claim directory', () => {
  const { hasPremium } = require('./pool-projects.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-claim-'));
  const pipe = path.join(root, 'pipe');
  const inst = path.join(root, 'instances');
  fs.mkdirSync(path.join(pipe, 'queue', 'pending'), { recursive: true });
  fs.writeFileSync(path.join(pipe, 'queue', 'pending', 'w-1.json'), JSON.stringify({ premiumPriority: true }));
  try {
    const without = hasPremium(pipe, { role: 'worker', instancesDir: inst });
    writeClaim(inst, 'w-1.json', process.pid);
    assert.equal(hasPremium(pipe, { role: 'worker', instancesDir: inst }), without);
    assert.equal(without, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
