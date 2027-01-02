'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { sweepBranchConflicts, appliedBranch, eligibleTask, SETTLE_MS, STATE_FILE } = require('./branch-conflict-readmit-sweep.js');
const { priorVerdictBlock } = require('./lib/prompt-blocks.js');
const queueEvents = require('./queue-events.js');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// Real bare origin + clone. Returns helpers to push commits to main and to agent branches.
function makeWorld() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conflict-readmit-'));
  const bare = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  git(root, 'init', '--bare', '-b', 'main', bare);
  git(root, 'clone', '-q', bare, repo);
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\nthree\n');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'init'); git(repo, 'push', '-q', 'origin', 'main');
  const pipelineDir = path.join(root, 'pipeline');
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'done'), { recursive: true });
  const commitOnBranch = (branch, file, content, base = 'origin/main') => {
    git(repo, 'checkout', '-q', '-B', branch, base);
    fs.writeFileSync(path.join(repo, file), content);
    git(repo, 'commit', '-q', '-am', `change ${file}`); git(repo, 'push', '-q', '-f', 'origin', branch);
    git(repo, 'checkout', '-q', 'main');
  };
  const commitOnMain = (file, content) => {
    git(repo, 'checkout', '-q', 'main'); git(repo, 'pull', '-q', '--ff-only', 'origin', 'main');
    fs.writeFileSync(path.join(repo, file), content);
    git(repo, 'commit', '-q', '-am', `main ${file}`); git(repo, 'push', '-q', 'origin', 'main');
  };
  return { root, repo, pipelineDir, commitOnBranch, commitOnMain };
}

function putTask(pipelineDir, id, branch, extra = {}) {
  const task = {
    id, domain: 'adhoc', source: 'derived_task', status: 'done', terminalDisposition: 'pending-merge',
    promptContext: { rawText: 'fix it' },
    history: [{ stage: 'applied', at: 'x', detail: branch }], ...extra,
  };
  fs.writeFileSync(path.join(pipelineDir, 'queue', 'done', `${id}.json`), JSON.stringify(task, null, 2));
  return task;
}
const readTask = (pipelineDir, id) => JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'done', `${id}.json`), 'utf8'));
const readState = (pipelineDir) => JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', STATE_FILE), 'utf8'));

const run = (w, now, extra = {}) => sweepBranchConflicts({
  pipelineDir: w.pipelineDir, repoRoot: w.repo, mainBranch: 'main', now, modeOverride: 'on', ...extra,
});

function conflictWorld() {
  const w = makeWorld();
  w.commitOnBranch('agent/t1', 'a.txt', 'one\nTWO-branch\nthree\n');
  putTask(w.pipelineDir, 't1', 'agent/t1');
  w.commitOnMain('a.txt', 'one\nTWO-main\nthree\n');
  return w;
}

test('a branch that still merges is never touched and holds no state', async () => {
  const w = makeWorld();
  w.commitOnBranch('agent/t1', 'b.txt', 'b2\n');
  putTask(w.pipelineDir, 't1', 'agent/t1');
  const calls = [];
  const s = await run(w, Date.now(), { requeue: async (...a) => { calls.push(a); return { ok: true }; } });
  assert.equal(s.checked, 1); assert.equal(s.observed.length, 0); assert.equal(calls.length, 0);
  assert.deepEqual(readState(w.pipelineDir), {});
});

test('first sighting only records state; a requeue needs a second run after the settling period', async () => {
  const w = conflictWorld();
  const calls = [];
  const requeue = async (...a) => { calls.push(a); return { ok: true }; };
  const t0 = Date.now();
  const s1 = await run(w, t0, { requeue });
  assert.equal(s1.observed.length, 1); assert.equal(calls.length, 0);
  assert.deepEqual(readState(w.pipelineDir)['agent/t1'].files, ['a.txt']);
  const s2 = await run(w, t0 + 60_000, { requeue });
  assert.equal(s2.settling.length, 1); assert.equal(calls.length, 0);
  const s3 = await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.equal(s3.requeued.length, 1); assert.equal(calls.length, 1);
  assert.equal(calls[0][2], 't1'); assert.deepEqual(calls[0][3], { state: 'done', force: true });
});

test('on: stamps a main-moved priorVerdict (files named, attempt 1) and a history event before requeueing', async () => {
  const w = conflictWorld();
  const t0 = Date.now();
  let seen = null;
  const requeue = async (dir, repo, id) => { seen = readTask(dir, id); return { ok: true }; };
  await run(w, t0, { requeue });
  await run(w, t0 + SETTLE_MS + 1000, { requeue });
  const pv = seen.promptContext.priorVerdict;
  assert.equal(pv.kind, 'main-moved'); assert.equal(pv.verdict, 'needs-work'); assert.equal(pv.attempt, 1); assert.equal(pv.source, 'sweep');
  assert.match(pv.reasons[0], /conflicts on a\.txt/); assert.match(pv.reasons.join(' '), /already present/);
  assert.equal(seen.history[seen.history.length - 1].stage, 'conflict-readmit');
  assert.deepEqual(readState(w.pipelineDir), {});   // handed off: state cleared
});

