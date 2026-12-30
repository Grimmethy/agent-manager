require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// repo-upkeep.js on real temporary repositories.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const { assess, upkeep, commonGitDir, looseSample, stateDir, main } = require('./repo-upkeep.js');

const DAY = 24 * 60 * 60 * 1000;

function tmp(name) { return fs.mkdtempSync(path.join(os.tmpdir(), `repo-upkeep-${name}-`)); }

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function makeRepo() {
  const repo = tmp('repo');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'gc.auto', '1');           // "too many" is then two objects in the sampled bucket
  git(repo, 'config', 'gc.autoDetach', 'false');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'first');
  return repo;
}

// Blob contents whose object id starts with "17", the bucket git samples.
let serial = 0;
function sampledContent() {
  for (;;) {
    serial += 1;
    const body = `junk ${serial}\n`;
    if (crypto.createHash('sha1').update(`blob ${body.length}\0${body}`).digest('hex').startsWith('17')) return body;
  }
}
function writeBlob(repo, body = sampledContent()) {
  return execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: body, encoding: 'utf8' }).trim();
}
function has(repo, id) { return spawnSync('git', ['-C', repo, 'cat-file', '-e', id]).status === 0; }
function loosePath(repo, id) { return path.join(repo, '.git', 'objects', id.slice(0, 2), id.slice(2)); }
function age(file, days) { const t = new Date(Date.now() - days * DAY); fs.utimesSync(file, t, t); }
function stateEnv(extra = {}) { return { ...process.env, AGENT_MANAGER_REPO_UPKEEP_STATE_DIR: tmp('state'), AGENT_MANAGER_REPO_UPKEEP: '', ...extra }; }
function noReport() { throw new Error('report must not be called'); }

test('git gc --auto leaves unreachable loose objects; an upkeep run packs them and removes gc.log', () => {
  const repo = makeRepo();
  git(repo, 'config', 'gc.cruftPacks', 'false'); // the run asks for the cruft pack itself
  const junk = [writeBlob(repo), writeBlob(repo), writeBlob(repo)];
  git(repo, 'gc', '--auto', '-q');
  assert.equal(junk.filter((id) => fs.existsSync(loosePath(repo, id))).length, 3, 'the cause: auto gc does not pick them up');
  fs.writeFileSync(path.join(repo, '.git', 'gc.log'), 'warning: There are too many unreachable loose objects\n');
  const env = stateEnv();
  const results = upkeep({ repoRoots: [repo], env, report: noReport });
  assert.deepEqual(results.map((r) => r.outcome), ['cleaned']);
  assert.match(results[0].reason, /gc\.log blocks automatic gc; about 768 loose objects \(limit 1\)/);
  assert.equal(fs.existsSync(path.join(repo, '.git', 'gc.log')), false);
  assert.equal(looseSample(commonGitDir(repo)), 0);
  for (const id of junk) assert.equal(has(repo, id), true, 'younger than the expiry: kept in the cruft pack');
});

test('a run keeps everything a branch, worktree, index or stash needs, and expires only old unreachable objects', () => {
  const repo = makeRepo();
  const wt = path.join(tmp('wt'), 'w');
  git(repo, 'worktree', 'add', '-q', '--detach', wt);
  fs.writeFileSync(path.join(wt, 'committed.txt'), 'only the detached HEAD holds this\n');
  git(wt, 'add', 'committed.txt');
  git(wt, 'commit', '-q', '-m', 'detached work');
  const detached = git(wt, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(wt, 'staged.txt'), 'staged, not committed\n');
  git(wt, 'add', 'staged.txt');
  const staged = git(wt, 'rev-parse', ':staged.txt');
  fs.writeFileSync(path.join(wt, 'dirty.txt'), 'never added\n');
  // A stash from 200 days ago with a newer one on top: only the stash's reflog holds it.
  fs.writeFileSync(path.join(repo, 'a.txt'), 'old stashed change\n');
  const then = new Date(Date.now() - 200 * DAY).toISOString();
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'stash', '-q'], { env: { ...process.env, GIT_COMMITTER_DATE: then, GIT_AUTHOR_DATE: then } });
  const oldStash = git(repo, 'rev-parse', 'refs/stash');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'stashed change\n');
  git(repo, 'stash', '-q');
  const stash = git(repo, 'rev-parse', 'refs/stash');

  const recent = writeBlob(repo);
  const old = writeBlob(repo);
  age(loosePath(repo, old), 30);
  // Age the needed objects too: they must survive because they are referenced, not because they are young.
  for (const id of [detached, staged, oldStash, stash]) age(loosePath(repo, id), 200);

  const results = upkeep({ repoRoots: [repo], env: stateEnv(), report: noReport });
  assert.deepEqual(results.map((r) => r.outcome), ['cleaned']);
  for (const id of [detached, staged, oldStash, stash, recent]) assert.equal(has(repo, id), true, id);
  assert.equal(has(repo, old), false, 'older than git\'s two-week expiry and unreachable');
  assert.match(git(repo, 'worktree', 'list'), new RegExp(path.basename(path.dirname(wt))));
  assert.equal(fs.readFileSync(path.join(wt, 'dirty.txt'), 'utf8'), 'never added\n');
  assert.equal(git(wt, 'diff', '--cached', '--name-only'), 'staged.txt');
  assert.equal(git(repo, 'stash', 'list').split('\n').length, 2);
});

