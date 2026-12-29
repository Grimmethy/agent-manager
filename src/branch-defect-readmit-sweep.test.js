'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { sweepBranchDefects, slimCandidate, defectVerdict, countReadmits, SETTLE_MS, STATE_FILE, READMIT_STAGE } = require('./branch-defect-readmit-sweep.js');
const { priorVerdictBlock } = require('./lib/prompt-blocks.js');
const queueEvents = require('./queue-events.js');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// Real bare origin + clone, like branch-conflict-readmit-sweep.test.js.
function makeWorld() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'defect-readmit-'));
  const bare = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  git(root, 'init', '--bare', '-b', 'main', bare);
  git(root, 'clone', '-q', bare, repo);
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\nthree\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'init'); git(repo, 'push', '-q', 'origin', 'main');
  const pipelineDir = path.join(root, 'pipeline');
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'done'), { recursive: true });
  const commitOnBranch = (branch, file, content) => {
    git(repo, 'checkout', '-q', '-B', branch, 'origin/main');
    fs.writeFileSync(path.join(repo, file), content);
    git(repo, 'commit', '-q', '-am', `change ${file}`); git(repo, 'push', '-q', '-f', 'origin', branch);
    git(repo, 'checkout', '-q', 'main');
  };
  const head = (branch) => git(repo, 'rev-parse', `origin/${branch}`).trim();
  return { root, repo, pipelineDir, commitOnBranch, head };
}

const verdict = (sha, extra = {}) => ({ verdict: 'needs-work', source: 'chat', sha, at: '2026-10-24T00:00:00Z', reasons: ['The change does not do what it says. FIX: call it before the loop.'], branch: 'agent/t1', ...extra });

function putTask(pipelineDir, id, branch, pv, extra = {}) {
  const task = {
    id, domain: 'adhoc', source: 'derived_task', status: 'done', terminalDisposition: 'pending-merge',
    promptContext: { rawText: 'fix it', ...(pv ? { priorVerdict: pv } : {}) },
    history: [{ stage: 'applied', at: 'x', detail: branch }], ...extra,
  };
  fs.writeFileSync(path.join(pipelineDir, 'queue', 'done', `${id}.json`), JSON.stringify(task, null, 2));
  return task;
}
const readTask = (pipelineDir, id) => JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'done', `${id}.json`), 'utf8'));
const readState = (pipelineDir) => JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', STATE_FILE), 'utf8'));

// Two tests below sweep ONE project repeatedly and expect the same report again; under the queue-events journal a clean re-run with nothing new is (correctly) idle, so they run with it off.
const OFF = { AGENT_MANAGER_QUEUE_EVENTS: 'off' };
const run = (w, now, extra = {}) => sweepBranchDefects({
  pipelineDir: w.pipelineDir, repoRoot: w.repo, mainBranch: 'main', now, modeOverride: 'on', ...extra,
});

function defectWorld(extraTask = {}, pvExtra = {}) {
  const w = makeWorld();
  w.commitOnBranch('agent/t1', 'a.txt', 'one\nTWO\nthree\n');
  putTask(w.pipelineDir, 't1', 'agent/t1', verdict(w.head('agent/t1'), pvExtra), extraTask);
  return w;
}
const recorder = () => { const calls = []; return { calls, requeue: async (...a) => { calls.push(a); return { ok: true }; } }; };

test('first sighting only records state; a requeue needs a second run after the settling period', async () => {
  const w = defectWorld();
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  const s1 = await run(w, t0, { requeue });
  assert.equal(s1.observed.length, 1); assert.equal(s1.settling.length, 0); assert.equal(calls.length, 0);
  assert.equal(readState(w.pipelineDir)['agent/t1'].taskId, 't1');
  const s2 = await run(w, t0 + 60_000, { requeue });
  assert.equal(s2.settling.length, 1); assert.equal(calls.length, 0);
  const s3 = await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.equal(s3.requeued.length, 1); assert.equal(calls.length, 1);
  assert.deepEqual(readState(w.pipelineDir), {}, 'a successful requeue leaves no state behind');
  assert.equal(calls[0][2], 't1'); assert.deepEqual(calls[0][3], { state: 'done', force: true, keepPriority: true });
});

test('the history event is written before the requeue call, and the verdict stays on the task', async () => {
  const w = defectWorld();
  let seenAtRequeue = null;
  const requeue = async (dir, repo, id) => { seenAtRequeue = readTask(dir, id); return { ok: true }; };
  const t0 = Date.now();
  await run(w, t0, { requeue }); await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.ok(seenAtRequeue, 'requeue was called');
  const ev = seenAtRequeue.history.filter((e) => e.stage === READMIT_STAGE);
  assert.equal(ev.length, 1); assert.match(ev[0].detail, /agent\/t1 had a needs-work verdict \(The change does not do what it says/);
  assert.equal(seenAtRequeue.promptContext.priorVerdict.verdict, 'needs-work');
  assert.match(priorVerdictBlock(seenAtRequeue), /judged it needs-work/);
});

test('a verdict for an older commit is stale: reported, never requeued', async () => {
  const w = defectWorld();
  const old = readTask(w.pipelineDir, 't1').promptContext.priorVerdict.sha;
  w.commitOnBranch('agent/t1', 'a.txt', 'one\nTWO-fixed\nthree\n');
  assert.notEqual(w.head('agent/t1'), old);
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue, env: OFF }); const s = await run(w, t0 + SETTLE_MS + 1000, { requeue, env: OFF });
  assert.equal(s.stale.length, 1); assert.equal(s.requeued.length, 0); assert.equal(calls.length, 0);
});

test('only a chat, manual or worker needs-work verdict that is not main-moved counts', async () => {
  for (const pv of [{ source: 'deterministic' }, { source: 'sweep' }, { kind: 'main-moved' }, { verdict: 'discard' }, { reasons: [] }]) {
    const w = makeWorld();
    w.commitOnBranch('agent/t1', 'a.txt', 'x\n');
    putTask(w.pipelineDir, 't1', 'agent/t1', verdict(w.head('agent/t1'), pv));
    const { calls, requeue } = recorder();
    const t0 = Date.now();
    await run(w, t0, { requeue }); const s = await run(w, t0 + SETTLE_MS + 1000, { requeue });
    assert.equal(s.checked, 0, JSON.stringify(pv)); assert.equal(calls.length, 0);
  }
  assert.equal(defectVerdict({ promptContext: { priorVerdict: verdict('abc', { source: 'manual' }) } }).source, 'manual');
  assert.equal(defectVerdict({ promptContext: { priorVerdict: verdict('abc', { source: 'worker' }) } }).source, 'worker');
  assert.equal(defectVerdict({ promptContext: { priorVerdict: verdict('') } }), null);
});