test('an earlier chat needs-work verdict is carried forward behind the conflict reasons, not overwritten', async () => {
  const w = conflictWorld();
  const t = readTask(w.pipelineDir, 't1');
  t.promptContext.priorVerdict = { verdict: 'needs-work', source: 'chat', reasons: ['drops the static border class'] };
  fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'done', 't1.json'), JSON.stringify(t));
  const t0 = Date.now();
  let seen = null;
  const requeue = async (dir, repo, id) => { seen = readTask(dir, id); return { ok: true }; };
  await run(w, t0, { requeue });
  await run(w, t0 + SETTLE_MS + 1000, { requeue });
  const r = seen.promptContext.priorVerdict.reasons;
  assert.match(r[0], /conflicts on/);
  assert.match(r[r.length - 1], /drops the static border class/);
  assert.equal(seen.promptContext.priorVerdict.kind, 'main-moved');
});

test('dry-run mode reports the requeue but changes no task and calls no requeue', async () => {
  const w = conflictWorld();
  const t0 = Date.now();
  const calls = [];
  const requeue = async (...a) => { calls.push(a); return { ok: true }; };
  await run(w, t0, { requeue, modeOverride: 'dry-run' });
  const s = await run(w, t0 + SETTLE_MS + 1000, { requeue, modeOverride: 'dry-run' });
  assert.equal(s.requeued.length, 1); assert.equal(s.requeued[0].dryRun, true); assert.equal(calls.length, 0);
  assert.equal(readTask(w.pipelineDir, 't1').promptContext.priorVerdict, undefined);
});

test('mode off does nothing at all, not even state', async () => {
  const w = conflictWorld();
  const s = await run(w, Date.now(), { modeOverride: 'off' });
  assert.equal(s.checked, 0);
  assert.equal(fs.existsSync(path.join(w.pipelineDir, 'queue', STATE_FILE)), false);
});

test('a second sighting just before SETTLE_MS is not requeued; one at exactly SETTLE_MS is', async () => {
  const w = conflictWorld();
  const calls = [];
  const requeue = async (...a) => { calls.push(a); return { ok: true }; };
  const t0 = Date.now();
  await run(w, t0, { requeue });
  const early = await run(w, t0 + SETTLE_MS - 1, { requeue });
  assert.equal(early.settling.length, 1); assert.equal(early.requeued.length, 0); assert.equal(calls.length, 0);
  const exact = await run(w, t0 + SETTLE_MS, { requeue });
  assert.equal(exact.requeued.length, 1); assert.equal(calls.length, 1);
});

test('a changed head sha restarts the settle window: the sighting after the change is a new first sighting', async () => {
  const w = conflictWorld();
  const calls = [];
  const requeue = async (...a) => { calls.push(a); return { ok: true }; };
  const t0 = Date.now();
  await run(w, t0, { requeue });
  w.commitOnBranch('agent/t1', 'a.txt', 'one\nTWO-branch2\nthree\n', 'origin/agent/t1');
  const moved = await run(w, t0 + SETTLE_MS, { requeue });
  assert.equal(moved.observed.length, 1); assert.equal(moved.requeued.length, 0); assert.equal(calls.length, 0);
  const later = await run(w, t0 + 2 * SETTLE_MS, { requeue });
  assert.equal(later.requeued.length, 1); assert.equal(calls.length, 1);
});

test('a task that conflicts again after its one redraft stays in done/, is reported exhausted, and gets no requeue call', async () => {
  const w = conflictWorld();
  const t = readTask(w.pipelineDir, 't1');
  t.promptContext.priorVerdict = { verdict: 'needs-work', kind: 'main-moved', attempt: 1, reasons: ['x'] };
  fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'done', 't1.json'), JSON.stringify(t));
  const calls = [];
  const requeue = async (...a) => { calls.push(a); return { ok: true }; };
  const t0 = Date.now();
  await run(w, t0, { requeue });
  const s = await run(w, t0 + SETTLE_MS, { requeue });
  assert.equal(s.exhausted.length, 1); assert.equal(s.requeued.length, 0); assert.equal(calls.length, 0);
  assert.equal(readTask(w.pipelineDir, 't1').id, 't1');
});

test('a head sha that moved restarts the settling clock', async () => {
  const w = conflictWorld();
  const t0 = Date.now();
  await run(w, t0, { requeue: async () => ({ ok: true }) });
  w.commitOnBranch('agent/t1', 'a.txt', 'one\nTWO-branch-v2\nthree\n', 'origin/agent/t1');
  const s = await run(w, t0 + SETTLE_MS + 1000, { requeue: async () => { throw new Error('must not requeue'); } });
  assert.equal(s.observed.length, 1); assert.equal(s.requeued.length, 0);
});

test('one redraft per task: a second conflict is reported exhausted and left alone', async () => {
  const w = conflictWorld();
  const t = readTask(w.pipelineDir, 't1');
  t.promptContext.priorVerdict = { verdict: 'needs-work', kind: 'main-moved', attempt: 1, reasons: ['x'] };
  fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'done', 't1.json'), JSON.stringify(t));
  const t0 = Date.now();
  const requeue = async () => { throw new Error('must not requeue'); };
  await run(w, t0, { requeue });
  const s = await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.equal(s.exhausted.length, 1); assert.equal(s.requeued.length, 0);
});

