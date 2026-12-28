'use strict';
require('./test-tmp-cleanup');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

process.env.AGENT_MANAGER_INSTANCES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'scr-inst-'));
const { refile, conflictPaths } = require('./stacked-conflict-refile.js');
const { dependencyReleased } = require('./dependency-release.js');

const REASON = 'prepareStackedBranch: rebase failed: conflicting paths: a.txt -- prepareStackedBranch: cherry-pick failed: conflicting paths: a.txt (old tip kept on agent/old-rescued-1)';

function setup({ record = {}, owner } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scr-'));
  const repo = path.join(root, 'repo');
  const P = path.join(root, 'P');
  fs.mkdirSync(repo);
  const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@invalid', ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n'); g('add', '.'); g('commit', '-qm', 'base');
  g('checkout', '-q', '-b', 'agent/old');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'from the branch\n'); g('commit', '-qam', 'branch');
  g('checkout', '-q', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'from main\n'); g('commit', '-qam', 'main moved');
  g('update-ref', 'refs/remotes/origin/main', 'main');
  g('update-ref', 'refs/remotes/origin/agent/old', 'agent/old');
  fs.mkdirSync(path.join(P, 'queue', 'blocked'), { recursive: true });
  fs.writeFileSync(path.join(P, 'task-domains.json'), JSON.stringify({ adhoc: {} }));
  if (owner) {
    fs.mkdirSync(path.join(P, 'queue', 'done'), { recursive: true });
    fs.writeFileSync(path.join(P, 'queue', 'done', 'old.json'), JSON.stringify({ id: 'old', ...owner }));
  }
  const file = path.join(P, 'queue', 'blocked', 'rep.json');
  fs.writeFileSync(file, JSON.stringify({
    id: 'rep', title: 'Repair it', domain: 'adhoc', premiumPriority: true, dependsOn: ['before'], stacked: { branch: 'agent/old', seq: 2, total: 2 },
    blockedReason: REASON, rawDiff: 'diff --git a/a.txt b/a.txt\n+repair line\n', promptContext: { rawText: 'Acceptance: the repair works.' }, history: [], ...record,
  }));
  const run = () => refile({ pipelineDir: P, file, repoRoot: repo, domainsPath: path.join(P, 'task-domains.json') });
  const read = (id) => JSON.parse(fs.readFileSync(path.join(P, 'queue', 'adhoc', `${id}.json`), 'utf8'));
  return { P, repo, file, run, read };
}

test('the parked repair is filed again on main with the old diff, the repair, its text and its settings', () => {
  const s = setup();
  const r = s.run();
  assert.equal(r.action, 'filed', r.reason);
  const made = s.read(r.newId);
  assert.equal(made.stacked, undefined);
  assert.ok(r.newId.startsWith('adhoc-redo-'), r.newId);
  assert.equal(made.premiumPriority, true);
  assert.deepEqual(made.dependsOn, ['before']);
  assert.deepEqual(made.replaces, ['rep']);
  const text = made.promptContext.rawText;
  for (const part of ['+from the branch', '+repair line', 'Acceptance: the repair works.', 'conflict in: a.txt']) assert.ok(text.includes(part), part);
  assert.ok(!text.includes('HOLD AND SECOND READER'));
  assert.ok(!fs.existsSync(s.file));
  execFileSync('git', ['-C', s.repo, 'rev-parse', '--verify', 'agent/old']);
});

test('a task that depends on the old one stays held until the rebuild merges', () => {
  const s = setup();
  const r = s.run();
  assert.equal(dependencyReleased(s.P, 'rep'), false);
  fs.mkdirSync(path.join(s.P, 'queue', 'done'), { recursive: true });
  fs.writeFileSync(path.join(s.P, 'queue', 'done', `${r.newId}.json`), JSON.stringify({ ...s.read(r.newId), mergedAt: new Date().toISOString() }));
  assert.equal(dependencyReleased(s.P, 'rep'), true);
});

test('the old record keeps a replaced-by link, which a critical mark follows', () => {
  const s = setup();
  const r = s.run();
  const month = new Date().toISOString().slice(0, 7);
  const old = JSON.parse(fs.readFileSync(path.join(s.P, 'queue', 'done', '_archived', month, 'rep.json'), 'utf8'));
  assert.equal(require('./critical-chain.js').replacedById(old), r.newId);
});

