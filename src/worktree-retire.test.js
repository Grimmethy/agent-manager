// worktree-retire.js on real temporary git repositories (never the real carry-work folders).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const { plan, retire, archiveOne, readHold, main, ARCHIVE_DIR } = require('./worktree-retire.js');

function tmp(name) { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `worktree-retire-${name}-`))); }

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

// A repo on branch main with one commit, plus a work folder holding its scratch worktrees. The base then moves on one commit,
// so a worktree made at the first commit is a strict ancestor of the base.
function world() {
  const repo = tmp('repo');
  const work = tmp('work');
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'first');
  const wt = (name, { at = 'main', branch = true } = {}) => {
    const dir = path.join(work, name);
    if (branch) git(repo, 'worktree', 'add', '-q', '-b', `scratch/${name}`, dir, at);
    else git(repo, 'worktree', 'add', '-q', '--detach', dir, at);
    return dir;
  };
  const advance = () => {
    fs.writeFileSync(path.join(repo, 'b.txt'), `b${Math.random()}\n`);
    git(repo, 'add', 'b.txt');
    git(repo, 'commit', '-q', '-m', 'second');
  };
  return { repo, work, wt, advance };
}

const none = [];
const find = (p, name) => p.entries.find((e) => path.basename(e.path) === name);

test('a finished clean worktree is retired: moved with a note, git forgets the path, branch and commits stay, nothing is deleted', () => {
  const w = world();
  const dir = w.wt('done');
  const head = git(dir, 'rev-parse', 'HEAD');
  w.advance();
  const r = retire(w.repo, { cwds: none, dryRun: false, now: new Date('2026-12-15T10:00:00Z') });
  assert.equal(r.retired.length, 1);
  assert.ok(!fs.existsSync(dir), 'old folder gone from its place');
  const moved = path.join(w.work, ARCHIVE_DIR, 'done');
  assert.ok(fs.existsSync(path.join(moved, 'a.txt')), 'the folder content moved intact');
  const note = fs.readFileSync(`${moved}.retired.txt`, 'utf8');
  assert.match(note, /retired: 2026-12-15T10:00:00.000Z/);
  assert.ok(note.includes(`from: ${dir}`));
  assert.ok(note.includes('branch: scratch/done'));
  assert.ok(note.includes(`merged sha: ${head}`));
  assert.match(note, /why: merged into main/);
  assert.ok(!git(w.repo, 'worktree', 'list', '--porcelain').includes(dir), 'git forgot the old path');
  assert.equal(git(w.repo, 'rev-parse', '--verify', 'scratch/done'), head, 'the branch is still there');
  assert.equal(r.pruned, true);
});

test('dry run lists what would retire and moves nothing', () => {
  const w = world();
  const dir = w.wt('done');
  w.advance();
  const r = retire(w.repo, { cwds: none, dryRun: true });
  assert.deepEqual(r.would.map((e) => path.basename(e.path)), ['done']);
  assert.equal(r.retired.length, 0);
  assert.ok(fs.existsSync(path.join(dir, 'a.txt')));
  assert.ok(!fs.existsSync(path.join(w.work, ARCHIVE_DIR)));
  assert.ok(git(w.repo, 'worktree', 'list', '--porcelain').includes(dir));
});

test('an untracked file, an uncommitted change or a merge in progress keeps the worktree, with the reason', () => {
  const w = world();
  const untracked = w.wt('untracked');
  const modified = w.wt('modified');
  const merging = w.wt('merging');
  w.advance();
  fs.writeFileSync(path.join(untracked, 'new.txt'), 'n');
  fs.writeFileSync(path.join(modified, 'a.txt'), 'changed\n');
  const gitDir = path.join(w.repo, '.git', 'worktrees', 'merging');
  fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), `${git(w.repo, 'rev-parse', 'main')}\n`);
  const p = plan(w.repo, { cwds: none });
  assert.match(find(p, 'untracked').reason, /not clean/);
  assert.match(find(p, 'modified').reason, /not clean/);
  assert.match(find(p, 'merging').reason, /in progress/);
  for (const n of ['untracked', 'modified', 'merging']) assert.equal(find(p, n).verdict, 'leave');
});

test('a commit that is not on the base keeps the worktree (a branch or a detached HEAD)', () => {
  const w = world();
  const onBranch = w.wt('onbranch');
  const detached = w.wt('detached', { branch: false });
  for (const d of [onBranch, detached]) {
    fs.writeFileSync(path.join(d, 'c.txt'), 'c');
    git(d, 'add', 'c.txt');
    git(d, 'commit', '-q', '-m', 'mine');
  }
  w.advance();
  const p = plan(w.repo, { cwds: none });
  assert.match(find(p, 'onbranch').reason, /not merged into main/);
  assert.match(find(p, 'detached').reason, /not merged into main/);
});