test('hub children, stacked tasks, human-prioritised tasks and tasks with a live sibling on the branch are skipped', async () => {
  for (const extra of [{ hubId: 'HUB1' }, { parentHub: 'HUB1' }, { stacked: { branch: 'agent/t1' } }, { humanQueued: true }, { premiumPriority: 1 }]) {
    const w = makeWorld();
    w.commitOnBranch('agent/t1', 'a.txt', 'one\nTWO-branch\nthree\n');
    putTask(w.pipelineDir, 't1', 'agent/t1', extra);
    w.commitOnMain('a.txt', 'one\nTWO-main\nthree\n');
    const s = await run(w, Date.now(), { requeue: async () => { throw new Error('no'); } });
    assert.equal(s.checked, 0, JSON.stringify(extra));
  }
  const w = conflictWorld();
  putTask(w.pipelineDir, 't2', 'agent/t1');   // a second live task applied to the same branch
  const s = await run(w, Date.now(), { requeue: async () => { throw new Error('no'); } });
  assert.equal(s.checked, 0);
});

test('a merged or deleted branch is ignored; a vanished conflict is reported cleared', async () => {
  const w = conflictWorld();
  const t0 = Date.now();
  await run(w, t0, { requeue: async () => ({ ok: true }) });
  git(w.repo, 'push', '-q', 'origin', '--delete', 'agent/t1');
  const gone = await run(w, t0 + 1000, { requeue: async () => ({ ok: true }) });
  assert.equal(gone.checked, 0);
  assert.deepEqual(readState(w.pipelineDir), {});
  const w2 = conflictWorld();
  await run(w2, t0, { requeue: async () => ({ ok: true }) });
  w2.commitOnBranch('agent/t1', 'b.txt', 'b3\n');       // branch rewritten so it merges again
  const cleared = await run(w2, t0 + 1000, { requeue: async () => ({ ok: true }) });
  assert.deepEqual(cleared.cleared, ['agent/t1']);
});

test('a failed requeue is counted, not thrown, and keeps no stale state', async () => {
  const w = conflictWorld();
  const t0 = Date.now();
  await run(w, t0, { requeue: async () => ({ ok: false, error: 'boom' }) });
  const s = await run(w, t0 + SETTLE_MS + 1000, { requeue: async () => ({ ok: false, error: 'boom' }) });
  assert.equal(s.errors, 1); assert.equal(s.requeued.length, 0);
});

test('helpers: appliedBranch reads the latest agent/* applied event; eligibleTask requires pending-merge', () => {
  assert.equal(appliedBranch({ history: [{ stage: 'applied', detail: 'agent/a (1 commit)' }, { stage: 'applied', detail: 'agent/b' }] }), 'agent/b');
  assert.equal(appliedBranch({ history: [{ stage: 'applied', detail: 'queued x in y -> /p' }] }), null);
  assert.equal(eligibleTask({ terminalDisposition: 'merged' }), false);
  assert.equal(eligibleTask({ terminalDisposition: 'pending-merge' }), true);
});

test('eligibleTask: human-queued and premium tasks are skipped by default and allowed only with allowHumanPrioritised; hub, stacked and pinned tasks never are', () => {
  const base = { terminalDisposition: 'pending-merge' };
  for (const extra of [{ humanQueued: true }, { premiumPriority: true }, { humanQueued: true, premiumPriority: true }]) {
    assert.equal(eligibleTask({ ...base, ...extra }), false, `default ${JSON.stringify(extra)}`);
    assert.equal(eligibleTask({ ...base, ...extra }, { allowHumanPrioritised: true }), true, `allowed ${JSON.stringify(extra)}`);
  }
  for (const extra of [{ hubId: 'H' }, { parentHub: 'H' }, { stacked: { branch: 'agent/x', seq: 1, total: 2 } }, { pinnedWorker: 'w' }, { humanQueued: true, pinnedWorker: 'w' }]) {
    assert.equal(eligibleTask({ ...base, ...extra }), false, `default ${JSON.stringify(extra)}`);
    assert.equal(eligibleTask({ ...base, ...extra }, { allowHumanPrioritised: true }), false, `allowed ${JSON.stringify(extra)}`);
  }
  assert.equal(eligibleTask({ terminalDisposition: 'merged', humanQueued: true }, { allowHumanPrioritised: true }), false);
});

test('priorVerdictBlock: a main-moved verdict is framed as "not rejected", a plain verdict keeps the reviewer framing', () => {
  const mk = (pv) => ({ promptContext: { priorVerdict: pv } });
  const moved = priorVerdictBlock(mk({ verdict: 'needs-work', kind: 'main-moved', reasons: ['main moved'] }));
  assert.match(moved, /not rejected/); assert.doesNotMatch(moved, /judged it needs-work/);
  const plain = priorVerdictBlock(mk({ verdict: 'needs-work', reasons: ['bad'] }));
  assert.match(plain, /judged it needs-work/);
});

test('end to end with the real requeue: branch deleted and abandoned, fresh pending task keeps the main-moved priorVerdict', async () => {
  const w = conflictWorld();
  fs.mkdirSync(path.join(w.pipelineDir, 'queue', 'pending'), { recursive: true });
  const t0 = Date.now();
  await sweepBranchConflicts({ pipelineDir: w.pipelineDir, repoRoot: w.repo, mainBranch: 'main', now: t0, modeOverride: 'on' });
  const s = await sweepBranchConflicts({ pipelineDir: w.pipelineDir, repoRoot: w.repo, mainBranch: 'main', now: t0 + SETTLE_MS + 1000, modeOverride: 'on' });
  assert.equal(s.requeued.length, 1); assert.equal(s.errors, 0);
  const pending = JSON.parse(fs.readFileSync(path.join(w.pipelineDir, 'queue', 'pending', 't1.json'), 'utf8'));
  assert.equal(pending.status, 'pending');
  assert.equal(pending.promptContext.priorVerdict.kind, 'main-moved');
  assert.equal(pending.promptContext.priorVerdict.attempt, 1);
  assert.equal(fs.existsSync(path.join(w.pipelineDir, 'queue', 'done', 't1.json')), false);
  assert.equal(git(w.repo, 'ls-remote', '--heads', 'origin', 'agent/t1').trim(), '');
});


