const test = require('node:test');
const assert = require('node:assert/strict');
const { replacedById, resolveChainEnd } = require('./critical-chain.js');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// No registered project and no real machine-wide slot: a test run never reads the live queues or critical state.
process.env.AGENT_MANAGER_PROJECTS_PATH = path.join(os.tmpdir(), 'critical-chain-no-projects.json');
delete process.env.AGENT_MANAGER_CRITICAL_STATE_DIR;
const cs = require('./critical-state.js');

const NOW = new Date('2026-12-01T08:00:00.000Z');

// Every test gets its own instances dir, so the real critical-state.json is never read or written.
function withInstances(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-chain-'));
  const prev = process.env.AGENT_MANAGER_INSTANCES_DIR;
  process.env.AGENT_MANAGER_INSTANCES_DIR = dir;
  try { return fn(dir); } finally { if (prev === undefined) delete process.env.AGENT_MANAGER_INSTANCES_DIR; else process.env.AGENT_MANAGER_INSTANCES_DIR = prev; }
}
// A temp pipeline dir: put(rel, record) writes queue/<rel>.json, drop(rel) removes it.
function chainPipe() {
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-chain-pipe-'));
  fs.mkdirSync(path.join(pipe, 'queue', 'done'), { recursive: true });
  const file = (rel) => path.join(pipe, 'queue', `${rel}.json`);
  return {
    pipe,
    put: (rel, record) => { fs.mkdirSync(path.dirname(file(rel)), { recursive: true }); fs.writeFileSync(file(rel), JSON.stringify(record)); },
    drop: (rel) => fs.unlinkSync(file(rel)),
  };
}
const owner = (id) => ({ type: 'task', id, setBy: 'operator-ui' });
const listedIds = (dir) => cs.readCriticalList(dir).map((i) => i.id);
const tick = (dir, pipe) => cs.clearIfTaskFinished(cs.readCritical(dir), pipe, dir);
const link = (taskId) => ({ links: [{ kind: 'replaced-by', taskId }] });

test('replacedById returns the taskId of a replaced-by link', () => {
  const rec = { links: [{ kind: 'replaces', taskId: 'X' }, { kind: 'replaced-by', taskId: 'Y' }] };
  assert.equal(replacedById(rec), 'Y');
});

test('replacedById returns the first replaced-by link when a record has two', () => {
  const rec = { links: [{ kind: 'replaced-by', taskId: 'X' }, { kind: 'replaced-by', taskId: 'Y' }] };
  assert.equal(replacedById(rec), 'X');
});

test('replacedById returns null without a replaced-by link or links array', () => {
  assert.equal(replacedById({ links: [{ kind: 'repaired-by', taskId: 'Z' }] }), null);
  assert.equal(replacedById({ id: 'A' }), null);
  assert.equal(replacedById(null), null);
});

function world(map) {
  return {
    load: (id) => map[id],
    finished: (rec) => rec.done === true,
  };
}

test('resolveChainEnd returns finished for a chain of three ending in a finished record', () => {
  const w = world({
    A: { links: [{ kind: 'replaced-by', taskId: 'B' }] },
    B: { links: [{ kind: 'replaced-by', taskId: 'C' }] },
    C: { done: true },
  });
  assert.deepEqual(resolveChainEnd('A', w.load, w.finished), { status: 'finished', openId: null });
});

test('resolveChainEnd returns open with the unfinished id', () => {
  const w = world({
    A: { links: [{ kind: 'replaced-by', taskId: 'B' }] },
    B: { links: [] },
  });
  assert.deepEqual(resolveChainEnd('A', w.load, w.finished), { status: 'open', openId: 'B' });
});

test('resolveChainEnd returns missing when a link points at an absent record', () => {
  const w = world({
    A: { links: [{ kind: 'replaced-by', taskId: 'GONE' }] },
  });
  assert.deepEqual(resolveChainEnd('A', w.load, w.finished), { status: 'missing', openId: 'GONE' });
});

test('resolveChainEnd returns loop when the walk revisits an id', () => {
  const w = world({
    A: { links: [{ kind: 'replaced-by', taskId: 'B' }] },
    B: { links: [{ kind: 'replaced-by', taskId: 'A' }] },
  });
  assert.deepEqual(resolveChainEnd('A', w.load, w.finished), { status: 'loop', openId: 'A' });
});