test('a locked worktree, one held by the owner (name or path) and one sitting on the base tip stay', () => {
  const w = world();
  const locked = w.wt('locked');
  const heldName = w.wt('heldname');
  const heldPath = w.wt('heldpath');
  git(w.repo, 'worktree', 'lock', locked);
  w.advance();
  const fresh = w.wt('fresh');           // made after the base moved: its HEAD is the base tip
  const p = plan(w.repo, { cwds: none, hold: ['heldname', heldPath] });
  assert.equal(find(p, 'locked').reason, 'locked');
  assert.match(find(p, 'heldname').reason, /held by the owner/);
  assert.match(find(p, 'heldpath').reason, /held by the owner/);
  assert.match(find(p, 'fresh').reason, /tip of main/);
  assert.ok(fs.existsSync(fresh));
});

test('a running process working in the folder (or a subfolder) keeps the worktree; the real /proc check sees it', async () => {
  const w = world();
  const busy = w.wt('busy');
  const sub = path.join(busy, 'sub');
  fs.mkdirSync(sub);                       // an empty folder is not an untracked file to git
  const idle = w.wt('idle');
  w.advance();
  const child = spawn('sleep', ['30'], { cwd: sub, stdio: 'ignore' });
  try {
    await new Promise((r) => setTimeout(r, 200));
    const p = plan(w.repo, {});            // default cwds = the real /proc scan
    assert.match(find(p, 'busy').reason, /running process/);
    assert.equal(find(p, 'idle').verdict, 'retire');
  } finally {
    child.kill();
  }
});

test('a worktree whose folder is already gone is left for git prune; the main checkout is never listed', () => {
  const w = world();
  const gone = w.wt('gone');
  w.advance();
  fs.renameSync(gone, `${gone}-elsewhere`);
  const p = plan(w.repo, { cwds: none });
  assert.match(find(p, 'gone').reason, /missing/);
  assert.ok(!p.entries.some((e) => e.path === w.repo));
});

test('two retirements with the same folder name do not overwrite each other', () => {
  const w = world();
  const a = w.wt('same');
  w.advance();
  retire(w.repo, { cwds: none, dryRun: false });
  const b = w.wt('same', { at: 'main~1', branch: false });
  const r = retire(w.repo, { cwds: none, dryRun: false });
  assert.equal(r.retired.length, 1);
  const names = fs.readdirSync(path.join(w.work, ARCHIVE_DIR)).sort();
  assert.deepEqual(names, ['same', 'same-2', 'same-2.retired.txt', 'same.retired.txt']);
  assert.ok(!fs.existsSync(a) && !fs.existsSync(b));
});

test('archiveOne refuses to overwrite an existing note', () => {
  const w = world();
  const d = w.wt('x');
  fs.mkdirSync(path.join(w.work, ARCHIVE_DIR));
  // the free name logic picks x-2 when x or x.retired.txt exists, so a note can only clash if it is made in between
  fs.writeFileSync(path.join(w.work, ARCHIVE_DIR, 'x.retired.txt'), 'old');
  const r = archiveOne({ path: d, branch: 'scratch/x', head: 'abc', reason: 'r' }, { base: 'main' });
  assert.ok(r.to.endsWith('x-2'));
  assert.equal(fs.readFileSync(path.join(w.work, ARCHIVE_DIR, 'x.retired.txt'), 'utf8'), 'old');
});

test('main(): --apply does nothing until the switch file exists, then moves folders and logs each retirement', () => {
  const w = world();
  const dir = w.wt('done');
  w.advance();
  const state = tmp('state');
  const env = { ...process.env, AGENT_MANAGER_WORKTREE_RETIRE_STATE_DIR: state };
  let text = '';
  main(['--apply', w.repo], env, (s) => { text += s; });
  assert.match(text, /not switched on/);
  assert.match(text, /would retire 1/);
  assert.ok(fs.existsSync(dir));
  fs.writeFileSync(path.join(state, 'enabled'), '');
  text = '';
  const res = main(['--apply', w.repo], env, (s) => { text += s; });
  assert.equal(res[0].retired.length, 1);
  assert.ok(!fs.existsSync(dir));
  const lines = fs.readFileSync(path.join(state, 'retired.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].branch, 'scratch/done');
  assert.equal(lines[0].from, dir);
});

test('main(): the default run is a dry run, the kill switch stops it, and the hold file is read', () => {
  const w = world();
  const dir = w.wt('done');
  const held = w.wt('held');
  w.advance();
  const state = tmp('state');
  fs.writeFileSync(path.join(state, 'hold.txt'), '# owner-held\nheld  # why\n');
  assert.deepEqual(readHold(path.join(state, 'hold.txt')), ['held']);
  const env = { ...process.env, AGENT_MANAGER_WORKTREE_RETIRE_STATE_DIR: state };
  let text = '';
  const res = main([w.repo], env, (s) => { text += s; });
  assert.equal(res[0].would.length, 1);
  assert.match(text, /would retire 1, left 1/);
  assert.ok(fs.existsSync(dir) && fs.existsSync(held));
  assert.deepEqual(main([w.repo], { ...env, AGENT_MANAGER_WORKTREE_RETIRE: 'off' }, () => {}), []);
});
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
