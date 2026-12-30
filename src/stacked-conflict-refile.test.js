'use strict';
require('./test-tmp-cleanup');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

process.env.AGENT_MANAGER_INSTANCES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'scr-inst-'));
const { refile } = require('./stacked-conflict-refile.js');
const { dependencyReleased } = require('./dependency-release.js');

const REASON = 'prepareStackedBranch: rebase failed: conflicting paths: a.txt -- prepareStackedBranch: cherry-pick failed: conflicting paths: a.txt (old tip kept on agent/old-rescued-1)';
const MONTH = new Date().toISOString().slice(0, 7);

const put = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};

function setup({ record = {}, owner, store = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scr-'));
  const repo = path.join(root, 'repo');
  const P = path.join(root, 'P');
  fs.mkdirSync(repo);
  const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@invalid', ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  put(path.join(repo, 'a.txt'), 'base\n'); g('add', '.'); g('commit', '-qm', 'base');
  g('checkout', '-q', '-b', 'agent/old');
  put(path.join(repo, 'a.txt'), 'from the branch\n'); g('commit', '-qam', 'branch');
  g('checkout', '-q', 'main');
  put(path.join(repo, 'a.txt'), 'from main\n'); put(path.join(repo, 'later.txt'), 'only on main\n'); g('add', '.'); g('commit', '-qm', 'main moved');
  g('update-ref', 'refs/remotes/origin/main', 'main');
  g('update-ref', 'refs/remotes/origin/agent/old', 'agent/old');
  g('branch', 'agent/old-rescued-1', 'agent/old');
  put(path.join(P, 'task-domains.json'), { adhoc: {} });
  if (store !== null) put(path.join(P, 'queue', 'branch-verdicts.json'), store);
  if (owner) put(path.join(P, 'queue', 'done', 'old.json'), { id: 'old', ...owner });
  const file = path.join(P, 'queue', 'blocked', 'rep.json');
  put(file, {
    id: 'rep', title: 'Repair it', domain: 'adhoc', premiumPriority: true, premiumSetBy: 'operator-ui', featureSlug: 'feat', kind: 'friction', blocks: ['x'], severity: 'red',
    dependsOn: ['before'], stacked: { branch: 'agent/old', seq: 2, total: 2 },
    blockedReason: REASON, rawDiff: 'diff --git a/a.txt b/a.txt\n+repair line\n', promptContext: { rawText: 'Acceptance: the repair works.' }, history: [], ...record,
  });
  const run = (f = file) => refile({ pipelineDir: P, file: f, repoRoot: repo, domainsPath: path.join(P, 'task-domains.json') });
  const adhoc = () => { try { return fs.readdirSync(path.join(P, 'queue', 'adhoc')); } catch { return []; } };
  const made = () => JSON.parse(fs.readFileSync(path.join(P, 'queue', 'adhoc', adhoc()[0]), 'utf8'));
  return { root, P, repo, g, file, run, adhoc, made };
}

// Nothing filed, and the parked record is as it was.
function left(s, pattern) {
  const before = fs.readFileSync(s.file, 'utf8');
  let reason;
  try { const r = s.run(); assert.equal(r.action, 'skipped'); reason = r.reason; } catch (e) { reason = e.message; }
  assert.match(reason, pattern);
  assert.deepEqual(s.adhoc(), []);
  assert.equal(fs.readFileSync(s.file, 'utf8'), before);
}

const entry = (verdict, day, reason = 'why') => ({ verdict, source: 'chat', verifiedAt: `2026-12-${day}T00:00:00Z`, reasons: [reason] });
const stored = (...entries) => ({ 'agent/old': Object.fromEntries(entries.map((e, i) => [`sha${i}`, e])) });

test('the parked repair is filed again on main with the old diff, the repair, its text and its settings', () => {
  const s = setup();
  const r = s.run();
  assert.equal(r.action, 'filed', r.reason);
  const made = s.made();
  assert.equal(made.stacked, undefined);
  assert.ok(r.newId.startsWith('adhoc-redo-on-main-'), r.newId);
  assert.deepEqual(
    [made.premiumPriority, made.premiumSetBy, made.featureSlug, made.kind, made.blocks, made.severity, made.dependsOn, made.replaces],
    [true, 'operator-ui', 'feat', 'friction', ['x'], 'red', ['before'], ['rep']]);
  const text = made.promptContext.rawText;
  for (const part of ['+from the branch', '+repair line', 'Acceptance: the repair works.', 'conflict in: a.txt']) assert.ok(text.includes(part), part);
  assert.ok(!text.includes('only on main'), 'the diff is against the merge base, not the tip of main');
  assert.ok(!fs.existsSync(s.file));
  s.g('rev-parse', '--verify', 'agent/old');
});

test('dependents stay held until the rebuild merges, and a critical mark follows the link', () => {
  const s = setup();
  const r = s.run();
  assert.equal(dependencyReleased(s.P, 'rep'), false);
  put(path.join(s.P, 'queue', 'done', `${r.newId}.json`), { ...s.made(), mergedAt: new Date().toISOString() });
  assert.equal(dependencyReleased(s.P, 'rep'), true);
  const old = JSON.parse(fs.readFileSync(path.join(s.P, 'queue', 'done', '_archived', MONTH, 'rep.json'), 'utf8'));
  assert.equal(require('./critical-chain.js').replacedById(old), r.newId);
});

test('a discarded or held branch files nothing', () => {
  left(setup({ store: stored(entry('needs-work', '01'), entry('discard', '02')) }), /discard/);
  left(setup({ store: stored(entry('discard', '02'), entry('needs-work', '01')) }), /discard/);
  left(setup({ store: stored(entry('hold', '01'), entry('merge', '02')) }), /hold/);
  left(setup({ owner: { history: [{ stage: 'branch-verdict', at: '2026-12-01T00:00:00Z', detail: 'branch verdict: hold (chat) -- not wired' }] } }), /hold/);
  left(setup({ record: { history: [{ stage: 'branch-verdict', at: '2026-12-01T00:00:00Z', detail: 'branch verdict: discard (chat) -- duplicate' }] } }), /discard/);
  left(setup({ record: { promptContext: { rawText: 'HOLD AND SECOND READER. x' } } }), /hold/);
  left(setup({ owner: { promptContext: { rawText: 'HOLD AND SECOND READER. x' } } }), /hold/);
  const s = setup();
  put(path.join(s.P, 'queue', 'pending_verdicts', 'agent_old.json'), { verdict: 'discard', parkedAt: '2026-12-03T00:00:00Z' });
  left(s, /discard/);
});

test('needs-work is rebuilt with the newest verdict text', () => {
  const s = setup({ store: stored(entry('needs-work', '02', 'the switch is not connected'), entry('needs-work', '01', 'an older point')) });
  assert.equal(s.run().action, 'filed');
  const text = s.made().promptContext.rawText;
  assert.ok(text.includes('the switch is not connected'));
  assert.ok(!text.includes('an older point'));
});

test('a verdict store that cannot be read means nothing is done', () => {
  left(setup({ store: null }), /verdict store/);
  left(setup({ store: '{broken' }), /JSON/);
  left(setup({ store: '[]' }), /verdict store/);
});

test('a hub branch is left while another open piece uses it, and rebuilt for the last one', () => {
  for (const folder of ['pending', 'blocked', 'drafting/worker-1']) {
    const s = setup({ record: { parentHub: 'h' } });
    const branch = JSON.parse(fs.readFileSync(s.file, 'utf8')).stacked.branch;
    const dir = path.join(s.P, 'queue', folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'sibling.json'), JSON.stringify({ id: 'sibling', stacked: { branch } }));
    left(s, /another open piece uses the branch: sibling/);
  }
  const last = setup({ record: { parentHub: 'h' }, owner: { subTasks: [] } });
  assert.equal(last.run().action, 'filed');
});