// ---- mode pinning via AGENT_MANAGER_CONFLICT_READMIT (no modeOverride) ----
function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; process.env[k] = vars[k]; }
  return Promise.resolve().then(fn).finally(() => {
    for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });
}

test('AGENT_MANAGER_CONFLICT_READMIT=dry-run: state file and summary are written, no task file changes, no requeue', () => withEnv({ AGENT_MANAGER_CONFLICT_READMIT: 'dry-run' }, async () => {
  const w = conflictWorld();
  const before = fs.readFileSync(path.join(w.pipelineDir, 'queue', 'done', 't1.json'), 'utf8');
  const t0 = Date.now();
  const calls = [];
  const requeue = async (...a) => { calls.push(a); return { ok: true }; };
  const first = await sweepBranchConflicts({ pipelineDir: w.pipelineDir, repoRoot: w.repo, mainBranch: 'main', now: t0, requeue });
  assert.equal(first.mode, 'dry-run');
  assert.equal(fs.existsSync(path.join(w.pipelineDir, 'queue', STATE_FILE)), true);
  assert.equal(readState(w.pipelineDir)['agent/t1'].taskId, 't1');
  const s = await sweepBranchConflicts({ pipelineDir: w.pipelineDir, repoRoot: w.repo, mainBranch: 'main', now: t0 + SETTLE_MS + 1000, requeue });
  assert.equal(s.mode, 'dry-run');
  assert.equal(s.requeued.length, 1); assert.equal(s.requeued[0].dryRun, true); assert.equal(calls.length, 0);
  assert.equal(fs.readFileSync(path.join(w.pipelineDir, 'queue', 'done', 't1.json'), 'utf8'), before);
  assert.equal(fs.existsSync(path.join(w.pipelineDir, 'queue', 'pending', 't1.json')), false);
}));

test('AGENT_MANAGER_CONFLICT_READMIT=off: nothing is written, no task file changes', () => withEnv({ AGENT_MANAGER_CONFLICT_READMIT: 'off' }, async () => {
  const w = conflictWorld();
  const before = fs.readFileSync(path.join(w.pipelineDir, 'queue', 'done', 't1.json'), 'utf8');
  const t0 = Date.now();
  const calls = [];
  const requeue = async (...a) => { calls.push(a); return { ok: true }; };
  const first = await sweepBranchConflicts({ pipelineDir: w.pipelineDir, repoRoot: w.repo, mainBranch: 'main', now: t0, requeue });
  const s = await sweepBranchConflicts({ pipelineDir: w.pipelineDir, repoRoot: w.repo, mainBranch: 'main', now: t0 + SETTLE_MS + 1000, requeue });
  assert.equal(first.mode, 'off'); assert.equal(s.checked, 0); assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(path.join(w.pipelineDir, 'queue', STATE_FILE)), false);
  assert.equal(fs.existsSync(path.join(w.pipelineDir, 'queue-events', 'conflict-readmit.scan.json')), false);
  assert.equal(fs.readFileSync(path.join(w.pipelineDir, 'queue', 'done', 't1.json'), 'utf8'), before);
}));

// ---- skip gate: a reconcile-due run with nothing moved is deferred until 2 x AGENT_MANAGER_EVENTS_RECONCILE_SECS ----
test('skip gate: unchanged base, no merge event and no pending sighting defers the reconcile and counts it in skipped; the deadline forces a full scan', () => withEnv({ AGENT_MANAGER_EVENTS_RECONCILE_SECS: '10' }, async () => {
  const w = quietWorld();
  const t0 = Date.now();
  const first = await run(w, t0, {});
  assert.equal(first.journal.fullScan, true);
  const skip = await run(w, t0 + 12_000, {});
  assert.equal(skip.journal.fullScan, false); assert.equal(skip.checked, 0);
  const scan = JSON.parse(fs.readFileSync(path.join(w.pipelineDir, 'queue-events', 'conflict-readmit.scan.json'), 'utf8'));
  assert.equal(scan.skipped, 1); assert.equal(scan.lastSkipAt, t0 + 12_000);
  const due = await run(w, t0 + 21_000, {});
  assert.equal(due.journal.fullScan, true);
}));

test('skip gate: a moved base forces a full scan at once, even inside the deferral window', () => withEnv({ AGENT_MANAGER_EVENTS_RECONCILE_SECS: '10' }, async () => {
  const w = quietWorld();
  const t0 = Date.now();
  await run(w, t0, {});
  w.commitOnMain('b.txt', 'moved\n');
  const moved = await run(w, t0 + 12_000, {});
  assert.equal(moved.journal.fullScan, true);
}));