test('hub children, stacked, pinned and not-pending-merge tasks are never touched', async () => {
  for (const extra of [{ parentHub: 'H' }, { stacked: { branch: 'agent/t1', seq: 1, total: 2 } }, { pinnedWorker: 'w' }, { terminalDisposition: 'merged' }]) {
    const w = defectWorld(extra);
    const { calls, requeue } = recorder();
    const t0 = Date.now();
    await run(w, t0, { requeue }); await run(w, t0 + SETTLE_MS + 1000, { requeue });
    assert.equal(calls.length, 0, JSON.stringify(extra));
  }
});

test('a human-queued or premium task with a chat needs-work verdict IS requeued once, with keepPriority (owner decision 2026-10-30)', async () => {
  for (const extra of [{ humanQueued: true }, { premiumPriority: true }, { humanQueued: true, premiumPriority: true }]) {
    const w = defectWorld(extra);
    const { calls, requeue } = recorder();
    const t0 = Date.now();
    await run(w, t0, { requeue });
    assert.equal(calls.length, 0, 'first sighting only records state');
    const s = await run(w, t0 + SETTLE_MS + 1000, { requeue });
    assert.equal(calls.length, 1, JSON.stringify(extra));
    assert.equal(s.requeued.length, 1);
    assert.equal(calls[0][2], 't1');
    assert.equal(calls[0][3].keepPriority, true, 'the sweep must ask requeueBlockedTask to keep the priority');
  }
});

test('with the REAL requeueBlockedTask the re-admitted premium task lands in pending/ still premium and human-queued', async () => {
  const w = defectWorld({ humanQueued: true, premiumPriority: true, premiumSetBy: 'chat', premiumSetAt: '2026-10-30T00:00:00Z' });
  fs.mkdirSync(path.join(w.pipelineDir, 'queue', 'pending'), { recursive: true });
  const t0 = Date.now();
  await run(w, t0);
  const s = await run(w, t0 + SETTLE_MS + 1000);
  assert.equal(s.errors, 0);
  assert.equal(s.requeued.length, 1);
  const moved = JSON.parse(fs.readFileSync(path.join(w.pipelineDir, 'queue', 'pending', 't1.json'), 'utf8'));
  assert.equal(moved.humanQueued, true);
  assert.equal(moved.premiumPriority, true);
  assert.equal(moved.premiumSetBy, 'chat');
  assert.equal(moved.premiumSetAt, '2026-10-30T00:00:00Z');
  assert.equal(moved.promptContext.priorVerdict.verdict, 'needs-work', 'the reviewer reasons still ride along');
  assert.equal(moved.history.filter((e) => e.stage === READMIT_STAGE).length, 1);
});

test('a branch another live task sits on is never touched', async () => {
  const w = defectWorld();
  putTask(w.pipelineDir, 't2', 'agent/t1', null);   // another live task with an applied commit on the same branch (lib/shared-branch.js)
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue }); await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.equal(calls.length, 0);
});

test('a task already re-admitted once is reported exhausted and not requeued again, even with a new verdict', async () => {
  const w = defectWorld({ history: [{ stage: 'applied', at: 'x', detail: 'agent/t1' }, { stage: READMIT_STAGE, at: 'y', detail: 'earlier' }] });
  assert.equal(countReadmits(readTask(w.pipelineDir, 't1')), 1);
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue, env: OFF }); const s = await run(w, t0 + SETTLE_MS + 1000, { requeue, env: OFF });
  assert.equal(s.exhausted.length, 1); assert.equal(s.requeued.length, 0); assert.equal(calls.length, 0);
});

test('dry-run and off modes change nothing', async () => {
  for (const modeOverride of ['dry-run', 'off']) {
    const w = defectWorld();
    const { calls, requeue } = recorder();
    const before = fs.readFileSync(path.join(w.pipelineDir, 'queue', 'done', 't1.json'), 'utf8');
    const t0 = Date.now();
    await run(w, t0, { requeue, modeOverride }); const s = await run(w, t0 + SETTLE_MS + 1000, { requeue, modeOverride });
    assert.equal(calls.length, 0); assert.equal(fs.readFileSync(path.join(w.pipelineDir, 'queue', 'done', 't1.json'), 'utf8'), before);
    if (modeOverride === 'dry-run') assert.equal(s.requeued[0].dryRun, true);
    else { assert.equal(s.checked, 0); assert.equal(fs.existsSync(path.join(w.pipelineDir, 'queue', STATE_FILE)), false); }
  }
  const w = defectWorld();
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue, dryRun: true }); await run(w, t0 + SETTLE_MS + 1000, { requeue, dryRun: true });
  assert.equal(calls.length, 0);
});

test('a failed requeue counts an error and keeps the state so the next run retries', async () => {
  const w = defectWorld();
  const requeue = async () => ({ ok: false, error: 'collision' });
  const t0 = Date.now();
  await run(w, t0, { requeue });
  const s = await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.equal(s.errors, 1); assert.equal(s.requeued.length, 0);
  assert.ok(readState(w.pipelineDir)['agent/t1']);
});

test('a branch that is gone or already merged is skipped without error', async () => {
  const w = defectWorld();
  git(w.repo, 'push', '-q', 'origin', '--delete', 'agent/t1');
  const s = await run(w, Date.now(), { requeue: async () => ({ ok: true }) });
  assert.equal(s.checked, 0); assert.equal(s.errors, 0);
});

test('git answers are honoured: an unreadable origin head and an empty branch are both skipped', async () => {
  const real = (cwd, args) => { try { return { code: 0, out: execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }; } catch (e) { return { code: e.status || 2, out: String(e.stdout || '') }; } };
  const stub = (override) => (cwd, args) => override(args) || real(cwd, args);
  const w = defectWorld();
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  const noHead = stub((a) => (a[0] === 'rev-parse' ? { code: 1, out: '' } : null));
  let s = await run(w, t0, { requeue, git: noHead, fetch: false }); s = await run(w, t0 + SETTLE_MS + 1000, { requeue, git: noHead, fetch: false });
  assert.equal(s.checked, 0); assert.equal(s.stale.length, 0); assert.equal(calls.length, 0);
  const notAhead = stub((a) => (a[0] === 'rev-list' ? { code: 0, out: '0\n' } : null));
  s = await run(w, t0, { requeue, git: notAhead, fetch: false }); s = await run(w, t0 + SETTLE_MS + 1000, { requeue, git: notAhead, fetch: false });
  assert.equal(s.checked, 0); assert.equal(calls.length, 0);
});

test('a real branch with no commits ahead of main (already merged) is skipped', async () => {
  const w = makeWorld();
  git(w.repo, 'push', '-q', 'origin', 'main:refs/heads/agent/t1');
  putTask(w.pipelineDir, 't1', 'agent/t1', verdict(w.head('agent/t1')));
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue }); const s = await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.equal(s.checked, 0); assert.equal(calls.length, 0);
});

test('a new verdict on the same head restarts the settling period', async () => {
  const w = defectWorld();
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue });
  const file = path.join(w.pipelineDir, 'queue', 'done', 't1.json');
  const task = JSON.parse(fs.readFileSync(file, 'utf8'));
  task.promptContext.priorVerdict.at = '2026-10-25T00:00:00Z';   // re-verified: same head, newer verdict
  fs.writeFileSync(file, JSON.stringify(task, null, 2));
  const s = await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.equal(s.observed.length, 1); assert.equal(s.requeued.length, 0); assert.equal(calls.length, 0);
});