test('resolveChainEnd returns loop with the revisited id when the loop starts mid-chain', () => {
  const w = world({
    A: { links: [{ kind: 'replaced-by', taskId: 'B' }] },
    B: { links: [{ kind: 'replaced-by', taskId: 'C' }] },
    C: { links: [{ kind: 'replaced-by', taskId: 'B' }] },
  });
  assert.deepEqual(resolveChainEnd('A', w.load, w.finished), { status: 'loop', openId: 'B' });
});

test('resolveChainEnd returns loop for a record that links to itself', () => {
  const w = world({
    A: { links: [{ kind: 'replaced-by', taskId: 'A' }] },
  });
  assert.deepEqual(resolveChainEnd('A', w.load, w.finished), { status: 'loop', openId: 'A' });
});

test('resolveChainEnd returns missing for a dangling link in the middle of a chain', () => {
  const w = world({
    A: { links: [{ kind: 'replaced-by', taskId: 'B' }] },
    B: { links: [{ kind: 'replaced-by', taskId: 'GONE' }] },
  });
  assert.deepEqual(resolveChainEnd('A', w.load, w.finished), { status: 'missing', openId: 'GONE' });
});

test('resolveChainEnd stops at a finished record even when it still has a replaced-by link', () => {
  const w = world({
    A: { done: true, links: [{ kind: 'replaced-by', taskId: 'B' }] },
    B: { links: [] },
  });
  assert.deepEqual(resolveChainEnd('A', w.load, w.finished), { status: 'finished', openId: null });
});

test('clearIfTaskFinished: a listed task whose pending replacement is merged is cleared only once the replacement is finished', () => withInstances((dir) => {
  const q = chainPipe();
  q.put('pending/adhoc-r-1', link('adhoc-r-2'));
  q.put('pending/adhoc-r-2', {});
  cs.setCritical(owner('adhoc-r-1'), dir, NOW);
  assert.equal(tick(dir, q.pipe), false, 'the replacement is still pending');
  assert.deepEqual(listedIds(dir), ['adhoc-r-1']);
  q.drop('pending/adhoc-r-2');
  q.put('done/adhoc-r-2', { mergedAt: '2026-12-19T00:00:00Z' });
  assert.equal(tick(dir, q.pipe), true, 'the replacement is merged');
  assert.deepEqual(listedIds(dir), []);
}));

test('clearIfTaskFinished: a chain of two replacements is followed to its end; a missing link end keeps the item', () => withInstances((dir) => {
  const q = chainPipe();
  q.put('pending/adhoc-c-1', link('adhoc-c-2'));
  q.put('pending/adhoc-c-2', link('adhoc-c-3'));
  cs.setCritical(owner('adhoc-c-1'), dir, NOW);
  assert.equal(tick(dir, q.pipe), false, 'the last replacement does not exist');
  assert.deepEqual(listedIds(dir), ['adhoc-c-1']);
  q.put('done/adhoc-c-3', { mergedAt: '2026-12-19T00:00:00Z' });
  assert.equal(tick(dir, q.pipe), true, 'the chain ends in a merged record');
  assert.deepEqual(listedIds(dir), []);
}));

test('clearIfTaskFinished: a replacement archived with no action does not clear the item; a merged one still does', () => withInstances((dir) => {
  const q = chainPipe();
  q.put('done/adhoc-n-1', { ...link('adhoc-n-2'), stacked: null });
  q.put('done/_archived_no_action/adhoc-n-2', { status: 'done' });
  cs.setCritical(owner('adhoc-n-1'), dir, NOW);
  assert.equal(tick(dir, q.pipe), false, 'the replacement did nothing');
  assert.deepEqual(listedIds(dir), ['adhoc-n-1']);
  q.put('done/adhoc-n-1', { mergedAt: '2026-12-28T00:00:00Z' });
  assert.equal(tick(dir, q.pipe), true, 'the listed task itself is merged');
}));

test('clearIfTaskFinished: a loop of replacements does not clear the item', () => withInstances((dir) => {
  const q = chainPipe();
  q.put('pending/adhoc-l-1', link('adhoc-l-2'));
  q.put('pending/adhoc-l-2', link('adhoc-l-1'));
  cs.setCritical(owner('adhoc-l-1'), dir, NOW);
  assert.equal(tick(dir, q.pipe), false);
  assert.deepEqual(listedIds(dir), ['adhoc-l-1']);
}));