// ---- ADR-0024: driven by the queue-events journal (HUB0330 piece 6) ----
const OFF = { AGENT_MANAGER_QUEUE_EVENTS: 'off' };
function countingFs() {
  const readdirs = [];
  const impl = { ...fs, readdirSync: (p, ...rest) => { readdirs.push(String(p)); return fs.readdirSync(p, ...rest); } };
  return { impl, doneListings: () => readdirs.filter((d) => /queue[\\/]done$/.test(d)).length };
}
function gitCounter(override = null) {
  const calls = [];
  const fn = (repoRoot, args) => {
    calls.push(args.join(' '));
    if (override) { const r = override(args); if (r) return r; }
    try { return { code: 0, out: execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }; } catch (e) { return { code: typeof e.status === 'number' ? e.status : 2, out: String(e.stdout || '') }; }
  };
  fn.calls = calls;
  fn.perBranchCalls = () => calls.filter((c) => !c.startsWith('fetch')).length;
  return fn;
}
const merged = (w, id = 'other') => queueEvents.append(w.pipelineDir, { type: 'branch_merged', branch: `agent/${id}`, taskId: id });
const MIN = 60 * 1000;
function quietWorld() {                                   // a pending-merge task that merges cleanly today and will conflict once main changes a.txt
  const w = makeWorld();
  w.commitOnBranch('agent/t1', 'a.txt', 'one\nTWO-branch\nthree\n');
  putTask(w.pipelineDir, 't1', 'agent/t1');
  return w;
}

test('journal mode: after the first full listing, a run that drained no merge event lists nothing and makes no per-branch git call', async () => {
  const w = quietWorld();
  const c = countingFs();
  const g = gitCounter();
  const t0 = Date.now();
  const first = await run(w, t0, { fsImpl: c.impl, git: g, requeue: async () => ({ ok: true }) });
  assert.deepEqual([first.journal.fullScan, first.checked], [true, 1]);
  assert.equal(c.doneListings(), 1);
  const before = g.perBranchCalls();
  const idle = await run(w, t0 + 5 * MIN, { fsImpl: c.impl, git: g });
  assert.deepEqual([idle.journal.idle, idle.journal.fullScan, idle.checked], [true, false, 0]);
  assert.equal(c.doneListings(), 1, 'the idle run made ZERO readdirSync calls on done/');
  assert.equal(g.perBranchCalls(), before, 'and no rev-parse, rev-list or merge-tree');
  queueEvents.append(w.pipelineDir, { type: 'verdict_recorded', branch: 'agent/t1', sha: 'x', verdict: 'merge', source: 'chat' });
  const other = await run(w, t0 + 6 * MIN, { fsImpl: c.impl, git: g });
  assert.deepEqual([other.journal.idle, c.doneListings()], [true, 1], 'a verdict event is not a reason to look: the run is still idle, no listing');
  assert.deepEqual(queueEvents.drain(w.pipelineDir, 'conflict-readmit').events, [], 'and that event was consumed');
});

test('journal mode: a branch_merged event lists done/ once, checks the pending-merge tasks, and the conflict it finds settles without a new event', async () => {
  const w = quietWorld();
  const c = countingFs();
  const t0 = Date.now();
  await run(w, t0, { fsImpl: c.impl });                                   // first run: merges cleanly, nothing observed
  w.commitOnMain('a.txt', 'one\nTWO-main\nthree\n');                      // main moves and now conflicts with t1
  merged(w);
  const second = await run(w, t0 + MIN, { fsImpl: c.impl });
  assert.deepEqual([second.journal.mergeRun, second.observed.length], [true, 1]);
  assert.equal(c.doneListings(), 2, 'one listing for the run that had a merge event');
  const early = await run(w, t0 + 2 * MIN, { fsImpl: c.impl });
  assert.deepEqual([early.journal.pendingRun, early.settling.length, c.doneListings()], [true, 1, 2], 'a pending sighting is revisited without a listing');
  const { calls, requeue } = (() => { const calls = []; return { calls, requeue: async (...a) => { calls.push(a); return { ok: true }; } }; })();
  const third = await run(w, t0 + MIN + SETTLE_MS + 1000, { fsImpl: c.impl, requeue });
  assert.deepEqual([third.requeued.length, calls.length, c.doneListings()], [1, 1, 2], 'requeued after SETTLE_MS with no new event and no listing');
});

test('journal mode: a conflict the reconcile scan newly finds while no merge event was drained is counted; the first run and an announced merge are not', async () => {
  const t0 = Date.now();
  const pre = conflictWorld();                                             // a conflict that already exists when the journal starts
  const preFirst = await run(pre, t0, {});
  assert.deepEqual([preFirst.journal.fullScan, preFirst.observed.length, preFirst.journal.corrections], [true, 1, 0]);
  const silent = quietWorld();
  await run(silent, t0, {});
  silent.commitOnMain('a.txt', 'one\nTWO-main\nthree\n');                 // main moved without any event: a direct push
  const found = await run(silent, t0 + 31 * MIN, {});
  assert.deepEqual([found.journal.fullScan, found.observed.length, found.journal.corrections], [true, 1, 1]);
  assert.deepEqual(queueEvents.readCorrections(silent.pipelineDir).byConsumer, { 'conflict-readmit': 1 });
  const told = quietWorld();
  await run(told, t0, {});
  told.commitOnMain('a.txt', 'one\nTWO-main\nthree\n');
  merged(told);
  const counted = await run(told, t0 + 31 * MIN, {});
  assert.deepEqual([counted.observed.length, counted.journal.corrections], [1, 0]);
});