test('the limit is git\'s own estimate: at the limit nothing runs, one over it does', () => {
  const repo = makeRepo();
  git(repo, 'config', 'gc.auto', '512');         // ceil(512/256) = 2 sampled objects allowed
  const env = stateEnv();
  while (looseSample(commonGitDir(repo)) < 2) writeBlob(repo);
  assert.equal(assess(repo, { env }).need, false);
  writeBlob(repo);
  assert.equal(assess(repo, { env }).need, true);
});

test('gc.log alone is reason enough; a clean repository and a folder without git are left alone', () => {
  const repo = makeRepo();
  git(repo, 'config', 'gc.auto', '6700');
  const env = stateEnv();
  assert.equal(assess(repo, { env }).need, false);
  fs.writeFileSync(path.join(repo, '.git', 'gc.log'), 'x\n');
  assert.deepEqual({ need: assess(repo, { env }).need, reason: assess(repo, { env }).reason }, { need: true, reason: 'gc.log blocks automatic gc' });
  assert.equal(assess(tmp('plain'), { env }).need, false);
});

test('an owner setting is respected: gc.auto=0 switches upkeep off, an expiry of "now" leaves the repository alone', () => {
  for (const [key, value] of [['gc.auto', '0'], ['gc.pruneExpire', 'now'], ['gc.worktreePruneExpire', 'now']]) {
    const repo = makeRepo();
    git(repo, 'config', key, value);
    const id = writeBlob(repo);
    writeBlob(repo);
    fs.writeFileSync(path.join(repo, '.git', 'gc.log'), 'x\n');
    const results = upkeep({ repoRoots: [repo], env: stateEnv(), report: noReport, gc: () => assert.fail(`ran despite ${key}=${value}`) });
    assert.deepEqual(results, []);
    assert.equal(has(repo, id), true);
  }
});

test('a linked worktree registered as a project is the same repository, run once', () => {
  const repo = makeRepo();
  const wt = path.join(tmp('wt'), 'w');
  git(repo, 'worktree', 'add', '-q', '--detach', wt);
  assert.equal(commonGitDir(wt), commonGitDir(repo));
  writeBlob(repo);
  writeBlob(repo);
  let runs = 0;
  upkeep({ repoRoots: [wt, repo], env: stateEnv(), report: () => {}, gc: () => { runs += 1; return { ok: false, busy: false, output: 'no' }; }, dryRun: false });
  assert.equal(runs, 1);
  assert.equal(upkeep({ repoRoots: [wt, repo], env: stateEnv(), dryRun: true }).length, 1, 'listed once');
});

test('a failed run is reported once and retried only after git\'s own one-day wait; a later success clears it', () => {
  const repo = makeRepo();
  writeBlob(repo);
  writeBlob(repo);
  const env = stateEnv();
  const reports = [];
  let runs = 0;
  const bad = () => { runs += 1; return { ok: false, busy: false, output: 'fatal: bad object' }; };
  const run = (now, gc) => upkeep({ repoRoots: [repo], env, now, gc, report: (root, detail) => reports.push([root, detail]) }).map((r) => r.outcome);
  assert.deepEqual(run(1000, bad), ['failed']);
  assert.deepEqual(run(1000 + DAY - 1, bad), []);
  assert.equal(runs, 1);
  assert.deepEqual(run(1000 + DAY, bad), ['failed']);
  assert.equal(runs, 2);
  assert.deepEqual(reports, [[repo, 'fatal: bad object']]);
  assert.deepEqual(run(1000 + 3 * DAY, undefined), ['cleaned']);
  const state = JSON.parse(fs.readFileSync(path.join(stateDir(env), 'state.json'), 'utf8'));
  assert.equal(state[commonGitDir(repo)].failedAt, undefined);
});