test('clearIfTaskFinished: a pending-merge record with no replaced-by link stays listed', () => withInstances((dir) => {
  const q = chainPipe();
  q.put('done/adhoc-p-1', { terminalDisposition: 'pending-merge' });
  cs.setCritical(owner('adhoc-p-1'), dir, NOW);
  assert.equal(tick(dir, q.pipe), false);
  assert.deepEqual(listedIds(dir), ['adhoc-p-1']);
}));

test('clearIfTaskFinished: an unfinished item stays listed when a finished item before it is removed in the same pass', () => withInstances((dir) => {
  const q = chainPipe();
  q.put('done/adhoc-s-1', { mergedAt: '2026-12-19T00:00:00Z' });
  q.put('pending/adhoc-s-2', {});
  cs.setCritical(owner('adhoc-s-1'), dir, NOW);
  cs.setCritical(owner('adhoc-s-2'), dir, NOW);
  assert.deepEqual(listedIds(dir), ['adhoc-s-1', 'adhoc-s-2']);
  assert.equal(tick(dir, q.pipe), true, 'the finished item is removed');
  assert.deepEqual(listedIds(dir), ['adhoc-s-2']);
}));

test('clearIfTaskFinished: returns false when the checked item is open, even if a later finished item is removed in the same pass', () => withInstances((dir) => {
  const q = chainPipe();
  q.put('pending/adhoc-h-1', {});
  q.put('done/adhoc-h-2', { mergedAt: '2026-12-19T00:00:00Z' });
  cs.setCritical(owner('adhoc-h-1'), dir, NOW);
  cs.setCritical(owner('adhoc-h-2'), dir, NOW);
  assert.equal(tick(dir, q.pipe), false, 'the head item is still open');
  assert.deepEqual(listedIds(dir), ['adhoc-h-1']);
}));

test('replacedById returns null when links is an object, not an array', () => {
  assert.equal(replacedById({ links: { kind: 'replaced-by', taskId: 'X' } }), null);
});

test('the cap refuses a third critical item when the max is 2, and the second is accepted', () => withInstances((dir) => {
  const prev = process.env.AGENT_MANAGER_CRITICAL_MAX;
  process.env.AGENT_MANAGER_CRITICAL_MAX = '2';
  try {
    assert.equal(cs.setCritical(owner('cap-1'), dir, NOW).ok, true);
    assert.equal(cs.setCritical(owner('cap-2'), dir, NOW).ok, true);
    const third = cs.setCritical(owner('cap-3'), dir, NOW);
    assert.equal(third.ok, false);
    assert.equal(third.refused, true);
    assert.match(third.error, /cap-1/);
    assert.match(third.error, /cap-2/);
    assert.deepEqual(listedIds(dir), ['cap-1', 'cap-2']);
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_CRITICAL_MAX; else process.env.AGENT_MANAGER_CRITICAL_MAX = prev;
  }
}));

test('a set request from a caller other than the owner is recorded as a suggestion and not added', () => withInstances((dir) => {
  const res = cs.setCritical({ type: 'task', id: 'gate-1', setBy: 'some-agent' }, dir, NOW);
  assert.equal(res.ok, false);
  assert.equal(res.suggested, true);
  assert.deepEqual(listedIds(dir), []);
  assert.ok(cs.readSuggestions(dir).some((s) => s.id === 'gate-1'));
}));

test('setCritical audit line names the project label, not the repo root', () => withInstances((dir) => {
  const alphaPipe = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-chain-alpha-'));
  fs.mkdirSync(path.join(alphaPipe, 'queue', 'pending'), { recursive: true });
  fs.writeFileSync(path.join(alphaPipe, 'queue', 'pending', 'adhoc-n-1.json'), JSON.stringify({ id: 'adhoc-n-1' }));
  const alphaRoot = path.join(os.tmpdir(), 'alpha-repo-root-audit-test');
  const pp = require('./pool-projects.js');
  const prev = pp.registeredProjects;
  pp.registeredProjects = () => [{ label: 'alpha', pipelineDir: alphaPipe, repoRoot: alphaRoot }];
  try {
    const res = cs.setCritical({ type: 'task', id: 'adhoc-n-1', setBy: 'operator-ui', project: 'beta' }, dir, NOW);
    assert.equal(res.ok, true);
    const log = fs.readFileSync(path.join(dir, 'critical-claim-audit.log'), 'utf8');
    assert.match(log, /requested=beta found=alpha id=adhoc-n-1/);
    assert.equal(log.includes(alphaRoot), false, 'the audit line must not carry the repo root');
  } finally {
    pp.registeredProjects = prev;
  }
}));