test('journal mode: a failed conflict check keeps the merge event pending, so the next run looks again', async () => {
  const w = quietWorld();
  const t0 = Date.now();
  await run(w, t0, {});
  w.commitOnMain('a.txt', 'one\nTWO-main\nthree\n');
  merged(w);
  const broken = gitCounter((args) => (args[0] === 'merge-tree' ? { code: 2, out: '' } : null));
  const failed = await run(w, t0 + MIN, { git: broken });
  assert.equal(failed.observed.length, 0);
  const again = await run(w, t0 + 2 * MIN, {});
  assert.deepEqual([again.journal.mergeRun, again.observed.length], [true, 1], 'the same merge event was delivered again and the conflict is found now');
});

test('AGENT_MANAGER_QUEUE_EVENTS=off is the old behaviour: a full listing every run and no journal files', async () => {
  const w = quietWorld();
  const c = countingFs();
  for (let i = 0; i < 3; i++) await run(w, Date.now() + i * MIN, { env: OFF, fsImpl: c.impl });
  assert.equal(c.doneListings(), 3);
  assert.equal(fs.existsSync(path.join(w.pipelineDir, 'queue-events')), false);
});


// ---- HUB0330 piece 10: no git call at all (fetch included) on an idle journal-mode run ----
const fetchCount = (g) => g.calls.filter((c) => c.startsWith('fetch')).length;

test('journal mode: an idle run makes no git call at all, not even the fetch', async () => {
  const w = quietWorld();
  const g = gitCounter();
  const t0 = Date.now();
  await run(w, t0, { git: g });                                        // first run: a full scan, which fetches
  const before = g.calls.length;
  const idle = await run(w, t0 + 5 * MIN, { git: g });
  assert.equal(idle.journal.idle, true);
  assert.equal(g.calls.length, before, 'the idle run added no git call');
  assert.equal(fetchCount(g), 1, 'only the first run fetched');
});

test('journal mode: a run with a merge event fetches exactly once, before it examines anything', async () => {
  const w = quietWorld();
  const g = gitCounter();
  const t0 = Date.now();
  await run(w, t0, { git: g });
  const before = g.calls.length;
  w.commitOnMain('a.txt', 'one\nTWO-main\nthree\n');
  merged(w);
  await run(w, t0 + MIN, { git: g });
  const added = g.calls.slice(before);
  assert.equal(added.filter((c) => c.startsWith('fetch')).length, 1);
  assert.ok(added[0].startsWith('fetch'), `the fetch comes first (${added[0]})`);
  assert.ok(added.length > 1, 'and the task was then examined');
});

test('journal mode: the first (full scan) run and a pending-sighting run each fetch once', async () => {
  const w = quietWorld();
  const g = gitCounter();
  const t0 = Date.now();
  await run(w, t0, { git: g });
  assert.equal(fetchCount(g), 1, 'first run');
  w.commitOnMain('a.txt', 'one\nTWO-main\nthree\n');
  merged(w);
  await run(w, t0 + MIN, { git: g });                                   // observes the conflict: a sighting now waits for its second look
  const afterEvent = fetchCount(g);
  await run(w, t0 + 2 * MIN, { git: g });                               // pending-sighting run, no new event
  assert.equal(fetchCount(g), afterEvent + 1, 'the pending-sighting run fetched once');
});

test('AGENT_MANAGER_QUEUE_EVENTS=off still fetches on every run', async () => {
  const w = quietWorld();
  const g = gitCounter();
  for (let i = 0; i < 3; i++) await run(w, Date.now() + i * MIN, { env: OFF, git: g });
  assert.equal(fetchCount(g), 3);
});

test('fetch: false never fetches, in either mode', async () => {
  const w = quietWorld();
  const g = gitCounter();
  const t0 = Date.now();
  await run(w, t0, { git: g, fetch: false });
  await run(w, t0 + MIN, { git: g, fetch: false, env: OFF });
  assert.equal(fetchCount(g), 0);
});

// A git runner that records every call and delegates to real git (the sweeps' own defaultGit shape).
function gitSpy() {
  const calls = [];
  const git = (cwd, args) => {
    calls.push(args);
    try { return { code: 0, out: execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }; } catch (e) { return { code: typeof e.status === 'number' ? e.status : 2, out: String(e.stdout || ''), err: String(e.stderr || '') }; }
  };
  return { calls, git, fetches: () => calls.filter((a) => a[0] === 'fetch').length };
}

test('no candidate: no git call at all and no state file is created', async () => {
  const w = makeWorld();
  const spy = gitSpy();
  putTask(w.pipelineDir, 'hubchild', 'agent/hubchild', { parentHub: 'H' });
  putTask(w.pipelineDir, 'merged', 'agent/merged', { terminalDisposition: 'merged' });
  const s = await run(w, Date.now(), { git: spy.git });
  assert.deepStrictEqual(spy.calls, []);
  assert.strictEqual(s.checked, 0);
  assert.strictEqual(fs.existsSync(path.join(w.pipelineDir, 'queue', STATE_FILE)), false);
});

test('one candidate fetches exactly once and first; two candidates still once; fetch:false never', async () => {
  const w = conflictWorld();
  const spy = gitSpy();
  await run(w, Date.now(), { git: spy.git });
  assert.strictEqual(spy.fetches(), 1);
  assert.deepStrictEqual(spy.calls[0], ['fetch', '-q', 'origin']);
  assert.ok(spy.calls.length > 1);
  const w2 = makeWorld();
  for (const id of ['t1', 't2']) { w2.commitOnBranch(`agent/${id}`, 'b.txt', `${id}\n`); putTask(w2.pipelineDir, id, `agent/${id}`); }
  const spy2 = gitSpy();
  const two = await run(w2, Date.now(), { git: spy2.git });
  assert.strictEqual(spy2.fetches(), 1);
  assert.strictEqual(two.checked, 2);                                      // both candidates are examined after the one fetch
  const spy3 = gitSpy();
  await run(conflictWorld(), Date.now(), { git: spy3.git, fetch: false });
  assert.strictEqual(spy3.fetches(), 0);
  assert.ok(spy3.calls.length > 0);
});