test('the mode comes from AGENT_MANAGER_DEFECT_READMIT and defaults to dry-run', async () => {
  const saved = process.env.AGENT_MANAGER_DEFECT_READMIT;
  try {
    const modeOf = async (value) => {
      if (value === undefined) delete process.env.AGENT_MANAGER_DEFECT_READMIT; else process.env.AGENT_MANAGER_DEFECT_READMIT = value;
      const w = defectWorld();
      return (await sweepBranchDefects({ pipelineDir: w.pipelineDir, repoRoot: w.repo, mainBranch: 'main', now: Date.now() })).mode;
    };
    assert.equal(await modeOf(undefined), 'dry-run');
    assert.equal(await modeOf('on'), 'on');
    assert.equal(await modeOf('off'), 'off');
    assert.equal(await modeOf('banana'), 'dry-run');
  } finally {
    if (saved === undefined) delete process.env.AGENT_MANAGER_DEFECT_READMIT; else process.env.AGENT_MANAGER_DEFECT_READMIT = saved;
  }
});

test('a worker needs-work verdict is observed, settled and requeued once; a second one on the new head is exhausted', async () => {
  const w = makeWorld();
  w.commitOnBranch('agent/t1', 'a.txt', 'one\nTWO\nthree\n');
  putTask(w.pipelineDir, 't1', 'agent/t1', verdict(w.head('agent/t1'), { source: 'worker', reasons: ['automated check: the branch changes code (a.txt) but touches no test'] }));
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  const first = await run(w, t0, { requeue });
  assert.equal(first.observed.length, 1); assert.equal(first.requeued.length, 0);
  const second = await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.equal(second.requeued.length, 1); assert.equal(calls.length, 1);
  assert.equal(countReadmits(readTask(w.pipelineDir, 't1')), 1);
  // the redrafted branch comes back needs-work from the worker on its new head: left in place, reported exhausted
  w.commitOnBranch('agent/t1', 'a.txt', 'one\nTHREE\nthree\n');
  const t = readTask(w.pipelineDir, 't1');
  t.promptContext.priorVerdict = verdict(w.head('agent/t1'), { source: 'worker' });
  fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'done', 't1.json'), JSON.stringify(t, null, 2));
  queueEvents.append(w.pipelineDir, { type: 'verdict_recorded', branch: 'agent/t1', sha: w.head('agent/t1'), verdict: 'needs-work', source: 'worker' });   // the dashboard announces a recorded verdict
  const third = await run(w, t0 + 2 * SETTLE_MS + 5000, { requeue });
  assert.equal(third.exhausted.length, 1); assert.equal(third.requeued.length, 0); assert.equal(calls.length, 1);
});


// ---- ADR-0024: driven by the queue-events journal (HUB0330 piece 5) ----
function countingFs() {
  const readdirs = [];
  const impl = { ...fs, readdirSync: (p, ...rest) => { readdirs.push(String(p)); return fs.readdirSync(p, ...rest); } };
  return { impl, doneListings: () => readdirs.filter((d) => /queue[\\/]done$/.test(d)).length };
}
function gitCounter() {
  const calls = [];
  const fn = (repoRoot, args) => {
    calls.push(args.join(' '));
    try { return { code: 0, out: execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }; } catch (e) { return { code: typeof e.status === 'number' ? e.status : 2, out: String(e.stdout || '') }; }
  };
  fn.calls = calls;
  return fn;
}
const announce = (w, id, branch = `agent/${id}`) => queueEvents.append(w.pipelineDir, { type: 'verdict_recorded', branch, sha: w.head(branch), verdict: 'needs-work', source: 'chat' });
function twoTasks() {
  const w = makeWorld();
  for (const id of ['t1', 't2']) {
    w.commitOnBranch(`agent/${id}`, 'a.txt', `one\nTWO-${id}\nthree\n`);
    putTask(w.pipelineDir, id, `agent/${id}`, verdict(w.head(`agent/${id}`)));
  }
  return w;
}

test('journal mode: the first run scans done/, then an idle run lists nothing and makes no git call at all', async () => {
  const w = twoTasks();
  const c = countingFs();
  const first = await run(w, Date.now(), { fsImpl: c.impl, git: gitCounter() });
  assert.deepEqual([first.journal.fullScan, first.observed.length], [true, 2]);
  assert.equal(c.doneListings(), 1);
  const g = gitCounter();
  // both first sightings are still waiting for their second look, so this is NOT idle yet: settle them first
  const settled = await run(w, Date.now() + SETTLE_MS + 1000, { fsImpl: c.impl, git: g, requeue: recorder().requeue });
  assert.equal(settled.requeued.length, 2);
  const g2 = gitCounter();
  const idle = await run(w, Date.now() + 2 * SETTLE_MS, { fsImpl: c.impl, git: g2 });
  assert.deepEqual([idle.journal.idle, idle.journal.fullScan, idle.checked], [true, false, 0]);
  assert.equal(c.doneListings(), 1, 'the idle run made ZERO readdirSync calls on done/');
  assert.deepEqual(g2.calls, [], 'and no git call, so no fetch');
});

test('journal mode: a verdict_recorded event examines only the task it names', async () => {
  const w = makeWorld();
  for (const id of ['t1', 't2']) { w.commitOnBranch(`agent/${id}`, 'a.txt', `one\nTWO-${id}\nthree\n`); putTask(w.pipelineDir, id, `agent/${id}`, null); }
  const t0 = Date.now();
  const first = await run(w, t0, {});                                                // full scan: no verdict on either task yet
  assert.equal(first.observed.length, 0);
  for (const id of ['t1', 't2']) { const t = readTask(w.pipelineDir, id); t.promptContext.priorVerdict = verdict(w.head(`agent/${id}`)); fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'done', `${id}.json`), JSON.stringify(t)); }
  announce(w, 't1');                                                                 // only t1 is announced
  const s = await run(w, t0 + 1000, {});
  assert.deepEqual([s.journal.eventRun, s.journal.fullScan, s.checked], [true, false, 1]);
  assert.deepEqual(s.observed.map((o) => o.id), ['t1']);
});

test('journal mode: a first sighting is re-examined after SETTLE_MS with no new event and then requeued', async () => {
  const w = defectWorld();
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  const first = await run(w, t0, { requeue });
  assert.equal(first.observed.length, 1);
  const early = await run(w, t0 + SETTLE_MS / 2, { requeue });
  assert.deepEqual([early.settling.length, calls.length], [1, 0], 'still settling, not idle: the pending sighting keeps the sweep looking');
  const second = await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.deepEqual([second.requeued.length, calls.length], [1, 1]);
});