test('only origin is read: a missing ref, an empty diff, a binary diff or a git failure files nothing', () => {
  const gone = setup();
  gone.g('update-ref', '-d', 'refs/remotes/origin/agent/old');
  left(gone, /origin branch/);
  const empty = setup();
  empty.g('update-ref', 'refs/remotes/origin/agent/old', 'main~1');
  left(empty, /origin branch/);
  const binary = setup();
  binary.g('checkout', '-q', 'agent/old');
  put(path.join(binary.repo, 'b.bin'), 'a\0b'); binary.g('add', '.'); binary.g('commit', '-qm', 'bin');
  binary.g('update-ref', 'refs/remotes/origin/agent/old', 'agent/old');
  left(binary, /origin branch/);
  const unrelated = setup();
  unrelated.g('update-ref', 'refs/remotes/origin/agent/old', unrelated.g('commit-tree', '-m', 'root', 'main^{tree}').trim());
  left(unrelated, /origin branch/);
});

test('a run that stopped after filing is finished, not filed again', () => {
  const s = setup();
  const blocker = path.join(s.P, 'queue', 'done', '_archived');
  put(blocker, 'x');
  assert.throws(() => s.run());
  assert.ok(fs.existsSync(s.file));
  fs.unlinkSync(blocker);
  const slot = path.join(s.P, 'queue', 'drafting', 'w1', s.adhoc()[0]);
  fs.mkdirSync(path.dirname(slot), { recursive: true });
  fs.renameSync(path.join(s.P, 'queue', 'adhoc', s.adhoc()[0]), slot);
  assert.equal(s.run().action, 'finished');
  assert.deepEqual(s.adhoc(), []);
  assert.ok(!fs.existsSync(s.file));
});

