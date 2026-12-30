'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const queueEvents = require('./queue-events.js');
const { onBranchMerged, catchUp, mode, offendersFromProblems, STATE_FILE, LOG_FILE } = require('./size-refactor-on-merge.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'size-on-merge-'));
const merged = (dir, branch = 'agent/x') => queueEvents.append(dir, { type: 'branch_merged', branch, taskId: 't1' });
const state = (dir) => JSON.parse(fs.readFileSync(path.join(dir, STATE_FILE), 'utf8'));

// A fake world: HEAD sha, the files each diff range reports, which files are over their cap, and a filer that records its calls.
function world({ head = 'sha-2', diffs = {}, over = {} } = {}) {
  const calls = { git: [], scanOnly: [], filer: [] };
  const git = (_repo, args) => {
    calls.git.push(args.join(' '));
    if (args[0] === 'rev-parse') return { out: `${w.head}\n` };
    if (args[0] === 'diff') { const key = `${args[3]}..${args[4]}`; return key in w.diffs ? { out: w.diffs[key].join('\n') + '\n' } : { error: `bad range ${key}` }; }
    return { error: 'unexpected git call' };
  };
  const deps = {
    scan: (_root, _limits, only) => { calls.scanOnly.push(only); const files = {}; for (const f of (only || Object.keys(w.over))) if (w.over[f]) files[f] = w.over[f]; return { files, functions: {} }; },
    check: (current) => Object.entries(current.files).map(([f, n]) => `file ${f} grew to ${n} lines (cap 400)`),
    readAllowlist: () => ({}),
    filer: async (args) => { calls.filer.push(args); return { filed: Object.keys(args.offenders.files).slice(0, args.maxNew).map((file) => ({ file, title: `refactor ${file}` })), skippedOpen: [], deferred: [], errors: [] }; },
  };
  const w = { head, diffs, over, calls, git, deps };
  return w;
}

test('mode: off, on, and dry-run for anything else', () => {
  assert.deepEqual(['off', 'ON', ' on ', '', undefined, 'yes', 'dry-run'].map((v) => mode({ AGENT_MANAGER_SIZE_REFACTOR: v })), ['off', 'on', 'on', 'dry-run', 'dry-run', 'dry-run', 'dry-run']);
});

test('offendersFromProblems reads the check lines and skips what it cannot read', () => {
  assert.deepEqual(offendersFromProblems(['file src/a.js grew to 900 lines (cap 800)', 'function src/b.js::run has 130 lines and is not on the allowlist', 'something else', 'file src/c.js has 500 lines and is not on the allowlist']),
    { files: { 'src/a.js': 900, 'src/c.js': 500 }, functions: { 'src/b.js::run': 130 } });
  assert.deepEqual(offendersFromProblems(null), { files: {}, functions: {} });
});

test('no merge event: idle, and git is never called', async () => {
  const dir = tmp();
  const w = world();
  assert.deepEqual(await onBranchMerged('/repo', { pipelineDir: dir, env: {}, git: w.git, deps: w.deps }), { action: 'idle' });
  queueEvents.append(dir, { type: 'verdict_recorded', branch: 'agent/x', verdict: 'merge' });
  assert.equal((await onBranchMerged('/repo', { pipelineDir: dir, env: {}, git: w.git, deps: w.deps })).action, 'idle');
  assert.deepEqual(w.calls.git, []);
  assert.equal(fs.existsSync(path.join(dir, STATE_FILE)), false);
});

test('mode off does nothing, not even a drain: the event is still there when the mode is turned on', async () => {
  const dir = tmp();
  merged(dir);
  const w = world({ diffs: { 'HEAD^1..HEAD': ['src/big.js'] }, over: { 'src/big.js': 900 } });
  assert.deepEqual(await onBranchMerged('/repo', { pipelineDir: dir, env: { AGENT_MANAGER_SIZE_REFACTOR: 'off' }, git: w.git, deps: w.deps }), { action: 'skipped', reason: 'mode-off' });
  assert.deepEqual([w.calls.git, w.calls.filer], [[], []]);
  const r = await onBranchMerged('/repo', { pipelineDir: dir, env: { AGENT_MANAGER_SIZE_REFACTOR: 'on' }, git: w.git, deps: w.deps });
  assert.equal(r.action, 'filed');
});

test('default mode is dry-run: only the changed files are measured, nothing is filed for real, and the would-file list is recorded', async () => {
  const dir = tmp();
  merged(dir);
  const w = world({ diffs: { 'HEAD^1..HEAD': ['src/big.js', 'src/small.js', 'README.md'] }, over: { 'src/big.js': 900, 'src/other-big.js': 2000 } });
  const r = await onBranchMerged('/repo', { pipelineDir: dir, env: {}, git: w.git, deps: w.deps });
  assert.equal(r.action, 'dry-run');
  assert.deepEqual(w.calls.scanOnly, [['src/big.js', 'src/small.js', 'README.md']], 'the rest of the repository is not scanned');
  assert.equal(w.calls.filer.length, 1);
  assert.equal(w.calls.filer[0].dryRun, true);
  assert.deepEqual(w.calls.filer[0].offenders, { files: { 'src/big.js': 900 }, functions: {} });
  assert.deepEqual([r.wouldFile, r.filed, r.scanned, r.offenders], [['src/big.js'], undefined, 3, 1]);
  const s = state(dir);
  assert.equal(s.lastSha, 'sha-2');
  assert.deepEqual(s.last.wouldFile, ['src/big.js']);
  assert.equal(fs.readFileSync(path.join(dir, LOG_FILE), 'utf8').trim().split('\n').length, 1);
});

test('mode on files through the filer; the next event scans only what changed since the commit seen last; an event with nothing over a cap files nothing', async () => {
  const dir = tmp();
  const env = { AGENT_MANAGER_SIZE_REFACTOR: 'on' };
  merged(dir);
  const w = world({ head: 'sha-2', diffs: { 'HEAD^1..HEAD': ['src/big.js'], 'sha-2..sha-3': ['src/fine.js'], 'sha-3..sha-4': ['src/big2.js'] }, over: { 'src/big.js': 900, 'src/big2.js': 950 } });
  let r = await onBranchMerged('/repo', { pipelineDir: dir, env, git: w.git, deps: w.deps });
  assert.deepEqual([r.action, r.filed, w.calls.filer[0].dryRun], ['filed', ['src/big.js'], false]);
  merged(dir, 'agent/y'); w.head = 'sha-3';
  r = await onBranchMerged('/repo', { pipelineDir: dir, env, git: w.git, deps: w.deps });
  assert.deepEqual([r.action, r.scanned, r.offenders, w.calls.filer.length], ['none', 1, 0, 1]);
  merged(dir, 'agent/z'); merged(dir, 'agent/zz'); w.head = 'sha-4';
  r = await onBranchMerged('/repo', { pipelineDir: dir, env, git: w.git, deps: w.deps });
  assert.deepEqual([r.filed, w.calls.filer.length], [['src/big2.js'], 2], 'two events since the last run are one scan of the range');
  assert.equal(w.calls.git.filter((c) => c.startsWith('diff')).pop(), 'diff --name-only --diff-filter=ACMR sha-3 sha-4');
  assert.equal(state(dir).lastSha, 'sha-4');
  assert.equal((await onBranchMerged('/repo', { pipelineDir: dir, env, git: w.git, deps: w.deps })).action, 'idle', 'the events were consumed');
});

test('a merge event with an unchanged head scans nothing; a git failure is returned and the event is kept for the next run', async () => {
  const dir = tmp();
  merged(dir);
  const w = world({ head: 'sha-2', diffs: { 'HEAD^1..HEAD': [] } });
  await onBranchMerged('/repo', { pipelineDir: dir, env: {}, git: w.git, deps: w.deps });
  merged(dir);
  const r = await onBranchMerged('/repo', { pipelineDir: dir, env: {}, git: w.git, deps: w.deps });
  assert.deepEqual([r.action, r.scanned], ['none', 0]);
  assert.equal(w.calls.git.filter((c) => c.startsWith('diff')).length, 1, 'no second diff for the same head');
  merged(dir); w.head = 'sha-9';                                   // no diff known for sha-2..sha-9 -> git error
  const bad = await onBranchMerged('/repo', { pipelineDir: dir, env: {}, git: w.git, deps: w.deps });
  assert.equal(bad.action, 'error');
  assert.equal(state(dir).lastSha, 'sha-2', 'the state is not advanced');
  w.diffs['sha-2..sha-9'] = ['src/a.js'];
  assert.equal((await onBranchMerged('/repo', { pipelineDir: dir, env: {}, git: w.git, deps: w.deps })).action, 'none', 'the kept event is handled on the next run');
});

test('catch-up scans the whole repository, is a dry run unless apply is set, and honours max-new', async () => {
  const w = world({ over: { 'a.js': 900, 'b.js': 901, 'c.js': 902 } });
  let r = await catchUp('/repo', { pipelineDir: tmp(), deps: w.deps, maxNew: 2 });
  assert.deepEqual([r.offenders, r.dryRun, r.filed.length, w.calls.filer[0].dryRun, w.calls.filer[0].maxNew, w.calls.scanOnly[0]], [3, true, 2, true, 2, undefined]);
  r = await catchUp('/repo', { pipelineDir: tmp(), deps: w.deps, apply: true });
  assert.deepEqual([r.dryRun, w.calls.filer[1].dryRun, w.calls.filer[1].maxNew], [false, false, 5]);
});

test('the readmit sweep calls this consumer where main moved', () => {
  const src = fs.readFileSync(path.join(__dirname, 'branch-conflict-readmit-sweep.js'), 'utf8');
  const i = src.indexOf('if (mergeEvent) {');
  assert.ok(i > 0);
  assert.match(src.slice(i, i + 1100), /require\('\.\/size-refactor-on-merge'\)\.onBranchMerged\(repoRoot, \{ env, pipelineDir \}\)/);
});