test('journal mode: a verdict the reconcile scan finds that no event announced is counted; an announced one and the first run are not', async () => {
  const t0 = Date.now();
  // the first run finds a verdict made before the journal existed: that is the catch-up, never a correction
  const pre = defectWorld();
  const preFirst = await run(pre, t0, {});
  assert.deepEqual([preFirst.journal.fullScan, preFirst.observed.length, preFirst.journal.corrections], [true, 1, 0]);
  // a verdict stamped without any event, found only by the safety-net scan 31 minutes later
  const w = makeWorld();
  w.commitOnBranch('agent/t1', 'a.txt', 'one\nTWO\nthree\n');
  putTask(w.pipelineDir, 't1', 'agent/t1', null);
  const first = await run(w, t0, {});
  assert.equal(first.journal.corrections, 0, 'the first run is the catch-up, not a reconcile');
  const t = readTask(w.pipelineDir, 't1'); t.promptContext.priorVerdict = verdict(w.head('agent/t1')); fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'done', 't1.json'), JSON.stringify(t));
  const second = await run(w, t0 + 31 * 60 * 1000, {});
  assert.deepEqual([second.journal.fullScan, second.observed.length, second.journal.corrections], [true, 1, 1]);
  assert.deepEqual(queueEvents.readCorrections(w.pipelineDir).byConsumer, { 'defect-readmit': 1 });
  // the same stamp WITH its event is found by the event run, so the reconcile scan later counts nothing
  const v = makeWorld();
  v.commitOnBranch('agent/t1', 'a.txt', 'one\nTWO\nthree\n');
  putTask(v.pipelineDir, 't1', 'agent/t1', null);
  await run(v, t0, {});
  const t2 = readTask(v.pipelineDir, 't1'); t2.promptContext.priorVerdict = verdict(v.head('agent/t1')); fs.writeFileSync(path.join(v.pipelineDir, 'queue', 'done', 't1.json'), JSON.stringify(t2));
  announce(v, 't1');
  const viaEvent = await run(v, t0 + 1000, {});
  assert.deepEqual([viaEvent.observed.length, viaEvent.journal.corrections], [1, 0]);
  const reconcile = await run(v, t0 + 31 * 60 * 1000, {});
  assert.equal(reconcile.journal.corrections, 0);
});

test('journal mode: an event for a task whose priorVerdict is not stamped yet is read again, then examined once the stamp lands', async () => {
  const w = makeWorld();
  w.commitOnBranch('agent/t1', 'a.txt', 'one\nTWO\nthree\n');
  putTask(w.pipelineDir, 't1', 'agent/t1', null);                                    // the verdict is recorded, the owning task not stamped yet
  await run(w, Date.now() - 31 * 60 * 1000, {});                                     // first run: full scan consumes the scan state, nothing to see
  announce(w, 't1');
  const early = await run(w, Date.now(), {});
  assert.equal(early.observed.length, 0);
  const t = readTask(w.pipelineDir, 't1'); t.promptContext.priorVerdict = verdict(w.head('agent/t1')); fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'done', 't1.json'), JSON.stringify(t));
  const later = await run(w, Date.now() + 1000, {});
  assert.equal(later.observed.length, 1, 'the same event was delivered again and now finds the stamp');
});

test('AGENT_MANAGER_QUEUE_EVENTS=off is the old behaviour: a full listing and a fetch every run, and no journal files', async () => {
  const w = twoTasks();
  const c = countingFs();
  const g = gitCounter();
  for (let i = 0; i < 3; i++) await run(w, Date.now() + i * 1000, { env: OFF, fsImpl: c.impl, git: g });
  assert.equal(c.doneListings(), 3);
  assert.equal(g.calls.filter((x) => x.startsWith('fetch')).length, 3);
  assert.equal(fs.existsSync(path.join(w.pipelineDir, 'queue-events')), false);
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

test('no candidate: no git call at all, no state file is created, and the summary is the usual empty one', async () => {
  const w = makeWorld();
  const spy = gitSpy();
  putTask(w.pipelineDir, 'plain', 'agent/plain', null);                    // pending-merge but no defect verdict
  putTask(w.pipelineDir, 'hubchild', 'agent/hubchild', verdict('abc'), { parentHub: 'H' });   // a verdict, but a hub child: not eligible
  const s = await run(w, Date.now(), { git: spy.git });
  assert.deepStrictEqual(spy.calls, []);
  assert.strictEqual(s.checked, 0);
  assert.deepStrictEqual([s.observed, s.settling, s.stale, s.requeued, s.exhausted], [[], [], [], [], []]);
  assert.strictEqual(fs.existsSync(path.join(w.pipelineDir, 'queue', STATE_FILE)), false);
  const empty = await run(makeWorld(), Date.now(), { git: spy.git });
  assert.strictEqual(empty.checked, 0);
  assert.deepStrictEqual(spy.calls, []);
});

test('one candidate fetches exactly once, before any other git call; two candidates still once; fetch:false never', async () => {
  const w = defectWorld();
  const spy = gitSpy();
  await run(w, Date.now(), { git: spy.git });
  assert.strictEqual(spy.fetches(), 1);
  assert.deepStrictEqual(spy.calls[0], ['fetch', '-q', 'origin']);
  assert.ok(spy.calls.length > 1);
  const w2 = makeWorld();
  for (const id of ['t1', 't2']) { w2.commitOnBranch(`agent/${id}`, 'a.txt', `${id}\n`); putTask(w2.pipelineDir, id, `agent/${id}`, verdict(w2.head(`agent/${id}`))); }
  const spy2 = gitSpy();
  const two = await run(w2, Date.now(), { git: spy2.git });
  assert.strictEqual(spy2.fetches(), 1);
  assert.strictEqual(two.checked, 2);                                      // both candidates are examined after the one fetch
  const spy3 = gitSpy();
  await run(defectWorld(), Date.now(), { git: spy3.git, fetch: false });
  assert.strictEqual(spy3.fetches(), 0);
  assert.ok(spy3.calls.length > 0);
});

test('a leftover state entry with no candidate any more is cleared; an unchanged state is not rewritten', async () => {
  const w = makeWorld();
  const statePath = path.join(w.pipelineDir, 'queue', STATE_FILE);
  fs.writeFileSync(statePath, JSON.stringify({ 'agent/gone': { sha: 'x', firstSeenAt: '2026-10-01T00:00:00Z' } }));
  await run(w, Date.now(), { git: gitSpy().git });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(statePath, 'utf8')), {});
  const old = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(statePath, old, old);
  await run(w, Date.now(), { git: gitSpy().git });                         // empty and unchanged
  assert.strictEqual(fs.statSync(statePath).mtimeMs, old.getTime());
  const c = defectWorld();
  const t0 = Date.now();
  await run(c, t0);
  const cs = path.join(c.pipelineDir, 'queue', STATE_FILE);
  fs.utimesSync(cs, old, old);
  await run(c, t0 + 1000);                                                 // the same observation again: identical state
  assert.strictEqual(fs.statSync(cs).mtimeMs, old.getTime());
  await run(c, t0 + SETTLE_MS + 5000);                                     // now it acts: the state changes (the entry is removed on requeue or kept)
  assert.ok(readState(c.pipelineDir) !== undefined);
});