test('a withdrawn rebuild does not retire the record', () => {
  const s = setup();
  put(path.join(s.P, 'queue', 'done', '_archived_no_action', 'adhoc-redo-on-main-z.json'), { id: 'adhoc-redo-on-main-z', replaces: ['rep'] });
  left(s, /withdrawn/);
});

test('a second repair on the same branch is left, and so is a second conflict on a rebuild', () => {
  const s = setup();
  const copy = JSON.parse(fs.readFileSync(s.file, 'utf8'));
  s.run();
  const second = path.join(s.P, 'queue', 'blocked', 'rep2.json');
  put(second, { ...copy, id: 'rep2' });
  assert.match(s.run(second).reason, /already rebuilt/);
  assert.equal(s.adhoc().length, 1);
  assert.ok(fs.existsSync(second));
  left(setup({ owner: { title: 'Redo on main: Repair it' } }), /second conflict/);
});

test('a failed filing leaves the old record, and another failure is not touched', () => {
  left(setup({ record: { domain: 'nope' } }), /Invalid domain/);
  left(setup({ record: { blockedReason: 'tests failed' } }), /not a stacked conflict/);
  left(setup({ record: { stacked: undefined } }), /not a stacked conflict/);
});

test('a record parked in needs-clarification can be handed in', () => {
  const s = setup();
  const nc = path.join(s.P, 'queue', 'needs-clarification', 'rep.json');
  put(nc, fs.readFileSync(s.file, 'utf8'));
  fs.unlinkSync(s.file);
  assert.equal(s.run(nc).action, 'filed');
});

test('the hook line of apply-task.sh, run as written, rebuilds the record it names', () => {
  const s = setup();
  const lines = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-task.sh'), 'utf8').split('\n');
  const at = lines.findIndex((l) => l.includes('stacked-conflict-refile.js'));
  assert.ok(lines.slice(at - 4, at).some((l) => l.includes('move_task_file_locked "$task_id" "$file" "${BLOCKED_DIR}/')), 'right after the move to blocked/');
  const env = { ...process.env, REPO_DIR: path.join(__dirname, '..'), PIPELINE_DIR: s.P, BLOCKED_DIR: path.dirname(s.file), task_id: 'rep', AGENT_MANAGER_REPO_ROOT: s.repo };
  delete env.AGENT_MANAGER_DOMAINS_PATH;
  execFileSync('bash', ['-c', lines[at]], { env, stdio: 'pipe', timeout: 60000 });
  assert.equal(s.adhoc().length, 1);
  assert.ok(!fs.existsSync(s.file));
});