test('a leftover state entry with no candidate any more is cleared; an unchanged state is not rewritten; mode off writes nothing', async () => {
  const w = makeWorld();
  const statePath = path.join(w.pipelineDir, 'queue', STATE_FILE);
  fs.writeFileSync(statePath, JSON.stringify({ 'agent/gone': { sha: 'x', firstSeenAt: '2026-10-01T00:00:00Z' } }));
  await run(w, Date.now(), { git: gitSpy().git, modeOverride: 'off' });
  assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(statePath, 'utf8'))), ['agent/gone']);
  await run(w, Date.now(), { git: gitSpy().git });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(statePath, 'utf8')), {});
  const old = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(statePath, old, old);
  await run(w, Date.now(), { git: gitSpy().git });
  assert.strictEqual(fs.statSync(statePath).mtimeMs, old.getTime());
  const c = conflictWorld();
  const t0 = Date.now();
  await run(c, t0);
  const cs = path.join(c.pipelineDir, 'queue', STATE_FILE);
  fs.utimesSync(cs, old, old);
  await run(c, t0 + 1000);                                                 // the same observation: identical state, no rewrite
  assert.strictEqual(fs.statSync(cs).mtimeMs, old.getTime());
});

// The pool-rescan early return (no candidate left after the cheap filters) must still finish the journal work, or the first scan is never recorded and every run is a full scan.
test('journal mode: a run with no candidate still stamps the scan and consumes its events, so the next run is idle', async () => {
  const w = makeWorld();                                                   // no pending-merge task at all
  const g = gitCounter();
  const t0 = Date.now();
  const first = await run(w, t0, { git: g });
  assert.equal(first.journal.fullScan, true);
  assert.equal(fs.existsSync(path.join(w.pipelineDir, 'queue-events', 'conflict-readmit.scan.json')), true, 'the full scan was recorded');
  merged(w);                                                               // a merge event while there is nothing to check
  const second = await run(w, t0 + MIN, { git: g });
  assert.equal(second.journal.fullScan, false, 'no second full scan');
  assert.deepEqual(queueEvents.drain(w.pipelineDir, 'conflict-readmit').events, [], 'and the event was consumed');
  const third = await run(w, t0 + 2 * MIN, { git: g });
  assert.equal(third.journal.idle, true);
  assert.deepEqual(g.calls, [], 'no git call, so no fetch, in any of the three runs');
});


// ---- scan gate (HUB1162 2/2): skip only when journal on, nothing pending, base sha unchanged and deadline (2 reconcile periods) not reached ----
const RECON = { AGENT_MANAGER_EVENTS_RECONCILE_SECS: '60' };   // reconcile every 60s, so the deadline is 120s
const scanOf = (w) => JSON.parse(fs.readFileSync(path.join(w.pipelineDir, 'queue-events', 'conflict-readmit.scan.json'), 'utf8'));
const originMainSha = (w) => git(w.repo, 'rev-parse', 'origin/main').trim();

test('gate: base unchanged, nothing pending, deadline not reached -> skipped goes 0 to 1 with no listing, no fetch, at unchanged', async () => {
  const w = quietWorld();
  const c = countingFs();
  const t0 = Date.now();
  await run(w, t0, { fsImpl: c.impl, env: RECON, git: gitCounter(), requeue: async () => ({ ok: true }) });
  assert.equal(scanOf(w).skipped, undefined);
  const listed = c.doneListings();
  const g = gitCounter();
  const s = await run(w, t0 + 90 * 1000, { fsImpl: c.impl, env: RECON, git: g });
  assert.equal(s.checked, 0);
  assert.equal(c.doneListings(), listed, 'the skipped run made no done/ listing');
  assert.equal(g.calls.length, 0, 'and no fetch, rev-parse or rev-list');
  const scan = scanOf(w);
  assert.equal(scan.skipped, 1);
  assert.equal(scan.lastSkipAt, t0 + 90 * 1000);
  assert.equal(scan.at, t0);
});

test('gate: base moved -> full scan runs and baseSha is rewritten', async () => {
  const w = quietWorld();
  const t0 = Date.now();
  await run(w, t0, { env: RECON, requeue: async () => ({ ok: true }) });
  const before = scanOf(w).baseSha;
  w.commitOnMain('b.txt', 'b-moved\n');
  const c = countingFs();
  await run(w, t0 + 90 * 1000, { fsImpl: c.impl, env: RECON, requeue: async () => ({ ok: true }) });
  assert.equal(c.doneListings(), 1, 'the full listing ran');
  const scan = scanOf(w);
  assert.notEqual(scan.baseSha, before);
  assert.equal(scan.baseSha, originMainSha(w));
  assert.equal(scan.at, t0 + 90 * 1000);
  assert.equal(scan.skipped, undefined);
});