// The pool-rescan early return (no candidate left after the cheap filters) must still finish the journal work, or the first scan is never recorded and every run is a full scan.
test('journal mode: a run with no candidate still stamps the scan and consumes its events, so the next run is idle', async () => {
  const w = makeWorld();
  putTask(w.pipelineDir, 'plain', 'agent/plain', null);                    // pending-merge but no defect verdict: not a candidate
  const g = gitCounter();
  const t0 = Date.now();
  const first = await run(w, t0, { git: g });
  assert.deepEqual([first.journal.fullScan, first.checked], [true, 0]);
  assert.equal(fs.existsSync(path.join(w.pipelineDir, 'queue-events', 'defect-readmit.scan.json')), true, 'the full scan was recorded');
  queueEvents.append(w.pipelineDir, { type: 'verdict_recorded', branch: 'agent/ghost', sha: 'x', verdict: 'needs-work', source: 'chat' });   // an event naming a task that is not in done/: nothing to examine, and not held either
  const second = await run(w, t0 + 1000, { git: g });
  assert.equal(second.journal.fullScan, false, 'no second full scan');
  assert.deepEqual(queueEvents.drain(w.pipelineDir, 'defect-readmit').events, [], 'and the event was consumed');
  const third = await run(w, t0 + 2000, { git: g });
  assert.equal(third.journal.idle, true);
  assert.deepEqual(g.calls, [], 'no git call, so no fetch, in any of the three runs');
});

// ---- the verdict store as a fallback (2026-11-07): a task whose priorVerdict stamp was lost still gets its redraft ----

const putStore = (w, branch, bySha) => fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'branch-verdicts.json'), JSON.stringify({ [branch]: bySha }));
const storeEntry = (over = {}) => ({ verdict: 'needs-work', source: 'worker', reasons: ['Automated check: it changes code but touches no test.'], verifiedAt: '2026-11-04T08:56:54Z', ...over });
function unstampedWorld(entryOver = null, shaOf = (w) => w.head('agent/t1')) {
  const w = makeWorld();
  w.commitOnBranch('agent/t1', 'a.txt', 'one\nTWO\nthree\n');
  putTask(w.pipelineDir, 't1', 'agent/t1', null);
  if (entryOver !== undefined && entryOver !== null) putStore(w, 'agent/t1', { [shaOf(w)]: storeEntry(entryOver) });
  return w;
}
async function settledRun(w, extra = {}) {
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  const s1 = await run(w, t0, { requeue, ...extra });
  const s3 = await run(w, t0 + SETTLE_MS + 1000, { requeue, ...extra });
  return { s1, s3, calls };
}

test('store fallback: a task with no stamp is redrafted from the verdict recorded for the current head, and the reasons are stamped onto the task', async () => {
  const w = unstampedWorld({});
  const first = await run(w, Date.now(), { requeue: async () => ({ ok: true }) });
  assert.equal(readState(w.pipelineDir)['agent/t1'].verdictAt, '2026-11-04T08:56:54Z', 'the settle state keys on the time of the verdict in the store');
  assert.equal(first.observed.length, 1);
  const w2 = unstampedWorld({});
  const { s1, s3, calls } = await settledRun(w2);
  assert.equal(s1.observed.length, 1);
  assert.deepEqual(s1.fromStore, [{ id: 't1', branch: 'agent/t1' }]);
  assert.equal(s3.requeued.length, 1); assert.equal(calls.length, 1);
  const pv = readTask(w2.pipelineDir, 't1').promptContext.priorVerdict;
  assert.equal(pv.verdict, 'needs-work'); assert.equal(pv.source, 'worker'); assert.equal(pv.sha, w2.head('agent/t1')); assert.equal(pv.branch, 'agent/t1');
  assert.match(pv.reasons[0], /touches no test/);
  assert.match(priorVerdictBlock(readTask(w2.pipelineDir, 't1')), /touches no test/, 'the redraft prompt carries the reasons');
  assert.ok(readTask(w2.pipelineDir, 't1').history.some((h) => h.stage === READMIT_STAGE));
});

test('store fallback: chat and manual verdicts count too', async () => {
  for (const source of ['chat', 'manual']) {
    const w = unstampedWorld({ source });
    const { s3 } = await settledRun(w);
    assert.equal(s3.requeued.length, 1, source);
  }
});

test('store fallback: nothing happens for a verdict that is not a current defect verdict', async () => {
  const cases = {
    'older head': (w) => putStore(w, 'agent/t1', { [`${'0'.repeat(40)}`]: storeEntry() }),
    'merge verdict': (w) => putStore(w, 'agent/t1', { [w.head('agent/t1')]: storeEntry({ verdict: 'merge' }) }),
    'hold verdict': (w) => putStore(w, 'agent/t1', { [w.head('agent/t1')]: storeEntry({ verdict: 'hold' }) }),
    'deterministic source': (w) => putStore(w, 'agent/t1', { [w.head('agent/t1')]: storeEntry({ source: 'deterministic' }) }),
    'main-moved kind': (w) => putStore(w, 'agent/t1', { [w.head('agent/t1')]: storeEntry({ kind: 'main-moved' }) }),
    'no reasons': (w) => putStore(w, 'agent/t1', { [w.head('agent/t1')]: storeEntry({ reasons: [] }) }),
    'blank reasons': (w) => putStore(w, 'agent/t1', { [w.head('agent/t1')]: storeEntry({ reasons: ['  ', 5] }) }),
    'another branch': (w) => putStore(w, 'agent/other', { [w.head('agent/t1')]: storeEntry() }),
    'garbled store': (w) => fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'branch-verdicts.json'), '{not json'),
    'no store': () => {},
  };
  for (const [why, setup] of Object.entries(cases)) {
    const w = unstampedWorld(null);
    setup(w);
    const { s1, s3, calls } = await settledRun(w);
    assert.equal(calls.length, 0, why); assert.equal(s1.observed.length, 0, why); assert.equal(s3.fromStore.length, 0, why);
    assert.equal(readTask(w.pipelineDir, 't1').promptContext.priorVerdict, undefined, why);
  }
});

test('store fallback: only the verdict for the CURRENT head counts, whatever an older head had', async () => {
  const old = '1'.repeat(40);
  const cases = {
    'merge now': { verdict: 'merge' }, 'hold now': { verdict: 'hold' }, 'discard now': { verdict: 'discard' },
    'deterministic now': { source: 'deterministic' }, 'main-moved now': { kind: 'main-moved' }, 'no reasons now': { reasons: [] },
  };
  for (const [why, over] of Object.entries(cases)) {
    const w = unstampedWorld(null);
    putStore(w, 'agent/t1', { [old]: storeEntry(), [w.head('agent/t1')]: storeEntry(over) });      // the older head qualifies, so the task is looked at; the current head does not
    const { s3, calls } = await settledRun(w);
    assert.equal(calls.length, 0, why); assert.equal(s3.fromStore.length, 0, why);
  }
});