test('a hold or a needs-work verdict on the branch task is carried into the text', () => {
  const s = setup({ owner: { title: 'The first build', history: [{ stage: 'branch-verdict', at: '2026-12-28T00:00:00Z', detail: 'hold: the switch is not connected' }] } });
  const text = s.read(s.run().newId).promptContext.rawText;
  assert.ok(text.includes('HOLD AND SECOND READER'));
  assert.ok(text.includes('the switch is not connected'));
});

test('a second conflict on a rebuild files nothing, and one branch is rebuilt once', () => {
  const s = setup({ owner: { title: 'Redo on main: Repair it' } });
  assert.equal(s.run().action, 'skipped');
  assert.ok(fs.existsSync(s.file));
  const t = setup();
  const copy = fs.readFileSync(t.file);
  t.run();
  fs.writeFileSync(t.file, copy);
  assert.match(t.run().reason, /already rebuilt/);
  assert.equal(fs.readdirSync(path.join(t.P, 'queue', 'adhoc')).length, 1);
});

test('a failed filing leaves the old record unchanged', () => {
  const s = setup({ record: { domain: 'nope' } });
  const before = fs.readFileSync(s.file, 'utf8');
  assert.throws(() => s.run(), /Invalid domain/);
  assert.equal(fs.readFileSync(s.file, 'utf8'), before);
  const archive = path.join(s.P, 'queue', 'done', '_archived');
  assert.ok(!fs.existsSync(archive) || fs.readdirSync(archive).length === 0);
  const adhoc = path.join(s.P, 'queue', 'adhoc');
  assert.ok(!fs.existsSync(adhoc) || fs.readdirSync(adhoc).length === 0);
});

test('another failure, or a record that is not stacked, is left alone', () => {
  assert.equal(conflictPaths({ blockedReason: 'tests failed' }), null);
  const s = setup({ record: { stacked: undefined } });
  assert.equal(s.run().reason, 'not a stacked conflict');
  assert.ok(fs.existsSync(s.file));
});

test('apply-task.sh runs it on a record it has just put in blocked/', () => {
  const sh = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-task.sh'), 'utf8');
  const move = sh.indexOf('move_task_file_locked "$task_id" "$file" "${BLOCKED_DIR}/${task_id}.json"\n    printf \'[apply-task] %s: FAILED');
  assert.ok(move > 0 && sh.indexOf('stacked-conflict-refile.js" "$PIPELINE_DIR"', move) > move);
});

test('records parked before the hook are rebuilt once, also from needs-clarification with the reason only in history', () => {
  const s = setup({ record: { blockedReason: undefined, history: [{ stage: 'apply-failed', detail: REASON }] } });
  const nc = path.join(s.P, 'queue', 'needs-clarification');
  fs.mkdirSync(nc, { recursive: true });
  fs.renameSync(s.file, path.join(nc, 'rep.json'));
  const args = { pipelineDir: s.P, repoRoot: s.repo, domainsPath: path.join(s.P, 'task-domains.json') };
  const { backlog } = require('./stacked-conflict-refile.js');
  assert.deepEqual(backlog(args).map((r) => r.action), ['filed']);
  assert.ok(!fs.existsSync(path.join(nc, 'rep.json')));
  assert.deepEqual(backlog(args), []);
  assert.ok(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-task.sh'), 'utf8').includes('"$PIPELINE_DIR" --backlog'));
});

test('a record that failed for another reason since the conflict is not taken', () => {
  const s = setup({ record: { blockedReason: undefined, history: [{ stage: 'apply-failed', detail: REASON }, { stage: 'blocked', detail: 'tests failed' }] } });
  assert.deepEqual(require('./stacked-conflict-refile.js').backlog({ pipelineDir: s.P, repoRoot: s.repo, domainsPath: path.join(s.P, 'task-domains.json') }), []);
  assert.ok(fs.existsSync(s.file));
});

test('apply-task.sh takes a parked record even when nothing is approved', () => {
  const s = setup();
  fs.mkdirSync(path.join(s.P, 'queue', 'approved'), { recursive: true });
  const env = { ...process.env, HOME: path.dirname(s.P), AGENT_MANAGER_PIPELINE_DIR: s.P, AGENT_MANAGER_REPO_ROOT: s.repo, AGENT_MANAGER_DOMAINS_PATH: path.join(s.P, 'task-domains.json') };
  delete env.AGENT_MANAGER_LOCK_DIR;
  const out = execFileSync('bash', [path.join(__dirname, '..', 'scripts', 'apply-task.sh')], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
  assert.ok(!fs.existsSync(s.file), out);
  assert.equal(fs.readdirSync(path.join(s.P, 'queue', 'adhoc')).length, 1);
});