test('gate: no state file -> the first run is a full scan and writes baseSha', async () => {
  const w = quietWorld();
  const c = countingFs();
  const t0 = Date.now();
  assert.equal(fs.existsSync(path.join(w.pipelineDir, 'queue-events', 'conflict-readmit.scan.json')), false);
  await run(w, t0, { fsImpl: c.impl, env: RECON, requeue: async () => ({ ok: true }) });
  assert.equal(c.doneListings(), 1);
  const scan = scanOf(w);
  assert.equal(scan.baseSha, originMainSha(w));
  assert.equal(scan.at, t0);
});

test('gate: deadline passed with base unchanged -> full scan runs', async () => {
  const w = quietWorld();
  const c = countingFs();
  const t0 = Date.now();
  await run(w, t0, { fsImpl: c.impl, env: RECON, requeue: async () => ({ ok: true }) });
  await run(w, t0 + 130 * 1000, { fsImpl: c.impl, env: RECON, requeue: async () => ({ ok: true }) });
  assert.equal(c.doneListings(), 2, 'the second run listed done/');
  assert.equal(scanOf(w).skipped, undefined);
  assert.equal(scanOf(w).at, t0 + 130 * 1000);
});

test('gate: one pending sighting with base unchanged -> no skip; the next run after settling requeues it', async () => {
  const w = conflictWorld();
  const c = countingFs();
  const t0 = Date.now();
  const calls = [];
  const requeue = async (...a) => { calls.push(a); return { ok: true }; };
  const s1 = await run(w, t0, { fsImpl: c.impl, env: RECON, requeue });
  assert.equal(s1.observed.length, 1);
  const s2 = await run(w, t0 + 90 * 1000, { fsImpl: c.impl, env: RECON, requeue });
  assert.equal(s2.settling.length, 1, 'the pending sighting was revisited, not skipped');
  assert.equal(scanOf(w).skipped, undefined);
  assert.equal(calls.length, 0);
  const s3 = await run(w, t0 + SETTLE_MS + 1000, { fsImpl: c.impl, env: RECON, requeue });
  assert.equal(s3.requeued.length, 1);
  assert.equal(calls.length, 1);
});

test('gate: a branch_merged event with base unchanged and deadline not reached is still handled, not swallowed', async () => {
  const w = quietWorld();
  const c = countingFs();
  const t0 = Date.now();
  await run(w, t0, { fsImpl: c.impl, env: RECON, requeue: async () => ({ ok: true }) });
  merged(w);
  await run(w, t0 + 90 * 1000, { fsImpl: c.impl, env: RECON, requeue: async () => ({ ok: true }) });
  assert.equal(c.doneListings(), 2, 'the merge event forced a listing');
  assert.equal(scanOf(w).skipped, undefined);
});

test('journal mode: a merge event calls the wiki index handler in its own process, and a handler that throws does not stop the sweep', async (t) => {
  const onMerge = require('./wiki-index/on-merge.js');
  const real = onMerge.onBranchMerged;
  t.after(() => { onMerge.onBranchMerged = real; });
  const calls = [];
  onMerge.onBranchMerged = async (repoRoot, options) => { calls.push([repoRoot, options.pipelineDir, options.detach]); throw new Error('planted'); };
  const w = quietWorld();
  const t0 = Date.now();
  await run(w, t0, {});
  assert.equal(calls.length, 0, 'no merge event, no call');
  w.commitOnMain('a.txt', 'one\nTWO-main\nthree\n');
  merged(w);
  const out = await run(w, t0 + MIN, {});
  assert.deepEqual(calls, [[w.repo, w.pipelineDir, true]]);
  assert.equal(out.observed.length, 1, 'the sweep went on');
});

test('indexDir: a second run reads only the record it acts on, gives the same result as without the index, and finds a record changed to the wanted state', async () => {
  const w = makeWorld();
  w.commitOnBranch('agent/t1', 'a.txt', 'one\nTWO-branch\nthree\n');
  w.commitOnBranch('agent/t2', 'a.txt', 'one\nTWO-t2\nthree\n');
  putTask(w.pipelineDir, 't1', 'agent/t1');
  for (let i = 0; i < 10; i += 1) putTask(w.pipelineDir, `filler-${i}`, 'agent/none', { terminalDisposition: 'merged' });
  w.commitOnMain('a.txt', 'one\nTWO-main\nthree\n');
  const indexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conflict-readmit-index-'));
  const env = { AGENT_MANAGER_QUEUE_EVENTS: 'off' };
  const requeue = async () => ({ ok: true });
  const t0 = Date.now();
  await run(w, t0, { requeue, indexDir, env });
  const reads = [];
  const counting = { ...fs, readFileSync: (p, ...rest) => { reads.push(path.basename(String(p))); return fs.readFileSync(p, ...rest); } };
  const s2 = await run(w, t0 + 60 * 1000, { requeue, indexDir, env, fsImpl: counting });
  assert.equal(reads.filter((n) => n.startsWith('filler-')).length, 0);
  assert.ok(reads.includes('t1.json'));
  assert.deepEqual(s2.settling, [{ id: 't1', branch: 'agent/t1' }]);
  const plain = await run(w, t0 + 120 * 1000, { requeue, env });
  assert.deepEqual(plain.settling, s2.settling);
  assert.equal(plain.errors, 0);
  putTask(w.pipelineDir, 'filler-3', 'agent/t2');
  const s3 = await run(w, t0 + 180 * 1000, { requeue, indexDir, env });
  assert.ok(s3.observed.some((o) => o.id === 'filler-3' && o.branch === 'agent/t2'));
});