test('store fallback: a store that holds no defect verdict for the branch costs no git call', async () => {
  const w = unstampedWorld(null);
  putStore(w, 'agent/t1', { [w.head('agent/t1')]: storeEntry({ verdict: 'merge' }), [`${'2'.repeat(40)}`]: storeEntry({ source: 'deterministic' }) });
  const gitCalls = [];
  const counting = (repo, args) => { gitCalls.push(args[0]); return { code: 0, out: '' }; };
  await settledRun(w, { git: counting });
  assert.deepEqual(gitCalls, []);
});

test('store fallback: a task whose promptContext is not an object is skipped quietly, without an error', async () => {
  const w = unstampedWorld({});
  const t = readTask(w.pipelineDir, 't1'); t.promptContext = 'plain text'; fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'done', 't1.json'), JSON.stringify(t));
  const { s3, calls } = await settledRun(w);
  assert.equal(calls.length, 0); assert.equal(s3.errors, 0);
});

test('store fallback: a task WITH a stamp uses the stamp, not the store', async () => {
  const w = defectWorld();
  putStore(w, 'agent/t1', { [w.head('agent/t1')]: storeEntry({ reasons: ['STORE REASON'] }) });
  const { s1, s3, calls } = await settledRun(w);
  assert.deepEqual(s1.fromStore, []); assert.equal(s3.requeued.length, 1); assert.equal(calls.length, 1);
  assert.match(readTask(w.pipelineDir, 't1').promptContext.priorVerdict.reasons[0], /does not do what it says/);
});

test('store fallback: a dry run records what it saw and changes no task', async () => {
  const w = unstampedWorld({});
  const before = fs.readFileSync(path.join(w.pipelineDir, 'queue', 'done', 't1.json'), 'utf8');
  const { s1, s3, calls } = await settledRun(w, { modeOverride: 'dry-run' });
  assert.equal(s1.fromStore.length, 1); assert.equal(s3.requeued.length, 1); assert.equal(s3.requeued[0].dryRun, true); assert.equal(calls.length, 0);
  assert.equal(fs.readFileSync(path.join(w.pipelineDir, 'queue', 'done', 't1.json'), 'utf8'), before);
});

test('store fallback: a task whose promptContext is not an object is left alone, and an already re-admitted task is exhausted', async () => {
  const w = unstampedWorld({});
  const t = readTask(w.pipelineDir, 't1'); t.promptContext = 'plain text'; fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'done', 't1.json'), JSON.stringify(t));
  const { calls } = await settledRun(w);
  assert.equal(calls.length, 0);
  const w2 = unstampedWorld({});
  const t2 = readTask(w2.pipelineDir, 't1'); t2.history.push({ stage: READMIT_STAGE, at: 'x', detail: 'once' }); fs.writeFileSync(path.join(w2.pipelineDir, 'queue', 'done', 't1.json'), JSON.stringify(t2));
  const r = await settledRun(w2, { env: OFF });
  assert.equal(r.calls.length, 0); assert.equal(r.s3.exhausted.length, 1);
});

test('storeDefectVerdict: the shape a stamped verdict has, nothing for anything else', () => {
  const { storeDefectVerdict } = require('./branch-defect-readmit-sweep.js');
  const store = { b: { s1: storeEntry({ reasons: ['x'.repeat(2000), 'second'] }) } };
  const pv = storeDefectVerdict(store, 'b', 's1');
  assert.deepEqual(Object.keys(pv).sort(), ['at', 'branch', 'reasons', 'sha', 'source', 'verdict']);
  assert.equal(pv.reasons[0].length, 1500); assert.equal(pv.at, '2026-11-04T08:56:54Z');
  assert.equal(storeDefectVerdict(store, 'b', 's2'), null); assert.equal(storeDefectVerdict(null, 'b', 's1'), null); assert.equal(storeDefectVerdict(store, 'zz', 's1'), null);
  assert.equal(defectVerdict({ promptContext: { priorVerdict: pv } }) !== null, true, 'and the sweep accepts it as a stamped verdict');
});

// ---- a worker verdict that rests only on named checks waits for a re-verification when the checks changed after it ----
const sweepMod = require('./branch-defect-readmit-sweep.js');
const SIZE_ONLY = 'Automated check (touched tests and conflict check only; the whole suite, mutation checks and reading the code were not done): 1 touched test(s) fail on the branch and not on origin/main: check: size-ratchet';
const TEST_FAIL = 'Automated check (touched tests and conflict check only; the whole suite, mutation checks and reading the code were not done): 2 touched test(s) fail on the branch and not on origin/main: src/a.test.js, check: size-ratchet';

test('checkOnlyVerdict: only a worker verdict whose every reason is a failing named check', () => {
  const v = (reasons, source = 'worker') => ({ verdict: 'needs-work', source, reasons });
  assert.equal(sweepMod.checkOnlyVerdict(v([SIZE_ONLY])), true);
  assert.equal(sweepMod.checkOnlyVerdict(v([SIZE_ONLY.replace('check: size-ratchet', 'check: size-ratchet, check: lint')])), true);
  assert.equal(sweepMod.checkOnlyVerdict(v([TEST_FAIL])), false, 'a failing test file beside the check is a real defect');
  assert.equal(sweepMod.checkOnlyVerdict(v([SIZE_ONLY, 'The change does not do what it says.'])), false);
  assert.equal(sweepMod.checkOnlyVerdict(v(['The change does not do what it says.'])), false);
  assert.equal(sweepMod.checkOnlyVerdict(v([SIZE_ONLY], 'chat')), false, 'a person or the Needs-Work worker said so: acted on as before');
  assert.equal(sweepMod.checkOnlyVerdict(v([SIZE_ONLY], 'manual')), false);
  assert.equal(sweepMod.checkOnlyVerdict(v([])), false);
  assert.equal(sweepMod.checkOnlyVerdict(null), false);
});

test('checksChangedAtMs: the commit time of the newest commit on main touching package.json or scripts; null when git cannot say', () => {
  const calls = [];
  const git = (root, args) => { calls.push(args); return { code: 0, out: '1795000000\n' }; };
  assert.equal(sweepMod.checksChangedAtMs(git, '/r', 'main'), 1795000000000);
  assert.deepEqual(calls[0], ['log', '-1', '--format=%ct', 'origin/main', '--', 'package.json', 'scripts']);
  assert.equal(sweepMod.checksChangedAtMs(() => ({ code: 1, out: '' }), '/r', 'main'), null);
  assert.equal(sweepMod.checksChangedAtMs(() => ({ code: 0, out: '' }), '/r', 'main'), null);
  assert.equal(sweepMod.checksChangedAtMs(() => { throw new Error('boom'); }, '/r', 'main'), null);
});