test('a run that succeeds and changes nothing counts as failed; a gc already running does not', () => {
  const repo = makeRepo();
  writeBlob(repo);
  writeBlob(repo);
  const reports = [];
  const report = (root, detail) => reports.push(detail);
  assert.deepEqual(upkeep({ repoRoots: [repo], env: stateEnv(), report, gc: () => ({ ok: false, busy: true, output: 'fatal: gc is already running' }) }).map((r) => r.outcome), ['busy']);
  assert.equal(reports.length, 0);
  assert.deepEqual(upkeep({ repoRoots: [repo], env: stateEnv(), report, gc: () => ({ ok: true, busy: false, output: '' }) }).map((r) => r.outcome), ['failed']);
  assert.match(reports[0], /Still needed after the run/);
});

test('a real "gc is already running" answer is read as busy', () => {
  const repo = makeRepo();
  writeBlob(repo);
  writeBlob(repo);
  fs.writeFileSync(path.join(repo, '.git', 'gc.pid'), `${process.pid} ${os.hostname()}`);
  const results = upkeep({ repoRoots: [repo], env: stateEnv(), report: noReport });
  assert.deepEqual(results.map((r) => r.outcome), ['busy']);
});

test('a real failing gc files one side finding in the pipeline inbox', () => {
  const repo = makeRepo();
  writeBlob(repo);
  writeBlob(repo);
  fs.writeFileSync(path.join(repo, '.git', 'refs', 'heads', 'broken'), `${'1'.repeat(40)}\n`);
  const env = stateEnv({ AGENT_MANAGER_PIPELINE_DIR: tmp('pipe') });
  assert.deepEqual(upkeep({ repoRoots: [repo], env }).map((r) => r.outcome), ['failed']);
  const inbox = path.join(env.AGENT_MANAGER_PIPELINE_DIR, 'queue', 'side-findings-inbox');
  const files = fs.readdirSync(inbox);
  assert.equal(files.length, 1);
  const finding = JSON.parse(fs.readFileSync(path.join(inbox, files[0]), 'utf8'));
  assert.match(finding.title, /Repository upkeep failed/);
  assert.equal(finding.repoRoot, repo);
  assert.equal(finding.source, 'repo-upkeep');
});

test('a GIT_DIR inherited from the caller cannot point a run at another repository', () => {
  const repo = makeRepo();
  const other = makeRepo();
  writeBlob(repo);
  writeBlob(repo);
  const env = stateEnv({ GIT_DIR: path.join(other, '.git') });
  assert.deepEqual(upkeep({ repoRoots: [repo], env, report: noReport }).map((r) => r.outcome), ['cleaned']);
  assert.equal(looseSample(commonGitDir(repo)), 0);
});

test('main: nothing without the owner\'s switch, a dry run changes nothing, the kill switch wins, and the switch turns it on', () => {
  const repo = makeRepo();
  writeBlob(repo);
  writeBlob(repo);
  const registry = path.join(tmp('reg'), 'projects.json');
  fs.writeFileSync(registry, JSON.stringify([{ repoRoot: repo }]));
  const env = stateEnv({ AGENT_MANAGER_PROJECTS_REGISTRY_PATH: registry, AGENT_MANAGER_REPO_ROOT: '' });
  assert.deepEqual(main([], env), []);
  assert.equal(looseSample(commonGitDir(repo)), 2);
  assert.deepEqual(main(['--dry-run'], env).map((r) => r.outcome), ['would-run']);
  assert.equal(looseSample(commonGitDir(repo)), 2);
  fs.writeFileSync(path.join(stateDir(env), 'enabled'), '');
  assert.deepEqual(main([], { ...env, AGENT_MANAGER_REPO_UPKEEP: 'off' }), []);
  assert.deepEqual(main([], env).map((r) => r.outcome), ['cleaned']);
  assert.equal(looseSample(commonGitDir(repo)), 0);
});

test('queue-watcher.sh starts it detached and single-instance each tick', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'queue-watcher.sh'), 'utf8');
  assert.match(text, /^REPO_UPKEEP_LOCK="\$\{PID_DIR\}\/repo-upkeep\.lock"$/m);
  assert.match(text, /^\s*start_singleton_bg "\$REPO_UPKEEP_LOCK" "\$\{HOME_LOGS\}\/repo-upkeep\.log" node "\$\{PACKAGE_SRC_DIR\}\/repo-upkeep\.js"$/m);
});