// A world whose main has a scripts/ commit at a known time, and a task with a worker verdict recorded before or after it.
function checkWorld(verdictAt, reasons, source = 'worker') {
  const w = makeWorld();
  fs.mkdirSync(path.join(w.repo, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(w.repo, 'scripts', 'check.js'), '// the check\n');
  git(w.repo, 'add', '.');
  execFileSync('git', ['commit', '-q', '-m', 'the check changes'], { cwd: w.repo, env: { ...process.env, GIT_COMMITTER_DATE: '2026-11-30T00:36:00Z', GIT_AUTHOR_DATE: '2026-11-30T00:36:00Z' } });
  git(w.repo, 'push', '-q', 'origin', 'main');
  w.commitOnBranch('agent/t1', 'a.txt', 'one\nTWO\nthree\n');
  putTask(w.pipelineDir, 't1', 'agent/t1', verdict(w.head('agent/t1'), { source, at: verdictAt, reasons }));
  return w;
}

test('a check-only worker verdict recorded BEFORE the checks last changed is reported as recheck and never requeued', async () => {
  const w = checkWorld('2026-11-29T22:45:54Z', [SIZE_ONLY]);
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue, env: OFF }); const s = await run(w, t0 + SETTLE_MS + 1000, { requeue, env: OFF });
  assert.deepEqual(s.recheck, [{ id: 't1', branch: 'agent/t1' }]);
  assert.equal(s.requeued.length, 0); assert.equal(calls.length, 0);
  assert.equal((readTask(w.pipelineDir, 't1').history || []).some((h) => h.stage === READMIT_STAGE), false);
});

test('a check-only worker verdict recorded AFTER the checks last changed is requeued as before', async () => {
  const w = checkWorld('2026-11-30T00:40:00Z', [SIZE_ONLY]);
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue, env: OFF }); const s = await run(w, t0 + SETTLE_MS + 1000, { requeue, env: OFF });
  assert.equal(s.recheck.length, 0); assert.equal(s.requeued.length, 1); assert.equal(calls.length, 1);
});

test('an old verdict that names a failing test, or comes from a person, is requeued as before', async () => {
  for (const [reasons, source] of [[[TEST_FAIL], 'worker'], [[SIZE_ONLY], 'chat'], [[SIZE_ONLY, 'It also breaks the retry.'], 'worker']]) {
    const w = checkWorld('2026-11-29T22:45:54Z', reasons, source);
    const { calls, requeue } = recorder();
    const t0 = Date.now();
    await run(w, t0, { requeue, env: OFF }); const s = await run(w, t0 + SETTLE_MS + 1000, { requeue, env: OFF });
    assert.equal(s.recheck.length, 0, source); assert.equal(calls.length, 1, `${source} ${reasons.length}`);
  }
});

// The journal consumer: a verdict_recorded event names the task to examine; a refused one (the writer's decideVerdictWrite refused it, nothing was written) must not.
test('a verdict_recorded event naming a branch makes the run examine that task (protected case)', async () => {
  const w = defectWorld();
  const t0 = Date.now();
  await run(w, t0, { env: {} });                                   // first run: full scan, writes the scan stamp
  queueEvents.append(w.pipelineDir, { type: 'verdict_recorded', branch: 'agent/t1', sha: w.head('agent/t1'), verdict: 'needs-work', source: 'chat' });
  const s = await run(w, t0 + 1000, { env: {} });
  assert.equal(s.journal.fullScan, false);
  assert.equal(s.journal.eventRun, true);
  assert.equal(s.checked, 1);
});

test('a refused verdict_recorded event is ignored: the task is not examined and the run is not an event run', async () => {
  // no verdict on the task, so the first run leaves no pending sighting that would be examined anyway
  const w = makeWorld();
  w.commitOnBranch('agent/t1', 'a.txt', 'one\nTWO\nthree\n');
  putTask(w.pipelineDir, 't1', 'agent/t1', null);
  const t0 = Date.now();
  await run(w, t0, { env: {} });
  queueEvents.append(w.pipelineDir, { type: 'verdict_recorded', branch: 'agent/t1', sha: w.head('agent/t1'), verdict: 'needs-work', source: 'chat', refused: true, reason: 'hold', taskId: null });
  const s = await run(w, t0 + 1000, { env: {} });
  assert.equal(s.journal.fullScan, false);
  assert.equal(s.journal.eventRun, false);
  assert.equal(s.checked, 0);
});

// Same as git() but returns the sweep's { code, out } shape, so a test can hook the sweep's own git calls.
const realGit = (cwd, args) => { try { return { code: 0, out: git(cwd, ...args) }; } catch (e) { return { code: typeof e.status === 'number' ? e.status : 2, out: String(e.stdout || '') }; } };

test('the pre-pass keeps only small fields per candidate: no candidate holds the record or its history', () => {
  const task = { id: 't9', terminalDisposition: 'pending-merge', promptContext: { rawText: 'fix it', priorVerdict: verdict('abc') },
    history: [{ stage: 'applied', at: 'x', detail: 'agent/t9' }, { stage: READMIT_STAGE, at: 'y', detail: 'earlier' }] };
  const c = slimCandidate('t9.json', '/made/up/t9.json', task, defectVerdict(task), 'agent/t9');
  assert.deepEqual(Object.keys(c).sort(), ['branch', 'id', 'name', 'filePath', 'pv', 'readmits'].sort());
  assert.equal('task' in c, false);
  assert.equal(JSON.stringify(c).includes('fix it'), false, 'the raw task text is not carried');
  assert.equal(c.readmits, 1);
  assert.equal(c.pv.sha, 'abc');
});

test('a stamp lost from the task is recovered from the verdict store at the current head', async () => {
  const w = makeWorld();
  w.commitOnBranch('agent/t1', 'a.txt', 'one\nTWO\nthree\n');
  putTask(w.pipelineDir, 't1', 'agent/t1', null);
  fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'branch-verdicts.json'), JSON.stringify({ 'agent/t1': { [w.head('agent/t1')]: { verdict: 'needs-work', source: 'worker', reasons: ['The change does not do what it says.'], verifiedAt: '2026-10-24T00:00:00Z' } } }));
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue, env: OFF });
  const s = await run(w, t0 + SETTLE_MS + 1000, { requeue, env: OFF });
  assert.equal(s.requeued.length, 1); assert.equal(calls.length, 1);
  assert.equal(s.fromStore.length, 1);
});

test('a record removed between the pre-pass and the requeue is skipped as gone', async () => {
  const w = defectWorld();
  const file = path.join(w.pipelineDir, 'queue', 'done', 't1.json');
  let armed = false;
  const gitHook = (cwd, args) => { if (armed && args[0] === 'rev-parse') { armed = false; fs.unlinkSync(file); } return realGit(cwd, args); };
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue, git: gitHook, env: OFF });
  armed = true;
  const s = await run(w, t0 + SETTLE_MS + 1000, { requeue, git: gitHook, env: OFF });
  assert.equal(s.skipped.gone, 1); assert.equal(s.requeued.length, 0); assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(file), false);
});

test('a record changed between the pre-pass and the requeue is skipped as changed and not overwritten', async () => {
  const w = defectWorld();
  const file = path.join(w.pipelineDir, 'queue', 'done', 't1.json');
  const edited = { ...readTask(w.pipelineDir, 't1'), promptContext: { rawText: 'changed by someone else', priorVerdict: verdict('0000000000000000000000000000000000000000') } };
  const after = JSON.stringify(edited, null, 2);
  let armed = false;
  const gitHook = (cwd, args) => { if (armed && args[0] === 'rev-parse') { armed = false; fs.writeFileSync(file, after); } return realGit(cwd, args); };
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue, git: gitHook, env: OFF });
  armed = true;
  const s = await run(w, t0 + SETTLE_MS + 1000, { requeue, git: gitHook, env: OFF });
  assert.equal(s.skipped.changed, 1); assert.equal(s.requeued.length, 0); assert.equal(calls.length, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), after, 'the changed record is left as it was');
});

test('a needs-work original linked to an open repair is held: no requeue, branch kept, one row naming the repair', async () => {
  for (const status of ['pending', 'coordinating']) {
    const w = defectWorld({ links: [{ kind: 'repaired-by', taskId: 'R1' }] });
    fs.mkdirSync(path.join(w.pipelineDir, 'queue', 'pending'), { recursive: true });
    fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'pending', 'R1.json'), JSON.stringify({ id: 'R1', status }));
    const { calls, requeue } = recorder();
    const t0 = Date.now();
    await run(w, t0, { requeue });
    const s = await run(w, t0 + SETTLE_MS + 1000, { requeue });
    await run(w, t0 + 2 * SETTLE_MS + 2000, { requeue });
    assert.equal(calls.length, 0, status);
    assert.equal(s.held.length, 1, status);
    assert.ok(w.head('agent/t1'), 'branch still on origin');
    const rows = readTask(w.pipelineDir, 't1').history.filter((e) => e.stage === 'defect-readmit-held');
    assert.equal(rows.length, 1, status);
    assert.match(rows[0].detail, /R1/);
  }
});

test('a repair that a lane is building (its record in the lane folder, a work log of the same name) holds the original', async () => {
  const w = defectWorld({ links: [{ kind: 'repaired-by', taskId: 'R1' }] });
  const put = (dir, rec) => { fs.mkdirSync(path.join(w.pipelineDir, 'queue', ...dir), { recursive: true }); fs.writeFileSync(path.join(w.pipelineDir, 'queue', ...dir, 'R1.json'), JSON.stringify(rec)); };
  put(['worklogs'], { taskId: 'R1', tiers: [] });
  put(['drafting', 'worker-1'], { id: 'R1', status: 'drafting' });
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue });
  const s = await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.equal(calls.length, 0);
  assert.equal(s.held.length, 1);
  assert.match(readTask(w.pipelineDir, 't1').history.find((e) => e.stage === 'defect-readmit-held').detail, /R1 is drafting/);
});

test('a repair that is already done, in a drafting lane folder, releases the original: the lane folder is read', async () => {
  const w = defectWorld({ links: [{ kind: 'repaired-by', taskId: 'R1' }] });
  fs.mkdirSync(path.join(w.pipelineDir, 'queue', 'drafting', 'worker-1'), { recursive: true });
  fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'drafting', 'worker-1', 'R1.json'), JSON.stringify({ id: 'R1', status: 'done' }));
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue });
  const s = await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.equal(s.held.length, 0);
  assert.equal(calls.length, 1);
});

test('an open repair outside the drafting lane (status pending in queue/pending) still holds the original', async () => {
  const w = defectWorld({ links: [{ kind: 'repaired-by', taskId: 'R1' }] });
  fs.mkdirSync(path.join(w.pipelineDir, 'queue', 'pending'), { recursive: true });
  fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'pending', 'R1.json'), JSON.stringify({ id: 'R1', status: 'pending' }));
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue });
  const s = await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.equal(s.held.length, 1);
  assert.equal(calls.length, 0);
});

test('a work log with no status and no record anywhere does not release the original: the original is held', async () => {
  const w = defectWorld({ links: [{ kind: 'repaired-by', taskId: 'R1' }] });
  fs.mkdirSync(path.join(w.pipelineDir, 'queue', 'worklogs'), { recursive: true });
  fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'worklogs', 'R1.json'), JSON.stringify({ taskId: 'R1', tiers: [] }));
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue });
  const s = await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.equal(calls.length, 0);
  assert.equal(s.held.length, 1);
});

test('a repair already merged in done/ does not hold: the original is requeued', async () => {
  const w = defectWorld({ links: [{ kind: 'repaired-by', taskId: 'R1' }] });
  fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'done', 'R1.json'), JSON.stringify({ id: 'R1', status: 'done', terminalDisposition: 'merged' }));
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue });
  const s = await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.equal(calls.length, 1);
  assert.equal(s.held.length, 0);
});

test('a second repair that is open holds the original although the first repair is done', async () => {
  const w = defectWorld({ links: [{ kind: 'repaired-by', taskId: 'R1' }, { kind: 'repaired-by', taskId: 'R2' }] });
  const put = (dir, rec) => { fs.mkdirSync(path.join(w.pipelineDir, 'queue', dir), { recursive: true }); fs.writeFileSync(path.join(w.pipelineDir, 'queue', dir, `${rec.id}.json`), JSON.stringify(rec)); };
  put('done', { id: 'R1', status: 'done' });
  put('pending', { id: 'R2', status: 'pending' });
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue });
  const s = await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.equal(calls.length, 0);
  assert.equal(s.held.length, 1);
  assert.equal(s.held[0].repair, 'R2');
});

test('a second repair whose record cannot be read holds the original', async () => {
  const w = defectWorld({ links: [{ kind: 'repaired-by', taskId: 'R1' }, { kind: 'repaired-by', taskId: 'R3' }] });
  fs.mkdirSync(path.join(w.pipelineDir, 'queue', 'done'), { recursive: true });
  fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'done', 'R1.json'), JSON.stringify({ id: 'R1', status: 'done' }));
  // R3 has no record in any queue folder
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue });
  const s = await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.equal(calls.length, 0);
  assert.equal(s.held.length, 1);
  assert.equal(s.held[0].repair, 'R3');
});

test('a repair that is archived does not hold: the original is requeued as before', async () => {
  const w = defectWorld({ links: [{ kind: 'repaired-by', taskId: 'R1' }] });
  fs.mkdirSync(path.join(w.pipelineDir, 'queue', 'done', '_archived', '2026-01'), { recursive: true });
  fs.writeFileSync(path.join(w.pipelineDir, 'queue', 'done', '_archived', '2026-01', 'R1.json'), JSON.stringify({ id: 'R1', status: 'archived' }));
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue });
  const s = await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.equal(s.held.length, 0);
  assert.equal(calls.length, 1);
});

test('no repaired-by link: the original is requeued as before', async () => {
  const w = defectWorld();
  const { calls, requeue } = recorder();
  const t0 = Date.now();
  await run(w, t0, { requeue });
  await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.equal(calls.length, 1);
});
