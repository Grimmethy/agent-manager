'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// The real machine-wide slot (AGENT_MANAGER_CRITICAL_STATE_DIR, set in agent-manager.env) must never be read or written by a test run.
delete process.env.AGENT_MANAGER_CRITICAL_STATE_DIR;

// Unit tests for task-sources.js. The arch_import machinery moved to the
// agent-manager-hygiene plugin (2026-08-27) -- see agent-manager-hygiene/src/arch.test.js.
//
// Run: node --test src/task-sources.test.js  (or `npm test`)

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');

// Fresh env + fresh registry per test, mirroring apply-group-a.test.js's round-trip
// pattern -- registerTaskSource() throws on a name already registered, so the registry
// must be cleared before re-requiring task-sources.js's fresh top-level registration
// calls each time these paths change.
function freshTaskSources(repoRoot) {
  process.env.AGENT_MANAGER_REPO_ROOT = repoRoot;
  process.env.AGENT_MANAGER_PIPELINE_DIR = repoRoot;
  const { clearRegistry } = require('./task-source-registry.js');
  clearRegistry();
  // model-profile-registry.js (2026-08-24) is its own separate singleton, unaffected by
  // task-source-registry's own clearRegistry() above -- task-sources.js registers a real
  // profile as a module-load side effect (brain_dump_sort's modelProfile), so a fresh
  // re-require without also clearing THIS registry throws "already registered" on the
  // second call in the same test process.
  const { clearModelProfileRegistry } = require('./model-profile-registry.js');
  clearModelProfileRegistry();
  delete require.cache[require.resolve('./task-sources.js')];
  delete require.cache[require.resolve('./apply-group-a.js')];
  return require('./task-sources.js');
}

// Regression, 2026-08-24 (done-archive.js): taskIdExistsInQueue() already special-cases
// done/_archived_no_action/ (a human's manual archive) -- without the same treatment for
// done-archive.js's own dated month buckets, a task's underlying item (a brain-dump entry,
// a deep_dive community, an arch_import itemId) would look "never queued" the moment its
// completed task aged past the retention window and got relocated, and could be
// regenerated as a live duplicate.
test('taskIdExistsInQueue finds a task inside a done-archive.js dated month bucket, not just _archived_no_action/', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-archive-test-'));
  const { taskIdExistsInQueue } = freshTaskSources(dir);
  const bucketDir = path.join(dir, 'queue', 'done', '_archived', '2026-01');
  fs.mkdirSync(bucketDir, { recursive: true });
  fs.writeFileSync(path.join(bucketDir, 'archived-task-1.json'), JSON.stringify({ id: 'archived-task-1' }));

  assert.equal(taskIdExistsInQueue('archived-task-1'), true);
  assert.equal(taskIdExistsInQueue('never-existed'), false);
});

// Regression, 2026-09-20 (hub-rename.js): renaming the AC-2 hub to HUB0001 removed coordinating/function-length-fix-ac-2.json, so
// function_length_fix re-derived the same candidate and filed a duplicate task minutes later. The renamed hub's `formerIds` keeps the old id "queued".
test('taskIdExistsInQueue treats a renamed hub\'s former id as still queued', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-former-id-test-'));
  const { taskIdExistsInQueue } = freshTaskSources(dir);
  const coord = path.join(dir, 'queue', 'coordinating');
  fs.mkdirSync(coord, { recursive: true });
  assert.equal(taskIdExistsInQueue('function-length-fix-ac-2'), false);
  fs.writeFileSync(path.join(coord, 'HUB0001.json'), JSON.stringify({ id: 'HUB0001', hubLabel: 'HUB0001', formerIds: ['function-length-fix-ac-2'], subTasks: [] }));
  assert.equal(taskIdExistsInQueue('function-length-fix-ac-2'), true, 'the memo notices the new hub file');
  assert.equal(taskIdExistsInQueue('some-other-id'), false);
});

// 2026-09-20: the brain_dump_sort profile pinned num_ctx 8192 for the small model that no longer exists; against the 27B that forced a full model
// reload (loadMs 55-70s, then again 104s for the next normal call) every time brain_dump_sort ran. It must carry no context of its own.
test('the brain-dump-cheap-local profile pins no numCtx (every call uses the one pinned context)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-profile-test-'));
  freshTaskSources(dir);
  const { getModelProfile } = require('./model-profile-registry.js');
  const profile = getModelProfile('brain-dump-cheap-local');
  assert.ok(profile, 'profile is registered');
  assert.equal(profile.numCtx, undefined);
  assert.equal(profile.think, false);
});

// --- AGENT_MANAGER_TASK_SOURCES allowlist (getNextTask) --------------------------------
// Backs the dashboard's "Project Search" run mode: project_search is priority 85 (lowest
// of the 10 built-ins), so without a way to suppress higher-priority sources it would
// rarely fire while e.g. arch_discovery has pending work. Tested against fake registered
// sources rather than the real built-ins -- the allowlist filter in getNextTask() is
// generic over source NAME, it doesn't need real arch_discovery/project_search fixtures
// to verify.
test('getNextTask allowlist: unset means unrestricted (existing behavior)', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-allowlist-test-'));
  process.env.AGENT_MANAGER_REPO_ROOT = repoRoot;
  process.env.AGENT_MANAGER_PIPELINE_DIR = repoRoot;
  delete process.env.AGENT_MANAGER_TASK_SOURCES;

  const { getNextTask } = freshTaskSources(repoRoot);
  const { clearRegistry, registerTaskSource } = require('./task-source-registry.js');
  clearRegistry(); // wipe the real built-ins task-sources.js just registered at require time
  registerTaskSource('high_priority_source', { priority: 20, next: () => ({ id: 'hp-1', source: 'high_priority_source' }) });
  registerTaskSource('low_priority_source', { priority: 90, next: () => ({ id: 'lp-1', source: 'low_priority_source' }) });

  const task = getNextTask();
  assert.equal(task.source, 'high_priority_source');
});

test('getNextTask allowlist: restricts to the named source, skipping higher-priority ones', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-allowlist-test-'));
  process.env.AGENT_MANAGER_REPO_ROOT = repoRoot;
  process.env.AGENT_MANAGER_PIPELINE_DIR = repoRoot;
  process.env.AGENT_MANAGER_TASK_SOURCES = 'low_priority_source';

  const { getNextTask } = freshTaskSources(repoRoot);
  const { clearRegistry, registerTaskSource } = require('./task-source-registry.js');
  clearRegistry();
  registerTaskSource('high_priority_source', { priority: 20, next: () => ({ id: 'hp-1', source: 'high_priority_source' }) });
  registerTaskSource('low_priority_source', { priority: 90, next: () => ({ id: 'lp-1', source: 'low_priority_source' }) });

  const task = getNextTask();
  assert.equal(task.source, 'low_priority_source', 'should skip a higher-priority source not in the allowlist');

  delete process.env.AGENT_MANAGER_TASK_SOURCES;
});

test('getNextTask allowlist: adhoc always preempts, even when restricted to a different source', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-allowlist-test-'));
  process.env.AGENT_MANAGER_REPO_ROOT = repoRoot;
  process.env.AGENT_MANAGER_PIPELINE_DIR = repoRoot;
  process.env.AGENT_MANAGER_TASK_SOURCES = 'low_priority_source';

  const { getNextTask } = freshTaskSources(repoRoot);
  const { clearRegistry, registerTaskSource } = require('./task-source-registry.js');
  clearRegistry();
  registerTaskSource('adhoc', { priority: 10, next: () => ({ id: 'adhoc-1', source: 'adhoc' }) });
  registerTaskSource('low_priority_source', { priority: 90, next: () => ({ id: 'lp-1', source: 'low_priority_source' }) });

  const task = getNextTask();
  assert.equal(task.source, 'adhoc', 'adhoc must preempt regardless of the allowlist');

  delete process.env.AGENT_MANAGER_TASK_SOURCES;
});

test('getNextTask allowlist: brain_dump_sort always preempts, even when restricted to a different source', () => {
  // Brain Dump sits above any single project's active pipeline mode (e.g. Project
  // Search's [project_search, deep_dive] allowlist) -- a mode-scoped restriction must
  // never be able to silently pause the sorter.
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-allowlist-test-'));
  process.env.AGENT_MANAGER_REPO_ROOT = repoRoot;
  process.env.AGENT_MANAGER_PIPELINE_DIR = repoRoot;
  process.env.AGENT_MANAGER_TASK_SOURCES = 'project_search';

  const { getNextTask } = freshTaskSources(repoRoot);
  const { clearRegistry, registerTaskSource } = require('./task-source-registry.js');
  clearRegistry();
  registerTaskSource('brain_dump_sort', { priority: 42, next: () => ({ id: 'bds-1', source: 'brain_dump_sort' }) });
  registerTaskSource('project_search', { priority: 85, next: () => ({ id: 'ps-1', source: 'project_search' }) });

  const task = getNextTask();
  assert.equal(task.source, 'brain_dump_sort', 'brain_dump_sort must preempt regardless of the allowlist');

  delete process.env.AGENT_MANAGER_TASK_SOURCES;
});

// --- nextResearchTask (Brain Dump #1 follow-up, 2026-08-17) -----------------------------

function writeResearchTaskFile(dir, id, extra = {}) {
  const researchDir = path.join(dir, 'queue', 'research');
  fs.mkdirSync(researchDir, { recursive: true });
  const task = { id, domain: 'research', source: 'research_task', title: `Research: ${id}`, promptContext: { rawText: 'x', secondBrainPath: 'x.md' }, ...extra };
  fs.writeFileSync(path.join(researchDir, `${id}.json`), JSON.stringify(task));
  return task;
}

test('nextResearchTask returns null when queue/research/ does not exist', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  const { nextResearchTask } = freshTaskSources(dir);
  assert.equal(nextResearchTask(), null);
});

test('nextResearchTask returns the oldest eligible task, correctly shaped', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  writeResearchTaskFile(dir, 'research-brain-dump-bd-1-1000', { promptContext: { rawText: 'investigate X', secondBrainPath: 'references/x.md', tags: ['x'] } });
  const { nextResearchTask } = freshTaskSources(dir);
  const task = nextResearchTask();
  assert.ok(task);
  assert.equal(task.id, 'research-brain-dump-bd-1-1000');
  assert.equal(task.domain, 'research');
  assert.equal(task.source, 'research_task');
  assert.equal(task.promptContext.secondBrainPath, 'references/x.md');
});

test('nextResearchTask does not re-offer a task already claimed/in-flight elsewhere in the queue', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  writeResearchTaskFile(dir, 'research-brain-dump-bd-1-1000');
  const draftingDir = path.join(dir, 'queue', 'drafting', 'worker-reasoning');
  fs.mkdirSync(draftingDir, { recursive: true });
  fs.writeFileSync(path.join(draftingDir, 'research-brain-dump-bd-1-1000.json'), '{}');

  const { nextResearchTask } = freshTaskSources(dir);
  assert.equal(nextResearchTask(), null);
});

test('nextResearchTask skips a malformed/unreadable file and still finds a valid one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  const researchDir = path.join(dir, 'queue', 'research');
  fs.mkdirSync(researchDir, { recursive: true });
  fs.writeFileSync(path.join(researchDir, 'broken.json'), 'not json');
  writeResearchTaskFile(dir, 'research-brain-dump-bd-1-1000');

  const { nextResearchTask } = freshTaskSources(dir);
  const task = nextResearchTask();
  assert.ok(task);
  assert.equal(task.id, 'research-brain-dump-bd-1-1000');
});

// --- getNextTask: one priority ladder, no lane/tier filter (2026-09-19) -----------------------------

test('getNextTask returns the best-priority source\'s task whatever its reasoningTier (no lane/tier filter)', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-tier-test-'));
  process.env.AGENT_MANAGER_REPO_ROOT = repoRoot;
  process.env.AGENT_MANAGER_PIPELINE_DIR = repoRoot;
  delete process.env.AGENT_MANAGER_TASK_SOURCES;

  const { getNextTask } = freshTaskSources(repoRoot);
  const { clearRegistry, registerTaskSource } = require('./task-source-registry.js');
  clearRegistry();
  registerTaskSource('high_priority_high_tier', { priority: 10, reasoningTier: 'high', next: () => ({ id: 'hp-1', source: 'high_priority_high_tier' }) });
  registerTaskSource('low_priority_low_tier', { priority: 90, next: () => ({ id: 'lp-1', source: 'low_priority_low_tier' }) });

  const task = getNextTask();
  assert.equal(task.source, 'high_priority_high_tier');
});

// --- nextBrainDumpSortTask --------------------------------------------------------------

function makeBrainDumpFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-brain-dump-test-'));
  process.env.AGENT_MANAGER_BRAIN_DUMP_PATH = path.join(dir, 'brain-dump.json');
  process.env.SECOND_BRAIN_DIR = path.join(dir, 'secondbrain');
  return dir;
}

test('nextBrainDumpSortTask returns null when brain-dump.json does not exist', () => {
  const dir = makeBrainDumpFixtureRepo();
  const { nextBrainDumpSortTask } = freshTaskSources(dir);
  assert.equal(nextBrainDumpSortTask(), null);
});

test('nextBrainDumpSortTask returns null when there are no "captured" entries', () => {
  const dir = makeBrainDumpFixtureRepo();
  fs.writeFileSync(process.env.AGENT_MANAGER_BRAIN_DUMP_PATH, JSON.stringify({
    entries: [{ id: 'bd-1', rawText: 'x', status: 'sorted' }, { id: 'bd-2', rawText: 'y', status: 'actioned' }],
  }));
  const { nextBrainDumpSortTask } = freshTaskSources(dir);
  assert.equal(nextBrainDumpSortTask(), null);
});

test('nextBrainDumpSortTask picks the oldest "captured" entry and builds correct promptContext', () => {
  const dir = makeBrainDumpFixtureRepo();
  fs.writeFileSync(process.env.AGENT_MANAGER_BRAIN_DUMP_PATH, JSON.stringify({
    entries: [
      { id: 'bd-1', rawText: 'first captured', status: 'sorted' },
      { id: 'bd-2', rawText: 'second captured', status: 'captured' },
      { id: 'bd-3', rawText: 'third captured', status: 'captured' },
    ],
  }));
  const { nextBrainDumpSortTask } = freshTaskSources(dir);
  const task = nextBrainDumpSortTask();

  assert.equal(task.id, 'brain-dump-sort-bd-2');
  assert.equal(task.domain, 'brain_dump_sort');
  assert.equal(task.source, 'brain_dump_sort');
  assert.equal(task.promptContext.brainDumpEntryId, 'bd-2');
  assert.equal(task.promptContext.rawText, 'second captured');
});

test('nextBrainDumpSortTask embeds the existing secondBrainDir top-level structure', () => {
  const dir = makeBrainDumpFixtureRepo();
  fs.mkdirSync(path.join(dir, 'secondbrain', 'Projects'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'secondbrain', 'README.md'), '# hi');
  fs.writeFileSync(process.env.AGENT_MANAGER_BRAIN_DUMP_PATH, JSON.stringify({
    entries: [{ id: 'bd-1', rawText: 'x', status: 'captured' }],
  }));
  const { nextBrainDumpSortTask } = freshTaskSources(dir);
  const task = nextBrainDumpSortTask();
  assert.deepEqual(task.promptContext.existingStructure, ['Projects/', 'README.md']);
});

test('nextBrainDumpSortTask returns an empty structure list (not a crash) when SECOND_BRAIN_DIR is unset or missing', () => {
  const dir = makeBrainDumpFixtureRepo();
  delete process.env.SECOND_BRAIN_DIR;
  fs.writeFileSync(process.env.AGENT_MANAGER_BRAIN_DUMP_PATH, JSON.stringify({
    entries: [{ id: 'bd-1', rawText: 'x', status: 'captured' }],
  }));
  const { nextBrainDumpSortTask } = freshTaskSources(dir);
  const task = nextBrainDumpSortTask();
  assert.deepEqual(task.promptContext.existingStructure, []);
});

test('nextBrainDumpSortTask skips an entry already sitting in the queue', () => {
  const dir = makeBrainDumpFixtureRepo();
  fs.writeFileSync(process.env.AGENT_MANAGER_BRAIN_DUMP_PATH, JSON.stringify({
    entries: [{ id: 'bd-1', rawText: 'x', status: 'captured' }],
  }));
  const { nextBrainDumpSortTask } = freshTaskSources(dir);

  const pendingDir = path.join(dir, 'queue', 'pending');
  fs.mkdirSync(pendingDir, { recursive: true });
  fs.writeFileSync(path.join(pendingDir, 'brain-dump-sort-bd-1.json'), '{}');

  assert.equal(nextBrainDumpSortTask(), null);
});

test('nextBrainDumpSortTask offers the next-oldest captured entry when the oldest already has a task in queue (not null)', () => {
  const dir = makeBrainDumpFixtureRepo();
  fs.writeFileSync(process.env.AGENT_MANAGER_BRAIN_DUMP_PATH, JSON.stringify({
    entries: [
      { id: 'bd-1', rawText: 'oldest, already blocked', status: 'captured' },
      { id: 'bd-2', rawText: 'newer, never attempted', status: 'captured' },
    ],
  }));
  const { nextBrainDumpSortTask } = freshTaskSources(dir);

  const blockedDir = path.join(dir, 'queue', 'blocked');
  fs.mkdirSync(blockedDir, { recursive: true });
  fs.writeFileSync(path.join(blockedDir, 'brain-dump-sort-bd-1.json'), '{}');

  const task = nextBrainDumpSortTask();
  assert.ok(task, 'expected the next-oldest captured entry, not null');
  assert.equal(task.id, 'brain-dump-sort-bd-2');
  assert.equal(task.promptContext.brainDumpEntryId, 'bd-2');
});

// --- nextBrainDumpSortTask's sortAttempt counter (2026-09-03) --------------------------
// Fixes the {skipped}->done dead-end: a sort task landing in done/ (or blocked/) under the
// old brain-dump-sort-<id> used to bury the entry forever. Each recoverable skip / review
// exhaustion bumps entry.sortAttempt; the next task is emitted under a fresh id.

test('nextBrainDumpSortTask emits the task under a suffixed id once sortAttempt > 0, escaping a stale done/ record', () => {
  const dir = makeBrainDumpFixtureRepo();
  fs.writeFileSync(process.env.AGENT_MANAGER_BRAIN_DUMP_PATH, JSON.stringify({
    entries: [{ id: 'bd-1', rawText: 'x', status: 'captured', sortAttempt: 1 }],
  }));
  const { nextBrainDumpSortTask } = freshTaskSources(dir);
  // The original id sits spent in done/ -- must NOT block the bumped-attempt regeneration.
  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, 'brain-dump-sort-bd-1.json'), '{}');

  const task = nextBrainDumpSortTask();
  assert.ok(task, 'a sortAttempt:1 entry must still be offered under a fresh id');
  assert.equal(task.id, 'brain-dump-sort-bd-1-a1');
  assert.equal(task.promptContext.brainDumpEntryId, 'bd-1');
});

test('nextBrainDumpSortTask stops offering an entry once sortAttempt hits MAX_SORT_ATTEMPTS (3)', () => {
  const dir = makeBrainDumpFixtureRepo();
  fs.writeFileSync(process.env.AGENT_MANAGER_BRAIN_DUMP_PATH, JSON.stringify({
    entries: [{ id: 'bd-1', rawText: 'x', status: 'captured', sortAttempt: 3 }],
  }));
  const { nextBrainDumpSortTask } = freshTaskSources(dir);
  assert.equal(nextBrainDumpSortTask(), null);
});

// --- A finished sort task must not make a still-captured entry invisible (2026-10-22) --------------
// Measured on the live agent-manager brain dump: 17 captured entries with sortAttempt 0 whose first sort task had FINISHED (11 apply-rejected as a
// 'noop' before rejections bumped the counter; 5 sorted, then edited, which resets status to 'captured' but not the id). Their spent id blocked
// regeneration forever and worker-rx580 logged "no eligible task found" with 45 entries waiting.

function sortFixture(entry) {
  const dir = makeBrainDumpFixtureRepo();
  fs.writeFileSync(process.env.AGENT_MANAGER_BRAIN_DUMP_PATH, JSON.stringify({ entries: [{ id: 'bd-1', rawText: 'x', status: 'captured', ...entry }] }));
  const put = (sub, name) => {
    const d = path.join(dir, 'queue', ...sub);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `${name}.json`), '{}');
  };
  return { dir, put, ts: freshTaskSources(dir), stored: () => JSON.parse(fs.readFileSync(process.env.AGENT_MANAGER_BRAIN_DUMP_PATH, 'utf8')).entries[0] };
}

test('a captured entry whose attempt-0 sort task finished in done/ is offered under the next id and the counter is advanced', () => {
  const f = sortFixture({});
  f.put(['done'], 'brain-dump-sort-bd-1');
  const task = f.ts.nextBrainDumpSortTask();
  assert.ok(task, 'a spent done/ record must not bury a still-captured entry');
  assert.equal(task.id, 'brain-dump-sort-bd-1-a1');
  assert.equal(f.stored().sortAttempt, 1, 'the stored counter follows the emitted id, so a later exhaustion bump moves on to a2');
});

test('a finished sort task in a done-archive month bucket or _archived_no_action/ also frees the next attempt', () => {
  for (const sub of [['done', '_archived', '2026-09'], ['done', '_archived_no_action']]) {
    const f = sortFixture({});
    f.put(sub, 'brain-dump-sort-bd-1');
    const task = f.ts.nextBrainDumpSortTask();
    assert.ok(task, `${sub.join('/')} must not bury the entry`);
    assert.equal(task.id, 'brain-dump-sort-bd-1-a1');
  }
});

test('the walk steps past several finished attempts and stops at MAX_SORT_ATTEMPTS', () => {
  const f = sortFixture({});
  f.put(['done'], 'brain-dump-sort-bd-1');
  f.put(['done'], 'brain-dump-sort-bd-1-a1');
  assert.equal(f.ts.nextBrainDumpSortTask().id, 'brain-dump-sort-bd-1-a2');
  const g = sortFixture({});
  for (const id of ['brain-dump-sort-bd-1', 'brain-dump-sort-bd-1-a1', 'brain-dump-sort-bd-1-a2']) g.put(['done'], id);
  assert.equal(g.ts.nextBrainDumpSortTask(), null, 'three spent attempts exhaust the entry: a task that finishes without result cannot loop');
  assert.equal(g.stored().sortAttempt, undefined, 'an exhausted entry is not written to');
});

test('an attempt id held by a live, blocked or held task still blocks the entry (no duplicate)', () => {
  for (const state of ['pending', 'blocked', 'needs-clarification', 'review']) {
    const f = sortFixture({});
    f.put(['done'], 'brain-dump-sort-bd-1');
    f.put([state], 'brain-dump-sort-bd-1-a1');
    assert.equal(f.ts.nextBrainDumpSortTask(), null, `a1 sitting in ${state}/ must block`);
    assert.equal(f.stored().sortAttempt, undefined, 'nothing is written when nothing is emitted');
  }
});

test('after the counter was advanced, an exhaustion bump lands on the next id even though the blocked task holds the previous one', () => {
  const f = sortFixture({ sortAttempt: 2 });
  f.put(['done'], 'brain-dump-sort-bd-1');
  f.put(['blocked'], 'brain-dump-sort-bd-1-a1');
  assert.equal(f.ts.nextBrainDumpSortTask().id, 'brain-dump-sort-bd-1-a2');
});

test('isBrainDumpEntrySortable agrees with the generator: the throttle exemption uses it, so a spent id does not leave pending/ throttled with nothing to add', () => {
  const f = sortFixture({});
  f.put(['done'], 'brain-dump-sort-bd-1');
  const entry = f.stored();
  assert.equal(f.ts.isBrainDumpEntrySortable(entry), true);
  assert.equal(f.ts.isBrainDumpEntrySortable({ ...entry, suppressed: true }), false);
  assert.equal(f.ts.isBrainDumpEntrySortable({ ...entry, status: 'sorted' }), false);
  f.put(['pending'], 'brain-dump-sort-bd-1-a1');
  assert.equal(f.ts.isBrainDumpEntrySortable(entry), false);
});

// --- nextBrainDumpSortTask's selfProjectLabel (2026-08-16) ------------------------------
// Confirmed live: a real self-referential note ("brain dump entries should track an
// interaction count") was classified actionable:false, belongsToProject:null despite
// being a genuine feature request for agent-manager's own brain-dump system -- the old
// prompt only ever said "a self-referential note is real, not a placeholder," never
// connected that to "and therefore belongs to the project it describes." selfProjectLabel
// is __dirname-derived (this file's own location, NOT mockable via env), so these tests
// use the real resulting value ("agent-manager", since src/task-sources.js always lives
// under a directory named that) rather than a fake candidate.
function writeProjectsRegistryFixture(dir, labels) {
  const registryPath = path.join(dir, 'projects.json');
  fs.writeFileSync(registryPath, JSON.stringify(labels.map((label) => ({ label, repoRoot: '/x', pipelineDir: '/x', domainsPath: '/x' }))));
  process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH = registryPath;
}

test('nextBrainDumpSortTask sets selfProjectLabel when this package\'s own directory name is a tracked project', () => {
  const dir = makeBrainDumpFixtureRepo();
  const ownDirName = path.basename(path.join(__dirname, '..')); // the checkout's real dir name -- a worktree is not called 'agent-manager'
  writeProjectsRegistryFixture(dir, [ownDirName, 'some-other-project']);
  fs.writeFileSync(process.env.AGENT_MANAGER_BRAIN_DUMP_PATH, JSON.stringify({
    entries: [{ id: 'bd-1', rawText: 'x', status: 'captured' }],
  }));
  const { nextBrainDumpSortTask } = freshTaskSources(dir);
  const task = nextBrainDumpSortTask();
  assert.equal(task.promptContext.selfProjectLabel, ownDirName);
});

test('nextBrainDumpSortTask leaves selfProjectLabel null when this package is not itself a tracked project', () => {
  const dir = makeBrainDumpFixtureRepo();
  writeProjectsRegistryFixture(dir, ['some-consumer-project', 'another-project']);
  fs.writeFileSync(process.env.AGENT_MANAGER_BRAIN_DUMP_PATH, JSON.stringify({
    entries: [{ id: 'bd-1', rawText: 'x', status: 'captured' }],
  }));
  const { nextBrainDumpSortTask } = freshTaskSources(dir);
  const task = nextBrainDumpSortTask();
  assert.equal(task.promptContext.selfProjectLabel, null);
});

test('nextBrainDumpSortTask leaves selfProjectLabel null when the project registry is empty/missing', () => {
  const dir = makeBrainDumpFixtureRepo();
  process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH = path.join(dir, 'nonexistent-projects.json');
  fs.writeFileSync(process.env.AGENT_MANAGER_BRAIN_DUMP_PATH, JSON.stringify({
    entries: [{ id: 'bd-1', rawText: 'x', status: 'captured' }],
  }));
  const { nextBrainDumpSortTask } = freshTaskSources(dir);
  const task = nextBrainDumpSortTask();
  assert.equal(task.promptContext.selfProjectLabel, null);
});

// --- nextPathPrefetchResolveTask (hybrid path-prefetch fallback, 2026-08-16) ------------

function writeHeldTask(dir, id, needsClarification, extra = {}) {
  const heldDir = path.join(dir, 'queue', 'needs-clarification');
  fs.mkdirSync(heldDir, { recursive: true });
  const held = { id, domain: 'adhoc', source: 'brain_dump', title: 'held task', promptContext: { rawText: 'held task text' }, needsClarification, ...extra };
  fs.writeFileSync(path.join(heldDir, `${id}.json`), JSON.stringify(held));
  return held;
}

function writeProjectGraph(dir, sourceFiles) {
  fs.mkdirSync(path.join(dir, 'graphify-out'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'graphify-out', 'graph.json'), JSON.stringify({
    nodes: sourceFiles.map((f, i) => ({ id: i, community: 0, source_file: f })),
    links: [],
  }));
}

test('nextPathPrefetchResolveTask returns null when queue/needs-clarification/ does not exist', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  const { nextPathPrefetchResolveTask } = freshTaskSources(dir);
  assert.equal(nextPathPrefetchResolveTask(), null);
});

test('nextPathPrefetchResolveTask returns null for a held task with no needsClarification at all', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  writeHeldTask(dir, 'held-1', null);
  writeProjectGraph(dir, ['src/foo.ts']);
  const { nextPathPrefetchResolveTask } = freshTaskSources(dir);
  assert.equal(nextPathPrefetchResolveTask(), null);
});

test('nextPathPrefetchResolveTask returns null (greenfield, no graph to reason over) when the project has no graph yet', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  writeHeldTask(dir, 'held-1', { reason: 'no-match' });
  const { nextPathPrefetchResolveTask } = freshTaskSources(dir);
  assert.equal(nextPathPrefetchResolveTask(), null);
});

// A non-confident `suggested` alone (without suggestionAttempted set) doesn't occur in
// real data -- applyPathPrefetchResolve() always sets both together -- but confirms the
// gate is driven by the attempted-flags, not `suggested`'s own truthiness: this held task
// is still eligible (as an ordinary first/low-tier attempt) since neither flag is set.
test('nextPathPrefetchResolveTask is driven by the attempted-flags, not by suggested alone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  writeHeldTask(dir, 'held-1', { reason: 'no-match', suggested: { paths: [], rationale: 'nope', confident: false } });
  writeProjectGraph(dir, ['src/foo.ts']);
  const { nextPathPrefetchResolveTask } = freshTaskSources(dir);
  const task = nextPathPrefetchResolveTask();
  assert.ok(task);
  assert.equal(task.reasoningTier, undefined, 'not a retry -- suggestionAttempted was never set');
});

// Brain Dump #77: a held task whose low-reasoning attempt already ran (and didn't produce
// a confident suggestion) is now eligible for exactly one automatic high-reasoning retry,
// not skipped outright -- see the two dedicated tests below.
test('nextPathPrefetchResolveTask offers a high-reasoning retry once the low-reasoning attempt has run', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  writeHeldTask(dir, 'held-1', { reason: 'no-match', suggestionAttempted: true });
  writeProjectGraph(dir, ['src/foo.ts']);
  const { nextPathPrefetchResolveTask } = freshTaskSources(dir);
  const task = nextPathPrefetchResolveTask();
  assert.ok(task, 'the retry attempt must be offered');
  assert.equal(task.reasoningTier, 'high');
  assert.equal(task.id, 'path-prefetch-resolve-held-1-attempt1-highreasoning');
});

// Confirmed live 2026-08-17: a resolve task that gets rejected by REVIEW never reaches
// applyPathPrefetchResolve() (only a successful apply stamps the held task's own
// attempted-flag), but if review-rejection retries (reject-retry-check.js's own generic
// cap, unrelated to this tier system) exhaust FIRST, the resolveId permanently "exists" in
// queue/blocked/ -- so this loop refuses to ever regenerate it, while the held task's own
// flags still say "eligible", forever. Two real held tasks hit exactly this deadlock,
// silently starving the high-reasoning worker lane of its only remaining work.
test('nextPathPrefetchResolveTask self-heals a held task whose retry was review-rejected and exhausted (never reached apply)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  writeHeldTask(dir, 'held-1', { reason: 'no-match', suggestionAttempted: true });
  writeProjectGraph(dir, ['src/foo.ts']);
  // The high-reasoning retry's OWN resolve task exists, but terminated in blocked/ --
  // exhausted at review, never applied.
  const blockedDir = path.join(dir, 'queue', 'blocked');
  fs.mkdirSync(blockedDir, { recursive: true });
  fs.writeFileSync(
    path.join(blockedDir, 'path-prefetch-resolve-held-1-attempt1-highreasoning.json'),
    JSON.stringify({ id: 'path-prefetch-resolve-held-1-attempt1-highreasoning', history: [{ stage: 'exhausted' }] }),
  );

  const { nextPathPrefetchResolveTask } = freshTaskSources(dir);
  assert.equal(nextPathPrefetchResolveTask(), null, 'must not try to regenerate the same resolveId');

  const held = JSON.parse(fs.readFileSync(path.join(dir, 'queue', 'needs-clarification', 'held-1.json'), 'utf8'));
  assert.equal(held.needsClarification.highReasoningAttempted, true, 'must self-heal the flag so this held task is no longer offered on future ticks either');
});

// Brain Dump (2026-08-18, "build a system" for needs-clarification): a THIRD tier once
// both automatic attempts are spent -- periodic reattempt, on an interval, rather than
// permanently stuck until a human opens Discuss. These pin down all three real states.
test('nextPathPrefetchResolveTask skips a held task once BOTH tiers have been attempted, until the periodic-reattempt interval has passed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  writeHeldTask(dir, 'held-1', { reason: 'no-match', suggestionAttempted: true, highReasoningAttempted: true }, { createdAt: new Date().toISOString() });
  writeProjectGraph(dir, ['src/foo.ts']);
  const { nextPathPrefetchResolveTask } = freshTaskSources(dir);
  assert.equal(nextPathPrefetchResolveTask(), null, 'not due yet -- the interval has not passed since createdAt');
});

test('nextPathPrefetchResolveTask offers a periodic reattempt once BOTH tiers are spent and the interval has passed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  const staleCreatedAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(); // 30 days ago
  writeHeldTask(dir, 'held-1', { reason: 'no-match', suggestionAttempted: true, highReasoningAttempted: true }, { createdAt: staleCreatedAt });
  writeProjectGraph(dir, ['src/foo.ts']);
  const { nextPathPrefetchResolveTask } = freshTaskSources(dir);
  const task = nextPathPrefetchResolveTask();
  assert.ok(task, 'a periodic reattempt must be offered once the interval has passed');
  assert.equal(task.id, 'path-prefetch-resolve-held-1-periodic1');
  assert.equal(task.reasoningTier, undefined, 'periodic reattempts stay low-tier -- cheap, bounded, not a Claude call');
  assert.equal(task.promptContext.periodicReattempt, true);
  assert.match(task.title, /Periodic re-check \(round 1\)/);
});

test('nextPathPrefetchResolveTask uses lastPeriodicReattemptAt (not createdAt) to schedule the NEXT periodic round', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  const veryOldCreatedAt = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000).toISOString();
  const recentReattemptAt = new Date(Date.now() - 60 * 60 * 1000).toISOString(); // 1h ago -- round 1 JUST ran
  writeHeldTask(
    dir, 'held-1',
    { reason: 'no-match', suggestionAttempted: true, highReasoningAttempted: true, lastPeriodicReattemptAt: recentReattemptAt, periodicReattemptCount: 1 },
    { createdAt: veryOldCreatedAt },
  );
  writeProjectGraph(dir, ['src/foo.ts']);
  const { nextPathPrefetchResolveTask } = freshTaskSources(dir);
  assert.equal(nextPathPrefetchResolveTask(), null, 'round 2 is not due yet -- must anchor to the last periodic attempt, not the original createdAt');
});

test('nextPathPrefetchResolveTask builds a correct task for a genuinely unresolved held task', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  writeHeldTask(dir, 'held-1', { reason: 'ambiguous', candidates: { auth: ['src/auth.ts', 'server/auth.ts'] } },
    { title: 'Fix the auth bug', promptContext: { rawText: 'Fix the auth bug' } });
  writeProjectGraph(dir, ['src/auth.ts', 'server/auth.ts', 'src/unrelated.ts']);
  const { nextPathPrefetchResolveTask } = freshTaskSources(dir);
  const task = nextPathPrefetchResolveTask();

  assert.equal(task.id, 'path-prefetch-resolve-held-1');
  assert.equal(task.domain, 'path_prefetch_resolve');
  assert.equal(task.source, 'path_prefetch_resolve');
  assert.equal(task.promptContext.heldTaskId, 'held-1');
  assert.equal(task.promptContext.rawText, 'Fix the auth bug');
  assert.equal(task.promptContext.reason, 'ambiguous');
  assert.deepEqual(task.promptContext.candidates, { auth: ['src/auth.ts', 'server/auth.ts'] });
  assert.deepEqual(new Set(task.promptContext.fileList), new Set(['src/auth.ts', 'server/auth.ts', 'src/unrelated.ts']));
});

test('nextPathPrefetchResolveTask does not re-offer a held task that already has a resolve task in queue', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  writeHeldTask(dir, 'held-1', { reason: 'no-match' });
  writeProjectGraph(dir, ['src/foo.ts']);
  const pendingDir = path.join(dir, 'queue', 'pending');
  fs.mkdirSync(pendingDir, { recursive: true });
  fs.writeFileSync(path.join(pendingDir, 'path-prefetch-resolve-held-1.json'), '{}');

  const { nextPathPrefetchResolveTask } = freshTaskSources(dir);
  assert.equal(nextPathPrefetchResolveTask(), null);
});

test('nextPathPrefetchResolveTask suffixes the resolve task id with the attempt number when attempt > 1', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  writeHeldTask(dir, 'held-1', { reason: 'no-match', attempt: 2 });
  writeProjectGraph(dir, ['src/foo.ts']);
  const { nextPathPrefetchResolveTask } = freshTaskSources(dir);
  const task = nextPathPrefetchResolveTask();
  assert.equal(task.id, 'path-prefetch-resolve-held-1-attempt2');
});

// Confirmed live 2026-08-16: a held task's first attempt lands in queue/done/ under the
// bare id, then Discuss legitimately resets suggestionAttempted to false for a second
// attempt -- but taskIdExistsInQueue() checks done/ too, so without the attempt suffix
// above, this second attempt silently found "already in queue" forever and never
// regenerated, no matter how many times the user discussed and re-triggered it.
test('nextPathPrefetchResolveTask regenerates for attempt 2 even though attempt 1 already sits in queue/done/ under the bare id', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  writeHeldTask(dir, 'held-1', { reason: 'no-match', attempt: 2 });
  writeProjectGraph(dir, ['src/foo.ts']);
  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, 'path-prefetch-resolve-held-1.json'), '{}');

  const { nextPathPrefetchResolveTask } = freshTaskSources(dir);
  const task = nextPathPrefetchResolveTask();
  assert.ok(task, 'attempt 2 must produce a new task despite attempt 1 sitting in done/ under the bare id');
  assert.equal(task.id, 'path-prefetch-resolve-held-1-attempt2');
});

test('nextPathPrefetchResolveTask processes held tasks oldest-file-first, skipping ones already resolved/attempted/in-queue', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  writeHeldTask(dir, 'held-done', { reason: 'no-match', suggestionAttempted: true, highReasoningAttempted: true });
  writeHeldTask(dir, 'held-target', { reason: 'no-match' });
  writeProjectGraph(dir, ['src/foo.ts']);
  const { nextPathPrefetchResolveTask } = freshTaskSources(dir);
  const task = nextPathPrefetchResolveTask();
  assert.ok(task);
  assert.equal(task.promptContext.heldTaskId, 'held-target');
});

function makeDagFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  fs.mkdirSync(path.join(dir, 'queue', 'done'), { recursive: true });
  return dir;
}

test('isTaskReady is true for a task with no deps field at all', () => {
  const dir = makeDagFixtureRepo();
  const { isTaskReady } = freshTaskSources(dir);
  assert.equal(isTaskReady({ id: 'x' }, dir), true);
});

test('isTaskReady is true for a task with an empty deps array', () => {
  const dir = makeDagFixtureRepo();
  const { isTaskReady } = freshTaskSources(dir);
  assert.equal(isTaskReady({ id: 'x', deps: [] }, dir), true);
});

test('isTaskReady is false when a listed dep has not reached done/', () => {
  const dir = makeDagFixtureRepo();
  const { isTaskReady } = freshTaskSources(dir);
  assert.equal(isTaskReady({ id: 'x', deps: ['upstream-task'] }, dir), false);
});

test('isTaskReady is true only once EVERY listed dep has reached done/', () => {
  const dir = makeDagFixtureRepo();
  const { isTaskReady } = freshTaskSources(dir);
  fs.writeFileSync(path.join(dir, 'queue', 'done', 'dep-a.json'), '{}');
  assert.equal(isTaskReady({ id: 'x', deps: ['dep-a', 'dep-b'] }, dir), false);
  fs.writeFileSync(path.join(dir, 'queue', 'done', 'dep-b.json'), '{}');
  assert.equal(isTaskReady({ id: 'x', deps: ['dep-a', 'dep-b'] }, dir), true);
});

test('isTaskReady does not consider a dep "done" just because it exists in pending/blocked (must be in done/ specifically)', () => {
  const dir = makeDagFixtureRepo();
  fs.mkdirSync(path.join(dir, 'queue', 'blocked'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'blocked', 'upstream-task.json'), '{}');
  const { isTaskReady } = freshTaskSources(dir);
  assert.equal(isTaskReady({ id: 'x', deps: ['upstream-task'] }, dir), false);
});

test('pendingReadinessMap reports every pending task, defaulting ready=true for the common no-deps case', () => {
  const dir = makeDagFixtureRepo();
  process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
  fs.mkdirSync(path.join(dir, 'queue', 'pending'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'pending', 'task-a.json'), JSON.stringify({ id: 'task-a' }));
  fs.writeFileSync(path.join(dir, 'queue', 'pending', 'task-b.json'), JSON.stringify({ id: 'task-b', deps: ['not-done-yet'] }));
  const { pendingReadinessMap } = freshTaskSources(dir);
  assert.deepEqual(pendingReadinessMap(), { 'task-a': true, 'task-b': false });
});

test('pendingReadinessMap treats a malformed pending file as ready rather than letting a readiness bug block a claimable task', () => {
  const dir = makeDagFixtureRepo();
  process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
  fs.mkdirSync(path.join(dir, 'queue', 'pending'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'pending', 'broken.json'), 'not valid json');
  const { pendingReadinessMap } = freshTaskSources(dir);
  assert.deepEqual(pendingReadinessMap(), { broken: true });
});

test('pendingReadinessMap returns {} when pending/ does not exist', () => {
  const dir = makeDagFixtureRepo();
  process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
  const { pendingReadinessMap } = freshTaskSources(dir);
  assert.deepEqual(pendingReadinessMap(), {});
});

// --- parseStrongLeadsFromIndex / nextDeepDiveTask project scoping (2026-07-27) ----------
// See task-sources.js's writeTask() comment for the incident this traces back to: INDEX.md
// already recorded which project a lead was discovered for (the "Relevant to" column,
// written by nextProjectSearchTask()'s own projectTag convention), but deep_dive/arch_import
// silently discarded it and treated every Strong lead as fair game for whichever project's
// pipeline happened to be running.

function fixtureIndexMd(rows) {
  const tableRows = rows.map((r) => `| [${r.name}](${r.url}) | github | Some description. | ${r.relevantTo} -- some reason. | lead |`).join('\n');
  const notesRows = rows.map((r) => `### ${r.name}\n\nSome notes.`).join('\n\n');
  return [
    '# Index',
    '',
    '| Project | Source | Description | Relevant to | Status |',
    '|---|---|---|---|---|',
    tableRows,
    '',
    '## Notes',
    '',
    notesRows,
    '',
  ].join('\n');
}

test('parseStrongLeadsFromIndex extracts the relevantTo project name from the "Relevant to" column', () => {
  const dir = makeDagFixtureRepo();
  const { parseStrongLeadsFromIndex } = freshTaskSources(dir);
  const text = fixtureIndexMd([
    { name: 'lead-one', url: 'https://github.com/x/lead-one', relevantTo: 'TaxHarvest' },
    { name: 'lead-two', url: 'https://github.com/x/lead-two', relevantTo: 'agent-manager' },
  ]);
  const leads = parseStrongLeadsFromIndex(text);
  assert.equal(leads.length, 2);
  assert.equal(leads.find((l) => l.name === 'lead-one').relevantTo, 'TaxHarvest');
  assert.equal(leads.find((l) => l.name === 'lead-two').relevantTo, 'agent-manager');
});

test('parseStrongLeadsFromIndex only returns Strong (Notes-section) leads, same as before this fix', () => {
  const dir = makeDagFixtureRepo();
  const { parseStrongLeadsFromIndex } = freshTaskSources(dir);
  // Weak lead: in the table but with no matching '### name' Notes subsection.
  const text = fixtureIndexMd([{ name: 'strong-lead', url: 'https://github.com/x/s', relevantTo: 'TaxHarvest' }])
    .replace('## Notes\n\n### strong-lead', '## Notes\n\n### strong-lead')
    + '\n| [weak-lead](https://github.com/x/w) | github | desc | TaxHarvest -- reason. | lead |\n';
  const leads = parseStrongLeadsFromIndex(text);
  assert.deepEqual(leads.map((l) => l.name), ['strong-lead']);
});

function makeDeepDiveFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  process.env.AGENT_MANAGER_PROJECT_SEARCH_INDEX_PATH = path.join(dir, 'INDEX.md');
  process.env.AGENT_MANAGER_DEEP_DIVE_COVERAGE_PATH = path.join(dir, 'deep-dive-coverage.json');
  return dir;
}

test('nextDeepDiveTask never attempts to onboard a lead relevant to a DIFFERENT project (no clone side effect)', () => {
  const dir = makeDeepDiveFixtureRepo();
  const otherProjectTag = path.basename(dir) + '-a-totally-different-project';
  fs.writeFileSync(process.env.AGENT_MANAGER_PROJECT_SEARCH_INDEX_PATH, fixtureIndexMd([
    { name: 'unrelated-lead', url: 'https://github.com/x/unrelated', relevantTo: otherProjectTag },
  ]));
  const { nextDeepDiveTask } = freshTaskSources(dir);
  assert.equal(nextDeepDiveTask(), null);
  // The real proof this is the scoping filter working, not just "no leads at all": the
  // coverage file was never even written, meaning onboardDeepDiveProject() (which shells
  // out to a real `git clone`) was never attempted for the excluded lead -- writeFileSync
  // for deep-dive-coverage.json only fires when something actually changed.
  assert.equal(fs.existsSync(process.env.AGENT_MANAGER_DEEP_DIVE_COVERAGE_PATH), false);
});

test('nextDeepDiveTask excludes an already-onboarded project whose relevantToProject does not match the current project', () => {
  const dir = makeDeepDiveFixtureRepo();
  fs.writeFileSync(process.env.AGENT_MANAGER_PROJECT_SEARCH_INDEX_PATH, fixtureIndexMd([]));
  // Pre-seed an already-onboarded project (as if a prior run under a DIFFERENT repoRoot did
  // the real cloning/graph-build) tagged for some other project entirely.
  fs.writeFileSync(process.env.AGENT_MANAGER_DEEP_DIVE_COVERAGE_PATH, JSON.stringify({
    projects: {
      'someproject': {
        sourceUrl: 'https://github.com/x/someproject',
        clonePath: path.join(dir, 'clones', 'someproject'),
        communities: [{ id: 0, name: 'root', lastReviewedAt: null, actionItemCount: null }],
        relevantToProject: 'some-other-project-entirely',
      },
    },
  }));
  const { nextDeepDiveTask } = freshTaskSources(dir);
  assert.equal(nextDeepDiveTask(), null, 'a community from a project onboarded for a different consumer must never be offered here');
});

test('nextDeepDiveTask queues only the community with local files, records the empty one as no-local-files, and does not re-check it', () => {
  const dir = makeDeepDiveFixtureRepo();
  const tag = path.basename(dir);
  fs.writeFileSync(process.env.AGENT_MANAGER_PROJECT_SEARCH_INDEX_PATH, fixtureIndexMd([]));
  const clonePath = path.join(dir, 'clones', 'someproject');
  fs.mkdirSync(path.join(clonePath, 'src'), { recursive: true });
  fs.writeFileSync(path.join(clonePath, 'src', 'a.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(clonePath, '.deep-dive-graph.json'), JSON.stringify({
    nodes: [
      { id: 'n1', community: 1, source_file: 'src/a.js' },
      { id: 'n2', community: 0, source_file: null },
    ],
    links: [{ source: 'n1', target: 'n2' }],
  }));
  fs.writeFileSync(process.env.AGENT_MANAGER_DEEP_DIVE_COVERAGE_PATH, JSON.stringify({
    projects: {
      someproject: {
        sourceUrl: 'https://github.com/x/someproject',
        clonePath,
        relevantToProject: tag,
        communities: [
          { id: 0, name: 'no-files', lastReviewedAt: null, actionItemCount: null },
          { id: 1, name: 'with-files', lastReviewedAt: null, actionItemCount: null },
        ],
      },
    },
  }));
  const { nextDeepDiveTask } = freshTaskSources(dir);
  const first = nextDeepDiveTask();
  assert.ok(first, 'the community with local files must still be queued');
  assert.equal(first.promptContext.communityId, 1);
  assert.ok(first.promptContext.files.length > 0, 'promptContext.files must be non-empty');
  const cov = JSON.parse(fs.readFileSync(process.env.AGENT_MANAGER_DEEP_DIVE_COVERAGE_PATH, 'utf8'));
  const empty = cov.projects.someproject.communities.find((c) => c.id === 0);
  assert.equal(empty.skipReason, 'no-local-files', 'the empty community must be recorded with reason no-local-files');
  const second = nextDeepDiveTask();
  assert.ok(!second || second.promptContext.communityId !== 0, 'the no-local-files community must not be returned on the next call');
});

// Strengthens the no-local-files stop (the candidates loop skips a community whose skipReason is
// 'no-local-files', and the file-resolution loop sets that skipReason when a community has no
// readable local file). Each test below kills a different mutant of that stop.

test('nextDeepDiveTask never offers a community already marked no-local-files, even when its files exist on disk', () => {
  const dir = makeDeepDiveFixtureRepo();
  const tag = path.basename(dir);
  fs.writeFileSync(process.env.AGENT_MANAGER_PROJECT_SEARCH_INDEX_PATH, fixtureIndexMd([]));
  const clonePath = path.join(dir, 'clones', 'someproject');
  fs.mkdirSync(path.join(clonePath, 'src'), { recursive: true });
  fs.writeFileSync(path.join(clonePath, 'src', 'a.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(clonePath, 'src', 'b.js'), 'module.exports = 2;\n');
  fs.writeFileSync(path.join(clonePath, '.deep-dive-graph.json'), JSON.stringify({
    nodes: [
      { id: 'n1', community: 0, source_file: 'src/a.js' },
      { id: 'n2', community: 1, source_file: 'src/b.js' },
    ],
    links: [],
  }));
  fs.writeFileSync(process.env.AGENT_MANAGER_DEEP_DIVE_COVERAGE_PATH, JSON.stringify({
    projects: {
      someproject: {
        sourceUrl: 'https://github.com/x/someproject',
        clonePath,
        relevantToProject: tag,
        communities: [
          // Listed first so a mutant that ignores the mark would offer it ahead of the sibling.
          { id: 0, name: 'marked-but-has-files', lastReviewedAt: null, actionItemCount: null, skipReason: 'no-local-files' },
          { id: 1, name: 'unmarked', lastReviewedAt: null, actionItemCount: null },
        ],
      },
    },
  }));
  const { nextDeepDiveTask } = freshTaskSources(dir);
  const task = nextDeepDiveTask();
  assert.ok(task, 'the unmarked sibling community must still be queued');
  assert.equal(task.promptContext.communityId, 1, 'the marked community must be skipped even though its file is readable');
});

test('nextDeepDiveTask returns null when the only community is marked no-local-files (mark alone is enough to stop it)', () => {
  const dir = makeDeepDiveFixtureRepo();
  const tag = path.basename(dir);
  fs.writeFileSync(process.env.AGENT_MANAGER_PROJECT_SEARCH_INDEX_PATH, fixtureIndexMd([]));
  const clonePath = path.join(dir, 'clones', 'someproject');
  fs.mkdirSync(path.join(clonePath, 'src'), { recursive: true });
  fs.writeFileSync(path.join(clonePath, 'src', 'a.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(clonePath, '.deep-dive-graph.json'), JSON.stringify({
    nodes: [{ id: 'n1', community: 0, source_file: 'src/a.js' }],
    links: [],
  }));
  fs.writeFileSync(process.env.AGENT_MANAGER_DEEP_DIVE_COVERAGE_PATH, JSON.stringify({
    projects: {
      someproject: {
        sourceUrl: 'https://github.com/x/someproject',
        clonePath,
        relevantToProject: tag,
        communities: [{ id: 0, name: 'marked', lastReviewedAt: null, actionItemCount: null, skipReason: 'no-local-files' }],
      },
    },
  }));
  const { nextDeepDiveTask } = freshTaskSources(dir);
  assert.equal(nextDeepDiveTask(), null, 'a marked community must never be returned, even on its own');
});

test('nextDeepDiveTask records a community whose nodes carry no source_file as no-local-files and returns null', () => {
  const dir = makeDeepDiveFixtureRepo();
  const tag = path.basename(dir);
  fs.writeFileSync(process.env.AGENT_MANAGER_PROJECT_SEARCH_INDEX_PATH, fixtureIndexMd([]));
  const clonePath = path.join(dir, 'clones', 'someproject');
  fs.mkdirSync(clonePath, { recursive: true });
  fs.writeFileSync(path.join(clonePath, '.deep-dive-graph.json'), JSON.stringify({
    nodes: [{ id: 'n1', community: 0, source_file: null }],
    links: [],
  }));
  fs.writeFileSync(process.env.AGENT_MANAGER_DEEP_DIVE_COVERAGE_PATH, JSON.stringify({
    projects: {
      someproject: {
        sourceUrl: 'https://github.com/x/someproject',
        clonePath,
        relevantToProject: tag,
        communities: [{ id: 0, name: 'no-source-files', lastReviewedAt: null, actionItemCount: null }],
      },
    },
  }));
  const { nextDeepDiveTask } = freshTaskSources(dir);
  assert.equal(nextDeepDiveTask(), null, 'an ungroundable community must never produce a task');
  const cov = JSON.parse(fs.readFileSync(process.env.AGENT_MANAGER_DEEP_DIVE_COVERAGE_PATH, 'utf8'));
  assert.equal(cov.projects.someproject.communities[0].skipReason, 'no-local-files', 'the skip must be persisted to the coverage file');
});

test('nextDeepDiveTask excludes an already-onboarded project with NO relevantToProject at all (legacy, predates the scoping fix)', () => {
  const dir = makeDeepDiveFixtureRepo();
  fs.writeFileSync(process.env.AGENT_MANAGER_PROJECT_SEARCH_INDEX_PATH, fixtureIndexMd([]));
  fs.writeFileSync(process.env.AGENT_MANAGER_DEEP_DIVE_COVERAGE_PATH, JSON.stringify({
    projects: {
      'someproject': {
        sourceUrl: 'https://github.com/x/someproject',
        clonePath: path.join(dir, 'clones', 'someproject'),
        communities: [{ id: 0, name: 'root', lastReviewedAt: null, actionItemCount: null }],
        // no relevantToProject field at all
      },
    },
  }));
  const { nextDeepDiveTask } = freshTaskSources(dir);
  assert.equal(nextDeepDiveTask(), null, 'an untagged legacy project must fail closed, not be silently offered');
});

// --- offline-connectivity gate (2026-08-16) ---------------------------------------------
// See connectivity-check.js's own header for the incident: project_search tasks kept
// getting drafted and dumped into queue/blocked/ in bulk while the internet connection
// was down, since nothing upstream ever checked connectivity before spending a
// plan+implement pass on a task guaranteed to fail. nextProjectSearchTask() and
// nextDeepDiveTask()'s onboarding step (a real `git clone`) both gate on isOnline() now.
//
// Injects a fake connectivity-check.js module via require.cache -- same technique
// freshTaskSources() above already uses for task-source-registry.js/apply-group-a.js,
// extended to this new dependency so these tests never make a real network call (fast,
// deterministic, no dependency on this machine's actual connectivity).
function mockConnectivity(online) {
  const connectivityPath = require.resolve('./connectivity-check.js');
  require.cache[connectivityPath] = {
    id: connectivityPath,
    filename: connectivityPath,
    loaded: true,
    exports: { isOnline: () => online },
  };
}

function makeProjectSearchFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  fs.writeFileSync(path.join(dir, 'CONTEXT.md'), 'Some project context for search query generation.');
  return dir;
}

test('nextProjectSearchTask returns null while offline, before generating any task', () => {
  const dir = makeProjectSearchFixtureRepo();
  mockConnectivity(false);
  const { nextProjectSearchTask } = freshTaskSources(dir);
  assert.equal(nextProjectSearchTask(), null);
});

test('nextProjectSearchTask still returns a real task while online (no regression from the gate)', () => {
  const dir = makeProjectSearchFixtureRepo();
  mockConnectivity(true);
  const { nextProjectSearchTask } = freshTaskSources(dir);
  const task = nextProjectSearchTask();
  assert.ok(task, 'expected a real task while online');
  assert.equal(task.domain, 'project_search');
});

test('nextDeepDiveTask does not attempt onboarding (no git clone side effect) while offline', () => {
  const dir = makeDeepDiveFixtureRepo();
  const projectTag = path.basename(dir);
  // A Strong lead relevant to THIS project -- would normally trigger a real `git clone`
  // in onboardDeepDiveProject() the moment nextDeepDiveTask() runs.
  fs.writeFileSync(process.env.AGENT_MANAGER_PROJECT_SEARCH_INDEX_PATH, fixtureIndexMd([
    { name: 'some-lead', url: 'https://github.com/x/some-lead', relevantTo: projectTag },
  ]));
  mockConnectivity(false);
  const { nextDeepDiveTask } = freshTaskSources(dir);
  assert.equal(nextDeepDiveTask(), null);
  // Same "did the clone actually get attempted" proof the pre-existing scoping tests
  // above use: deep-dive-coverage.json only gets written when onboarding actually ran
  // (coverageChanged), so its absence proves onboardDeepDiveProject() -- and the git
  // clone inside it -- was never even attempted while offline.
  assert.equal(fs.existsSync(process.env.AGENT_MANAGER_DEEP_DIVE_COVERAGE_PATH), false);
});

test('nextDeepDiveTask never calls isOnline at all when nothing actually needs onboarding', () => {
  const dir = makeDeepDiveFixtureRepo();
  fs.writeFileSync(process.env.AGENT_MANAGER_PROJECT_SEARCH_INDEX_PATH, fixtureIndexMd([]));
  const connectivityPath = require.resolve('./connectivity-check.js');
  require.cache[connectivityPath] = {
    id: connectivityPath,
    filename: connectivityPath,
    loaded: true,
    // Throws if ever invoked -- proves the "only probe when a lead actually needs
    // onboarding" optimization (see nextDeepDiveTask's own comment) really holds, not
    // just that the offline case happens to return null for some other reason.
    exports: { isOnline: () => { throw new Error('isOnline should not be called when there is nothing to onboard'); } },
  };
  const { nextDeepDiveTask } = freshTaskSources(dir);
  assert.doesNotThrow(() => nextDeepDiveTask());
});

// 2026-08-19, Grimmethy: "the app is telling me we have 0 needs clarification tasks.
// Please investigate" -- the count itself was accurate, but tracing one specific task
// (genuinely held for clarification, then resolved) turned up a real bug: nextAdhocTask()
// used to rebuild the task object from a hardcoded field list (id/domain/source/title/
// promptContext), silently dropping everything else in the file -- including `history`,
// which is exactly what a resolved needs-clarification task's real audit trail lives in
// (api_task_resolve_clarification in python/dashboard/app.py moves that SAME file, with
// its full history, straight into queue/adhoc/ for this function to pick up). The fix
// spreads the whole file through and only force-overrides the fields this source's
// contract actually requires.
function makeAdhocFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-test-'));
  return dir;
}

function writeAdhocFile(dir, filename, contents) {
  const adhocDir = path.join(dir, 'queue', 'adhoc');
  fs.mkdirSync(adhocDir, { recursive: true });
  fs.writeFileSync(path.join(adhocDir, filename), JSON.stringify(contents));
}

test('nextAdhocTask preserves history and other fields already on the file (not just id/title/promptContext)', () => {
  const dir = makeAdhocFixtureRepo();
  writeAdhocFile(dir, 'resolved-task.json', {
    id: 'adhoc-resolved-task-1',
    title: 'A task that was held for clarification and then resolved',
    promptContext: { rawText: 'do the thing', prefetchedPaths: ['src/foo.js'] },
    createdAt: '2026-08-19T00:00:00.000Z',
    history: [
      { stage: 'created', at: '2026-08-19T00:00:00.000Z', detail: 'manual' },
      { status: 'needs-clarification', at: '2026-08-19T00:01:00.000Z' },
      { status: 'resolved', at: '2026-08-19T00:02:00.000Z', note: 'user picked src/foo.js' },
    ],
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task);
  assert.equal(task.history.length, 3);
  assert.equal(task.history[2].status, 'resolved');
  assert.equal(task.createdAt, '2026-08-19T00:00:00.000Z');
  assert.deepEqual(task.promptContext.prefetchedPaths, ['src/foo.js']);
});

test('nextDerivedTask reads queue/derived/ and stamps source:derived_task (not manual), domain:adhoc', () => {
  const dir = makeAdhocFixtureRepo();
  const derivedDir = path.join(dir, 'queue', 'derived');
  fs.mkdirSync(derivedDir, { recursive: true });
  fs.writeFileSync(path.join(derivedDir, 'd1.json'), JSON.stringify({
    id: 'adhoc-brain-dump-bd-x-1', title: 'a debrief Now-What follow-up',
    source: 'derived_task', domain: 'adhoc',
    promptContext: { rawText: 'do the follow-up', derivedFrom: { source: 'pipeline_debrief', stage: 'now-what' } },
  }));
  const { nextDerivedTask, nextAdhocTask } = freshTaskSources(dir);
  const task = nextDerivedTask();
  assert.ok(task);
  assert.equal(task.source, 'derived_task');
  assert.equal(task.domain, 'adhoc');
  assert.deepEqual(task.promptContext.derivedFrom, { source: 'pipeline_debrief', stage: 'now-what' });
  // nextAdhocTask only scans queue/adhoc/ -- it must NOT also pick up a derived task
  assert.equal(nextAdhocTask(), null);
});

test('derived_task is registered at priority 48 and is NOT one of getNextTask()\'s always-allowed sources', () => {
  const dir = makeAdhocFixtureRepo();
  freshTaskSources(dir);
  const { getRegisteredSource } = require('./task-source-registry.js');
  const dt = getRegisteredSource('derived_task');
  assert.ok(dt);
  assert.equal(dt.priority, 48);
  assert.equal(dt.reasoningTier, 'high');
  assert.equal(dt.reportClass, 'housekeeping');
});

// 2026-09-08, Grimmethy: root-caused live -- a requeued adhoc task's real audit trail
// (needs-clarification cycles, staleness-flag notes, the requeue reasoning itself) was
// vanishing the moment it got re-claimed. nextAdhocTask() above correctly preserves
// history (the test just above proves it) -- but writeTask(), called on EVERY source's
// next task including adhoc's on the way into queue/pending/, unconditionally reset
// history to [] and re-stamped createdAt to now, undoing that preservation one call
// later. These tests exercise the REAL pipeline (nextAdhocTask() -> writeTask()), since
// writeTask() alone had zero direct test coverage before this -- exactly how a fix one
// layer down got silently defeated one layer up without anything catching it.
test('writeTask preserves an already-in-progress adhoc task\'s real history and original createdAt, not just id/title', () => {
  const dir = makeAdhocFixtureRepo();
  writeAdhocFile(dir, 'resolved-task.json', {
    id: 'adhoc-resolved-task-2',
    title: 'A task that was held for clarification and then resolved',
    createdAt: '2026-08-19T00:00:00.000Z',
    history: [
      { stage: 'created', at: '2026-08-19T00:00:00.000Z', detail: 'manual' },
      { stage: 'needs-clarification', at: '2026-08-19T00:01:00.000Z' },
      { stage: 'requeued', at: '2026-08-19T00:02:00.000Z', detail: 'clean-state retry 1/1' },
    ],
  });

  const { nextAdhocTask, writeTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  const file = writeTask(task);
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));

  assert.equal(written.history.length, 3, 'the real history must survive into queue/pending/, not get reset to a single created event');
  assert.deepEqual(written.history.map((h) => h.stage), ['created', 'needs-clarification', 'requeued']);
  assert.equal(written.createdAt, '2026-08-19T00:00:00.000Z', 'the task\'s real original createdAt must survive, not get stamped to now');
});

test('writeTask still gives a genuinely brand-new task (no prior history) a fresh single created event', () => {
  const dir = makeAdhocFixtureRepo();
  writeAdhocFile(dir, 'brand-new.json', { id: 'adhoc-brand-new-1', title: 'Never seen before' });

  const { nextAdhocTask, writeTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  const file = writeTask(task);
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));

  assert.equal(written.history.length, 1);
  assert.equal(written.history[0].stage, 'created');
  assert.ok(written.createdAt, 'a brand-new task still gets a real createdAt stamp');
});

test('nextAdhocTask still force-overrides domain/source/id regardless of what the file itself claims', () => {
  const dir = makeAdhocFixtureRepo();
  writeAdhocFile(dir, 'spoofed.json', {
    id: 'adhoc-spoofed-1',
    domain: 'arch_review', // a hand-edited file claiming a domain it has no business claiming
    source: 'arch_discovery',
    title: 'Should not be able to fake its own domain/source',
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task);
  assert.equal(task.domain, 'adhoc');
  assert.equal(task.source, 'manual');
  assert.equal(task.id, 'adhoc-spoofed-1');
});

test('nextAdhocTask still carries preDrafted/implementResponse/planResponse through (the 2026-07-25 fix this change subsumes)', () => {
  const dir = makeAdhocFixtureRepo();
  writeAdhocFile(dir, 'predrafted.json', {
    id: 'adhoc-predrafted-1',
    title: 'Already has its answer',
    preDrafted: true,
    implementResponse: 'the real diff',
    planResponse: 'the real plan',
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task);
  assert.equal(task.preDrafted, true);
  assert.equal(task.implementResponse, 'the real diff');
  assert.equal(task.planResponse, 'the real plan');
});

// 2026-09-06, Grimmethy: "Give decompose children a priority bump above generic adhoc/
// brain-dump work" -- root-caused live: a stacked file-decompose sub-task (task.atomic:
// true) sat ready in queue/adhoc/ for 25+ minutes while both reasoning-tier worker lanes
// churned through an ever-growing organic brain-dump backlog with older mtimes. All of it
// shares the same registered 'adhoc' source/priority, so the only lever available is
// nextAdhocTask()'s own internal ordering: a decompose child (atomic:true) now sorts
// ahead of ordinary adhoc/brain-dump candidates regardless of mtime.
test('nextAdhocTask picks an atomic (file-decompose child) candidate ahead of an older ordinary adhoc task', () => {
  const dir = makeAdhocFixtureRepo();
  // Written FIRST -- older mtime, would win under plain FIFO.
  writeAdhocFile(dir, 'a-ordinary.json', {
    id: 'adhoc-brain-dump-ordinary-1',
    title: 'An ordinary brain-dump-derived task',
  });
  // Written SECOND -- newer mtime, but atomic:true must still win.
  writeAdhocFile(dir, 'b-decompose-child.json', {
    id: 'adhoc-decompose-hub-x-02-child',
    title: 'A stacked file-decompose move child',
    atomic: true,
    stacked: { branch: 'agent/decompose-hub-x', seq: 2, total: 3 },
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task);
  assert.equal(task.id, 'adhoc-decompose-hub-x-02-child', 'the atomic decompose child must win despite its newer mtime');
});

// premiumPriority (2026-09-08, Grimmethy: "I just watched 2 tasks get picked instead of
// the target. I also can't see the target when I try to select it in the workers task
// select field." -- root-caused live: this sort never looked at premiumPriority at all,
// so the operator-set "keep this at the front of the WHOLE queue" flag was silently
// inert on the real automatic claim path). Must outrank BOTH an ordinary task's mtime
// AND the atomic/decompose-child bump above -- premiumPriority is the top-level override.
test('nextAdhocTask picks a premiumPriority candidate ahead of an atomic decompose child and an older ordinary task', () => {
  const dir = makeAdhocFixtureRepo();
  writeAdhocFile(dir, 'a-older-ordinary.json', { id: 'adhoc-older-ordinary-1', title: 'older ordinary' });
  writeAdhocFile(dir, 'b-decompose-child.json', {
    id: 'adhoc-decompose-hub-x-02-child', title: 'A stacked file-decompose move child', atomic: true,
  });
  writeAdhocFile(dir, 'c-premium.json', {
    id: 'adhoc-premium-1', title: 'Operator-pinned to the front', premiumPriority: true,
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task);
  assert.equal(task.id, 'adhoc-premium-1', 'premiumPriority must win over both atomic and mtime ordering');
});

// Premium rotation (2026-10-15): a premium task that keeps getting blocked must not hold the front of the generation order.
test('nextAdhocTask: a fresh premium candidate goes before a twice-blocked premium one, which still goes before an ordinary task', () => {
  const dir = makeAdhocFixtureRepo();
  const recent = () => new Date(Date.now() - 10 * 60_000).toISOString();
  writeAdhocFile(dir, 'a-demoted.json', {
    id: 'adhoc-demoted-1', title: 'keeps blocking', premiumPriority: true,
    draftAttempts: [{ outcome: 'blocked', finishedAt: recent() }, { outcome: 'blocked', finishedAt: recent() }],
  });
  writeAdhocFile(dir, 'b-ordinary.json', { id: 'adhoc-ordinary-1', title: 'ordinary' });
  writeAdhocFile(dir, 'c-fresh.json', { id: 'adhoc-fresh-premium-1', title: 'fresh premium', premiumPriority: true });
  const { nextAdhocTask } = freshTaskSources(dir);
  assert.equal(nextAdhocTask().id, 'adhoc-fresh-premium-1', 'the fresh premium candidate wins over the older, twice-blocked one');
});

test('nextAdhocTask: with only a twice-blocked premium task and an ordinary one, the premium task is still picked (flag kept)', () => {
  const dir = makeAdhocFixtureRepo();
  const recent = () => new Date(Date.now() - 10 * 60_000).toISOString();
  writeAdhocFile(dir, 'a-ordinary.json', { id: 'adhoc-ordinary-2', title: 'ordinary' });
  writeAdhocFile(dir, 'b-demoted.json', {
    id: 'adhoc-demoted-2', title: 'keeps blocking', premiumPriority: true,
    draftAttempts: [{ outcome: 'blocked', finishedAt: recent() }, { outcome: 'blocked', finishedAt: recent() }],
  });
  const { nextAdhocTask } = freshTaskSources(dir);
  assert.equal(nextAdhocTask().id, 'adhoc-demoted-2');
});

test('nextAdhocTask: AGENT_MANAGER_PREMIUM_ROTATION=off restores today\'s order (oldest premium first)', () => {
  const dir = makeAdhocFixtureRepo();
  const recent = () => new Date(Date.now() - 10 * 60_000).toISOString();
  writeAdhocFile(dir, 'a-demoted.json', {
    id: 'adhoc-demoted-3', title: 'keeps blocking', premiumPriority: true,
    draftAttempts: [{ outcome: 'blocked', finishedAt: recent() }, { outcome: 'blocked', finishedAt: recent() }],
  });
  writeAdhocFile(dir, 'b-fresh.json', { id: 'adhoc-fresh-premium-3', title: 'fresh premium', premiumPriority: true });
  const prev = process.env.AGENT_MANAGER_PREMIUM_ROTATION;
  process.env.AGENT_MANAGER_PREMIUM_ROTATION = 'off';
  try {
    const { nextAdhocTask } = freshTaskSources(dir);
    assert.equal(nextAdhocTask().id, 'adhoc-demoted-3');
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_PREMIUM_ROTATION; else process.env.AGENT_MANAGER_PREMIUM_ROTATION = prev;
  }
});

test('nextAdhocTask still applies oldest-first FIFO within each tier (two ordinary tasks, or two decompose children)', () => {
  const dir = makeAdhocFixtureRepo();
  writeAdhocFile(dir, 'a-older-ordinary.json', { id: 'adhoc-older-ordinary-1', title: 'older ordinary' });
  writeAdhocFile(dir, 'b-newer-ordinary.json', { id: 'adhoc-newer-ordinary-1', title: 'newer ordinary' });

  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task);
  assert.equal(task.id, 'adhoc-older-ordinary-1', 'FIFO must still hold within the ordinary tier');
});

// Hub priority (2026-09-09, Grimmethy: "The highest priority hub should always be worked
// on next until it is either ready to merge or gets blocked"). Within the decompose-child
// band, a child of the higher-priority hub (lower hubPriority number) is claimed first,
// even with a newer mtime, so workers drain one hub before starting another.
function writeHubFile(dir, hub) {
  const coordDir = path.join(dir, 'queue', 'coordinating');
  fs.mkdirSync(coordDir, { recursive: true });
  fs.writeFileSync(path.join(coordDir, `${hub.id}.json`), JSON.stringify(hub));
}

test('nextAdhocTask claims the higher-priority hub\'s child first (lower hubPriority wins over a newer mtime)', () => {
  const dir = makeAdhocFixtureRepo();
  writeHubFile(dir, { id: 'hub-low', title: 'urgent hub', status: 'coordinating', hubPriority: 1, createdAt: '2026-09-09T00:00:00Z' });
  writeHubFile(dir, { id: 'hub-high', title: 'later hub', status: 'coordinating', hubPriority: 50, createdAt: '2026-09-08T00:00:00Z' });
  // Written FIRST (older mtime) -- belongs to the LOWER-priority hub.
  writeAdhocFile(dir, 'a-child-of-hub-high.json', {
    id: 'adhoc-child-of-hub-high', title: 'child of the later hub', atomic: true,
    promptContext: { decomposedFrom: 'hub-high' },
  });
  // Written SECOND (newer mtime) -- belongs to the higher-priority hub, must still win.
  writeAdhocFile(dir, 'b-child-of-hub-low.json', {
    id: 'adhoc-child-of-hub-low', title: 'child of the urgent hub', atomic: true,
    promptContext: { decomposedFrom: 'hub-low' },
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task);
  assert.equal(task.id, 'adhoc-child-of-hub-low', 'the urgent hub\'s child must be claimed first despite its newer mtime');
});

test('nextAdhocTask treats a non-atomic child of a live hub as hub work (ahead of an older ordinary task) and orders unranked hubs oldest-first', () => {
  const dir = makeAdhocFixtureRepo();
  writeHubFile(dir, { id: 'hub-older', title: 'older unranked hub', status: 'coordinating', createdAt: '2026-09-01T00:00:00Z' });
  writeHubFile(dir, { id: 'hub-newer', title: 'newer unranked hub', status: 'coordinating', createdAt: '2026-09-05T00:00:00Z' });
  writeAdhocFile(dir, 'a-ordinary.json', { id: 'adhoc-ordinary-old', title: 'an ordinary older brain-dump task' });
  writeAdhocFile(dir, 'b-child-newer-hub.json', {
    id: 'adhoc-child-newer-hub', title: 'generic decompose child, newer hub',
    promptContext: { decomposedFrom: 'hub-newer' },
  });
  writeAdhocFile(dir, 'c-child-older-hub.json', {
    id: 'adhoc-child-older-hub', title: 'generic decompose child, older hub',
    promptContext: { decomposedFrom: 'hub-older' },
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task);
  assert.equal(task.id, 'adhoc-child-older-hub',
    'a live hub\'s child outranks an ordinary task, and the older unranked hub goes first');
});

test('nextAdhocTask falls back to ordinary ordering once a child\'s hub is no longer in coordinating/', () => {
  const dir = makeAdhocFixtureRepo();
  // No hub file written -- the hub already completed and left coordinating/.
  writeAdhocFile(dir, 'a-older-ordinary.json', { id: 'adhoc-older-ordinary-1', title: 'older ordinary' });
  writeAdhocFile(dir, 'b-orphaned-hub-child.json', {
    id: 'adhoc-orphaned-child', title: 'child whose hub already shipped',
    promptContext: { decomposedFrom: 'hub-long-gone' },
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task);
  assert.equal(task.id, 'adhoc-older-ordinary-1', 'with no live hub, the orphaned child competes on plain mtime');
});

// S1 of the hub-tasks extraction (2026-09-23): 'adhoc's hubOrder hook is resolved from its
// own source registration, not called on hub-priority.js directly -- proves a registration
// can actually override the ordering nextAdhocTask uses, which is the whole point of
// putting a hook there. A hub-tasks plugin would register something like this in place of
// the DEFAULT_HUB_ORDER bundle every source falls back to today.
test('nextAdhocTask honors a hubOrder override on the adhoc registration instead of the default bundle', () => {
  const dir = makeAdhocFixtureRepo();
  writeHubFile(dir, { id: 'hub-a', title: 'hub a', status: 'coordinating', createdAt: '2026-09-01T00:00:00Z' });
  writeAdhocFile(dir, 'a-older-ordinary.json', { id: 'adhoc-older-ordinary-1', title: 'older ordinary' });
  writeAdhocFile(dir, 'b-newer-hub-child.json', {
    id: 'adhoc-newer-hub-child', title: 'newer hub child', promptContext: { decomposedFrom: 'hub-a' },
  });

  const { updateTaskSource } = require('./task-source-registry.js');
  const { nextAdhocTask } = freshTaskSources(dir);
  // Override: hub work is never prioritized (isHubWork always false) -- inverts the
  // default's "hub children jump the ordinary queue" behavior, proving the sort actually
  // reads this registration's hook rather than hub-priority.js's own exports.
  updateTaskSource('adhoc', {
    hubOrder: { orderCandidate: () => ({ isHubWork: false, hubKey: { isHubChild: false } }), compareKeys: () => 0, siblingHolds: () => false },
  });
  const task = nextAdhocTask();
  assert.ok(task);
  assert.equal(task.id, 'adhoc-older-ordinary-1', 'with hub prioritization disabled by the override, plain mtime FIFO must decide instead');
});

// dependsOn (2026-08-22, Grimmethy: "We need some systematic way to prioritize what
// order adhoc tasks get completed in. Those with dependencies on new adhoc tasks are
// absolutely going to need to be done after the dependency is completed") -- satisfied
// only once the dependency is actually MERGED (mergedAt set on its queue/done/ record by
// api_git_merge_branch), not just done, since a dependent task's fresh git worktree
// starts from origin/<mainBranch> and would draft against code that doesn't have an
// unmerged dependency's fix yet.
function writeDoneFile(dir, id, contents) {
  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, `${id}.json`), JSON.stringify(contents));
}

test('nextAdhocTask skips a candidate whose dependency has not been merged (dependency missing entirely)', () => {
  const dir = makeAdhocFixtureRepo();
  writeAdhocFile(dir, 'blocked.json', {
    id: 'adhoc-blocked-1',
    title: 'Depends on a fix that has not landed at all',
    dependsOn: ['adhoc-prereq-1'],
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  assert.equal(nextAdhocTask(), null);
});

test('nextAdhocTask skips a candidate whose dependency reached done/ but was never merged', () => {
  const dir = makeAdhocFixtureRepo();
  writeDoneFile(dir, 'adhoc-prereq-1', { id: 'adhoc-prereq-1', title: 'prereq', branch: 'agent/adhoc-prereq-1' }); // no mergedAt
  writeAdhocFile(dir, 'blocked.json', {
    id: 'adhoc-blocked-1',
    title: 'Depends on a fix that is pushed but not merged yet',
    dependsOn: ['adhoc-prereq-1'],
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  assert.equal(nextAdhocTask(), null);
});

test('nextAdhocTask claims a candidate once its dependency is actually merged', () => {
  const dir = makeAdhocFixtureRepo();
  writeDoneFile(dir, 'adhoc-prereq-1', { id: 'adhoc-prereq-1', title: 'prereq', branch: 'agent/adhoc-prereq-1', mergedAt: '2026-08-22T00:00:00.000Z' });
  writeAdhocFile(dir, 'unblocked.json', {
    id: 'adhoc-unblocked-1',
    title: 'Depends on a fix that already merged',
    dependsOn: ['adhoc-prereq-1'],
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task);
  assert.equal(task.id, 'adhoc-unblocked-1');
});

test('nextAdhocTask skips past a blocked candidate to claim a later, unblocked one instead of stalling the whole lane', () => {
  const dir = makeAdhocFixtureRepo();
  // Older mtime -- would be picked first if not for its unmet dependency.
  writeAdhocFile(dir, 'a-blocked.json', {
    id: 'adhoc-still-blocked-1',
    title: 'Still waiting on its prereq',
    dependsOn: ['adhoc-never-landed-1'],
  });
  writeAdhocFile(dir, 'b-ready.json', {
    id: 'adhoc-ready-1',
    title: 'No dependency, ready to go',
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task);
  assert.equal(task.id, 'adhoc-ready-1');
});

test('nextAdhocTask claims a dependent when the dep is on origin/<main> by commit trailer even though mergedAt was never stamped (hand-merge reconcile)', () => {
  const { execFileSync } = require('child_process');
  const dir = makeAdhocFixtureRepo();
  const g = (args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-origin-'));
  execFileSync('git', ['init', '--bare', '-b', 'main', bare], { stdio: 'pipe' });
  g(['init', '-b', 'main']);
  g(['config', 'user.email', 't@t.t']); g(['config', 'user.name', 't']);
  g(['remote', 'add', 'origin', bare]);
  fs.writeFileSync(path.join(dir, 'f.txt'), 'x');
  g(['add', 'f.txt']);
  // The exact trailer apply-task.js writes into every commit.
  g(['commit', '-m', 'prereq change\n\nTask: adhoc-handmerged-prereq (adhoc/manual)']);
  g(['push', 'origin', 'main']);

  // done/ record exists, NO mergedAt -- exactly the hand-merge situation.
  writeDoneFile(dir, 'adhoc-handmerged-prereq', { id: 'adhoc-handmerged-prereq', title: 'prereq', branch: 'agent/adhoc-handmerged-prereq' });
  writeAdhocFile(dir, 'dependent.json', {
    id: 'adhoc-dependent-1',
    title: 'Depends on a hand-merged prereq',
    dependsOn: ['adhoc-handmerged-prereq'],
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task);
  assert.equal(task.id, 'adhoc-dependent-1');

  // and the reconcile stamped the done record so the dashboard / later checks agree
  const rec = JSON.parse(fs.readFileSync(path.join(dir, 'queue', 'done', 'adhoc-handmerged-prereq.json'), 'utf8'));
  assert.ok(rec.mergedAt);
  assert.equal(rec.mergedAtSource, 'reconciled-from-commit-trailer');
});

test('nextAdhocTask still skips a dependent when the dep is done, unmerged, and NOT on origin/<main>', () => {
  const { execFileSync } = require('child_process');
  const dir = makeAdhocFixtureRepo();
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-origin-'));
  execFileSync('git', ['init', '--bare', '-b', 'main', bare], { stdio: 'pipe' });
  const g = (args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  g(['init', '-b', 'main']); g(['config', 'user.email', 't@t.t']); g(['config', 'user.name', 't']);
  g(['remote', 'add', 'origin', bare]);
  fs.writeFileSync(path.join(dir, 'f.txt'), 'x'); g(['add', 'f.txt']);
  g(['commit', '-m', 'unrelated\n\nTask: some-other-task (adhoc/manual)']);
  g(['push', 'origin', 'main']);

  writeDoneFile(dir, 'adhoc-notlanded-prereq', { id: 'adhoc-notlanded-prereq', title: 'prereq' });
  writeAdhocFile(dir, 'dependent.json', { id: 'adhoc-dep-2', title: 'x', dependsOn: ['adhoc-notlanded-prereq'] });

  const { nextAdhocTask } = freshTaskSources(dir);
  assert.equal(nextAdhocTask(), null);
});

test('nextAdhocTask requires EVERY dependency to be merged, not just one of several', () => {
  const dir = makeAdhocFixtureRepo();
  writeDoneFile(dir, 'adhoc-prereq-merged', { id: 'adhoc-prereq-merged', mergedAt: '2026-08-22T00:00:00.000Z' });
  writeDoneFile(dir, 'adhoc-prereq-unmerged', { id: 'adhoc-prereq-unmerged' }); // no mergedAt
  writeAdhocFile(dir, 'blocked.json', {
    id: 'adhoc-blocked-2',
    title: 'One dependency merged, one not',
    dependsOn: ['adhoc-prereq-merged', 'adhoc-prereq-unmerged'],
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  assert.equal(nextAdhocTask(), null);
});

// isDependencySatisfied: no-code-coming terminal dispositions (2026-09-19,
// [[ghost-in-the-machine]] incident -- see the function's own header for the full
// incident: two real tasks sat untouched for 6-9 days because their dependency was
// resolved via a manual "mark done" action that never stamped mergedAt OR a recognized
// terminalDisposition -- the ONLY two signals this check used to look at).
test('nextAdhocTask treats a dependency resolved as "noop" (manually marked done, no code produced) as satisfied', () => {
  const dir = makeAdhocFixtureRepo();
  writeDoneFile(dir, 'adhoc-prereq-1', {
    id: 'adhoc-prereq-1', status: 'done', terminalDisposition: 'noop',
    // The exact shape routes/task.py's fixed /done route now produces -- no mergedAt,
    // because no code was ever produced.
  });
  writeAdhocFile(dir, 'dependent.json', {
    id: 'adhoc-dependent-1',
    title: 'Depends on a manually-resolved, code-free prerequisite',
    dependsOn: ['adhoc-prereq-1'],
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task, 'must not wait forever for a merge that will never happen');
  assert.equal(task.id, 'adhoc-dependent-1');
});

test('nextAdhocTask treats "dismissed"/"filed"/"abandoned"/"superseded" dependencies the same way -- no code is coming from any of them', () => {
  for (const disposition of ['dismissed', 'filed', 'abandoned', 'superseded']) {
    const dir = makeAdhocFixtureRepo();
    writeDoneFile(dir, 'adhoc-prereq-1', { id: 'adhoc-prereq-1', terminalDisposition: disposition });
    writeAdhocFile(dir, 'dependent.json', {
      id: 'adhoc-dependent-1', title: 'x', dependsOn: ['adhoc-prereq-1'],
    });
    const { nextAdhocTask } = freshTaskSources(dir);
    assert.ok(nextAdhocTask(), `terminalDisposition '${disposition}' must satisfy the dependency`);
  }
});

test('nextAdhocTask treats "applied-direct" (committed straight to main) as satisfied even with no mergedAt stamp', () => {
  const dir = makeAdhocFixtureRepo();
  writeDoneFile(dir, 'adhoc-prereq-1', { id: 'adhoc-prereq-1', terminalDisposition: 'applied-direct' });
  writeAdhocFile(dir, 'dependent.json', {
    id: 'adhoc-dependent-1', title: 'x', dependsOn: ['adhoc-prereq-1'],
  });
  const { nextAdhocTask } = freshTaskSources(dir);
  assert.ok(nextAdhocTask(), 'code committed straight to main is on main -- must satisfy the dependency');
});

// S1 of the hub-tasks extraction (2026-09-23): the release predicate is resolved from the
// DEPENDENCY's own registered source's dependencyRelease hook, not called on the inline
// default directly -- proves a registration can actually override what "released" means,
// which is the whole point of putting a hook there.
test('nextAdhocTask honors a dependencyRelease override on the dependency\'s own registered source', () => {
  const dir = makeAdhocFixtureRepo();
  // No mergedAt, no terminalDisposition, no stacked branch -- the default predicate must
  // NOT release this yet.
  writeDoneFile(dir, 'adhoc-prereq-1', { id: 'adhoc-prereq-1', domain: 'adhoc', status: 'done' });
  writeAdhocFile(dir, 'dependent.json', {
    id: 'adhoc-dependent-1', title: 'x', dependsOn: ['adhoc-prereq-1'],
  });

  const { updateTaskSource } = require('./task-source-registry.js');
  const { nextAdhocTask } = freshTaskSources(dir);
  assert.equal(nextAdhocTask(), null, 'sanity: the default predicate must not release this dependency yet');

  updateTaskSource('adhoc', { dependencyRelease: { releaseSignals: () => true } });
  const task = nextAdhocTask();
  assert.ok(task, 'the override must release the dependency even though none of the default signals are present');
  assert.equal(task.id, 'adhoc-dependent-1');
});

test('nextAdhocTask still correctly waits when the dependency is "pending-merge" -- real code exists and genuinely has not landed', () => {
  const dir = makeAdhocFixtureRepo();
  writeDoneFile(dir, 'adhoc-prereq-1', { id: 'adhoc-prereq-1', terminalDisposition: 'pending-merge' });
  writeAdhocFile(dir, 'dependent.json', {
    id: 'adhoc-dependent-1', title: 'x', dependsOn: ['adhoc-prereq-1'],
  });
  const { nextAdhocTask } = freshTaskSources(dir);
  assert.equal(nextAdhocTask(), null, 'pending-merge must still block -- unlike the no-code dispositions, real code is waiting to land');
});

// done-archive pass moves completed records into queue/done/_archived/<YYYY-MM>/<id>.json
// (2026-11-09: 12 adhoc tasks were stuck forever because their dependsOn predecessor had
// been archived and isDependencySatisfied() never looked there). These tests prove the
// dependency gate now sees archived predecessors, and only the named dependency is released.
function writeArchivedDoneFile(dir, yearMonth, id, contents) {
  const archivedDir = path.join(dir, 'queue', 'done', '_archived', yearMonth);
  fs.mkdirSync(archivedDir, { recursive: true });
  fs.writeFileSync(path.join(archivedDir, `${id}.json`), JSON.stringify(contents));
}

test('nextAdhocTask claims a dependent whose dependency was archived into queue/done/_archived/<YYYY-MM>/ with mergedAt', () => {
  const dir = makeAdhocFixtureRepo();
  // Predecessor lives ONLY in the archive -- not in queue/done/ directly.
  writeArchivedDoneFile(dir, '2026-09', 'adhoc-archived-prereq-1', {
    id: 'adhoc-archived-prereq-1', title: 'archived prereq', mergedAt: '2026-09-15T00:00:00.000Z',
  });
  writeAdhocFile(dir, 'dependent.json', {
    id: 'adhoc-archived-dependent-1',
    title: 'Depends on an archived prereq that has mergedAt',
    dependsOn: ['adhoc-archived-prereq-1'],
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task, 'archived predecessor with mergedAt must release the dependent');
  assert.equal(task.id, 'adhoc-archived-dependent-1');
});

test('nextAdhocTask releases only the dependent that names an archived predecessor, not one that names an unrelated id', () => {
  const dir = makeAdhocFixtureRepo();
  writeArchivedDoneFile(dir, '2026-10', 'adhoc-archived-prereq-2', {
    id: 'adhoc-archived-prereq-2', title: 'archived prereq 2', mergedAt: '2026-10-01T00:00:00.000Z',
  });
  // Unrelated record in the same month directory -- proves we look up by id, not just scan the dir.
  writeArchivedDoneFile(dir, '2026-10', 'adhoc-unrelated-record', {
    id: 'adhoc-unrelated-record', title: 'unrelated', terminalDisposition: 'noop',
  });
  // Dependent that names the archived predecessor -- should be released.
  writeAdhocFile(dir, 'named.json', {
    id: 'adhoc-named-dependent',
    title: 'Names the archived prereq',
    dependsOn: ['adhoc-archived-prereq-2'],
  });
  // Dependent that names an id that exists nowhere -- should NOT be released.
  writeAdhocFile(dir, 'unrelated-dep.json', {
    id: 'adhoc-unrelated-dep',
    title: 'Names an unrelated id',
    dependsOn: ['adhoc-nonexistent-id'],
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task, 'at least one candidate must be claimable');
  assert.equal(task.id, 'adhoc-named-dependent', 'only the dependent that names the archived predecessor is released');
});

test('nextAdhocTask still blocks when the dependency is absent everywhere including _archived/', () => {
  const dir = makeAdhocFixtureRepo();
  writeAdhocFile(dir, 'blocked.json', {
    id: 'adhoc-archived-blocked-1',
    title: 'Depends on a missing id',
    dependsOn: ['adhoc-never-existed-xyz'],
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  assert.equal(nextAdhocTask(), null, 'a predecessor that does not exist anywhere must still block');
});

test('nextAdhocTask keeps a dependent blocked when the archived predecessor has no mergedAt and its work is not on main', () => {
  const dir = makeAdhocFixtureRepo();
  // Archived predecessor: status done but no mergedAt, no terminalDisposition, no stacked branch.
  // Without the fail-closed check the dependent would be released -- it must NOT.
  writeArchivedDoneFile(dir, '2026-11', 'adhoc-archived-no-merge', {
    id: 'adhoc-archived-no-merge', title: 'archived prereq, never merged',
  });
  writeAdhocFile(dir, 'dependent.json', {
    id: 'adhoc-archived-blocked-2',
    title: 'Depends on an archived prereq with no merge signal',
    dependsOn: ['adhoc-archived-no-merge'],
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  assert.equal(nextAdhocTask(), null, 'archived predecessor with no mergedAt and no terminalDisposition must keep fail-closed behavior');
});

// Hub-aware draft sequencing (2026-09-18, pipeline hardening -- Grimmethy: "These hub
// tasks are closely linked in reality, they should be closely linked in the code"). See
// hub-priority.js's hubHasUnmergedEarlierSibling for the full incident: a 3-sub-task hub
// where sub-task 2 declared dependsOn ONLY sub-task 0 -- sub-task 1 (equally a real
// prerequisite) was never named, and sub-task 0's own dependency was satisfied via the
// `stacked`-branch exemption without its code actually being visible to sub-task 2's own
// review pass. This is a coarser safety net alongside dependsOn: it uses the hub's own
// subTasks ORDER, so it catches an undeclared or wrongly-satisfied dependency the same
// way, without requiring a human to get every dependsOn edge right by hand.
// Changed contract (HUB0409, e1be5cc53, 2026-11-15): a hub child is held only by the siblings it depends on, no longer by its place in the list.
test('nextAdhocTask skips a hub child while an earlier sibling it depends on is not yet merged, and claims it when it names none', () => {
  const dir = makeAdhocFixtureRepo();
  writeHubFile(dir, {
    id: 'hub-fact-checker',
    title: 'Add an explicit new-identifier allowlist',
    status: 'coordinating',
    createdAt: '2026-09-17T00:00:00Z',
    subTasks: [
      { id: 'adhoc-emit-warning-flag-0', status: 'pending-merge' },
      { id: 'adhoc-guard-review-gate-1', status: 'pending-merge' },
      { id: 'adhoc-update-fact-checker-tests-2', status: 'in-progress' },
    ],
  });
  writeAdhocFile(dir, 'update-tests.json', {
    id: 'adhoc-update-fact-checker-tests-2',
    title: 'Update and add fact-checker tests',
    parentHub: 'hub-fact-checker',
    dependsOn: ['adhoc-guard-review-gate-1'],
  });
  assert.equal(freshTaskSources(dir).nextAdhocTask(), null);

  writeAdhocFile(dir, 'update-tests.json', {
    id: 'adhoc-update-fact-checker-tests-2',
    title: 'Update and add fact-checker tests',
    parentHub: 'hub-fact-checker',
  });
  const task = freshTaskSources(dir).nextAdhocTask();
  assert.equal(task && task.id, 'adhoc-update-fact-checker-tests-2');
});

test('nextAdhocTask claims a hub child once every EARLIER-ordered sibling has actually merged', () => {
  const dir = makeAdhocFixtureRepo();
  writeHubFile(dir, {
    id: 'hub-fact-checker',
    title: 'Add an explicit new-identifier allowlist',
    status: 'coordinating',
    createdAt: '2026-09-17T00:00:00Z',
    subTasks: [
      { id: 'adhoc-emit-warning-flag-0', status: 'merged' },
      { id: 'adhoc-guard-review-gate-1', status: 'merged' },
      { id: 'adhoc-update-fact-checker-tests-2', status: 'in-progress' },
    ],
  });
  writeAdhocFile(dir, 'update-tests.json', {
    id: 'adhoc-update-fact-checker-tests-2',
    title: 'Update and add fact-checker tests',
    parentHub: 'hub-fact-checker',
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task);
  assert.equal(task.id, 'adhoc-update-fact-checker-tests-2');
});

// 2026-12-15 (owner decision): the claim and the dispatch queue use ONE rule for "is the sibling this piece depends on finished" (src/dependency-release.js).
// A hub that still shows the sibling as pending-merge no longer holds a piece whose dependency the rule releases.
test('nextAdhocTask claims a hub piece whose named dependency the dependency rule releases, although the hub still lists that sibling as pending-merge', () => {
  const dir = makeAdhocFixtureRepo();
  writeHubFile(dir, {
    id: 'hub-dep-rule', title: 'x', status: 'coordinating', createdAt: '2026-09-17T00:00:00Z',
    subTasks: [
      { id: 'adhoc-dep-rule-0', status: 'pending-merge' },
      { id: 'adhoc-dep-rule-1', status: 'in-progress' },
    ],
  });
  writeDoneFile(dir, 'adhoc-dep-rule-0', { id: 'adhoc-dep-rule-0', mergedAt: '2026-12-15T00:00:00Z' });
  writeAdhocFile(dir, 'dep-rule-1.json', { id: 'adhoc-dep-rule-1', title: 'Second piece', parentHub: 'hub-dep-rule', dependsOn: ['adhoc-dep-rule-0'] });
  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task, 'the claim agrees with the dependency rule');
  assert.equal(task.id, 'adhoc-dep-rule-1');
});

test('nextAdhocTask still skips a hub piece whose named dependency the dependency rule does not release', () => {
  const dir = makeAdhocFixtureRepo();
  writeHubFile(dir, {
    id: 'hub-dep-rule2', title: 'x', status: 'coordinating', createdAt: '2026-09-17T00:00:00Z',
    subTasks: [
      { id: 'adhoc-dep-rule2-0', status: 'pending-merge' },
      { id: 'adhoc-dep-rule2-1', status: 'in-progress' },
    ],
  });
  writeDoneFile(dir, 'adhoc-dep-rule2-0', { id: 'adhoc-dep-rule2-0' });
  writeAdhocFile(dir, 'dep-rule2-1.json', { id: 'adhoc-dep-rule2-1', title: 'Second piece', parentHub: 'hub-dep-rule2', dependsOn: ['adhoc-dep-rule2-0'] });
  const { nextAdhocTask } = freshTaskSources(dir);
  assert.equal(nextAdhocTask(), null);
});

test('nextAdhocTask claims the FIRST sub-task of a hub even while later siblings do not exist yet -- nothing earlier to wait on', () => {
  const dir = makeAdhocFixtureRepo();
  writeHubFile(dir, {
    id: 'hub-1', title: 'x', status: 'coordinating', createdAt: '2026-09-17T00:00:00Z',
    subTasks: [
      { id: 'adhoc-first-child', status: 'in-progress' },
      { id: 'adhoc-second-child', status: 'in-progress' },
    ],
  });
  writeAdhocFile(dir, 'first.json', { id: 'adhoc-first-child', title: 'first', parentHub: 'hub-1' });

  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task);
  assert.equal(task.id, 'adhoc-first-child');
});

test('nextAdhocTask skips past a hub-sequence-blocked candidate to claim a later, unrelated one instead of stalling the whole lane', () => {
  const dir = makeAdhocFixtureRepo();
  writeHubFile(dir, {
    id: 'hub-1', title: 'x', status: 'coordinating', createdAt: '2026-09-17T00:00:00Z',
    subTasks: [
      { id: 'adhoc-earlier-unmerged', status: 'pending-merge' },
      { id: 'adhoc-sequence-blocked', status: 'in-progress' },
    ],
  });
  // Older mtime -- would be picked first if not for the sequencing hold.
  writeAdhocFile(dir, 'a-blocked.json', { id: 'adhoc-sequence-blocked', title: 'blocked by an earlier sibling', parentHub: 'hub-1', dependsOn: ['adhoc-earlier-unmerged'] });
  writeAdhocFile(dir, 'b-ready.json', { id: 'adhoc-unrelated-ready', title: 'no hub link, ready to go' });

  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task);
  assert.equal(task.id, 'adhoc-unrelated-ready');
});

// softDependsOn (2026-09-12, screaminggoatclubmt: a real stuck hub -- subtask 1
// dependsOn subtask 0, subtask 0's branch was deliberately left unmerged pending the
// hub's own readiness, but the hub couldn't become ready until subtask 1 ran; nothing
// could move without a human manually merging first, and premiumPriority did not help
// since the dependency gate runs before priority is ever consulted). Satisfied once the
// dependency reaches queue/done/ -- no merge required -- for a purely sequencing
// relationship where the dependent task doesn't actually need the dependency's diff
// present in its own worktree.

test('nextAdhocTask skips a candidate whose soft dependency has not reached done/ at all', () => {
  const dir = makeAdhocFixtureRepo();
  writeAdhocFile(dir, 'blocked.json', {
    id: 'adhoc-soft-blocked-1',
    title: 'Soft-depends on a task that has not finished',
    softDependsOn: ['adhoc-soft-prereq-1'],
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  assert.equal(nextAdhocTask(), null);
});

test('nextAdhocTask claims a candidate once its soft dependency reaches done/, even completely UNMERGED', () => {
  const dir = makeAdhocFixtureRepo();
  // No mergedAt, no branch, no stacked field -- reaching done/ at all is the whole signal.
  writeDoneFile(dir, 'adhoc-soft-prereq-1', { id: 'adhoc-soft-prereq-1', title: 'prereq' });
  writeAdhocFile(dir, 'unblocked.json', {
    id: 'adhoc-soft-unblocked-1',
    title: 'Soft-depends on a task that is done but not merged',
    softDependsOn: ['adhoc-soft-prereq-1'],
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task, 'a soft dependency must not require a merge the way dependsOn does');
  assert.equal(task.id, 'adhoc-soft-unblocked-1');
});

test('nextAdhocTask requires EVERY soft dependency to be done, not just one of several', () => {
  const dir = makeAdhocFixtureRepo();
  writeDoneFile(dir, 'adhoc-soft-done-1', { id: 'adhoc-soft-done-1' });
  writeAdhocFile(dir, 'blocked.json', {
    id: 'adhoc-soft-blocked-2',
    title: 'One soft dependency done, one not',
    softDependsOn: ['adhoc-soft-done-1', 'adhoc-soft-notdone-1'],
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  assert.equal(nextAdhocTask(), null);
});

test('nextAdhocTask enforces BOTH dependsOn (hard, must be merged) and softDependsOn (soft, must be done) when a task declares both', () => {
  const dir = makeAdhocFixtureRepo();
  writeDoneFile(dir, 'adhoc-hard-prereq', { id: 'adhoc-hard-prereq' }); // done, NOT merged -- fails the hard check
  writeDoneFile(dir, 'adhoc-soft-prereq', { id: 'adhoc-soft-prereq' }); // done -- satisfies the soft check
  writeAdhocFile(dir, 'mixed.json', {
    id: 'adhoc-mixed-1',
    title: 'One hard (unmerged) dependency, one soft (done) dependency',
    dependsOn: ['adhoc-hard-prereq'],
    softDependsOn: ['adhoc-soft-prereq'],
  });

  const { nextAdhocTask } = freshTaskSources(dir);
  assert.equal(nextAdhocTask(), null, 'the unmet HARD dependency must still block the task even though the soft one is satisfied');
});

// pipeline_self_audit coverage-timing regression (2026-08-20, Grimmethy: "Last hours
// report shows 0 tasks done... Has the self audit task been working?"): nextPipelineSelf
// AuditTask() used to write self-audit-coverage.json unconditionally before returning,
// but getNextTask()'s tier filter can silently discard a mismatched-tier task without
// ever calling writeTask() -- domain:'adhoc' always resolves to 'high' tier, so a
// --tier=low caller reaching this source would generate a real cluster, mark it
// "reported" forever, and then have the task thrown away, never persisted anywhere.
// Confirmed live: all 6 real clusters found 2026-08-20 had a coverage entry but no task
// file anywhere in the queue. Fixed by moving the coverage write out of the generator
// (now a pure read again, like every other next*Task()) into markPipelineSelfAuditReported(),
// called by the CLI only after writeTask() actually persists the task.

// product_spec (2026-08-20, see task-sources.js's nextProductSpecTask header): the first
// task source that originates and maintains a living spec doc rather than reacting to a
// problem already visible in existing code.
function writeProductSpecRequest(dir, filename, contents) {
  const requestsDir = path.join(dir, 'queue', 'product-spec-requests');
  fs.mkdirSync(requestsDir, { recursive: true });
  fs.writeFileSync(path.join(requestsDir, filename), JSON.stringify(contents));
}

test('nextProductSpecTask on the very first request (no spec doc yet) returns specExists:false and empty currentSpec, not an error', () => {
  const dir = makeAdhocFixtureRepo();
  writeProductSpecRequest(dir, 'req-1.json', { id: 'bootstrap-1', requestText: 'A CRM needs Contacts and Companies as top-level entities.' });

  const { nextProductSpecTask } = freshTaskSources(dir);
  const task = nextProductSpecTask();
  assert.ok(task);
  assert.equal(task.id, 'product-spec-bootstrap-1');
  assert.equal(task.source, 'product_spec');
  assert.equal(task.promptContext.specExists, false);
  assert.equal(task.promptContext.currentSpec, '');
  assert.equal(task.promptContext.requestText, 'A CRM needs Contacts and Companies as top-level entities.');
});

test('nextProductSpecTask on a later request reads the real current spec doc content as grounding', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'Docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Docs', 'PRODUCT_SPEC.md'), '## Entities\n\n- Contact\n- Company\n');
  writeProductSpecRequest(dir, 'req-2.json', { id: 'add-deals', requestText: 'Add a Deal entity linked to a Contact and a Company.' });

  const { nextProductSpecTask } = freshTaskSources(dir);
  const task = nextProductSpecTask();
  assert.ok(task);
  assert.equal(task.promptContext.specExists, true);
  assert.match(task.promptContext.currentSpec, /- Contact/);
  assert.equal(task.promptContext.specRelPath, path.join('Docs', 'PRODUCT_SPEC.md'));
});

test('nextProductSpecTask skips a request whose id already exists somewhere in the queue', () => {
  const dir = makeAdhocFixtureRepo();
  writeProductSpecRequest(dir, 'req-1.json', { id: 'already-done', requestText: 'Add Deals.' });
  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, 'product-spec-already-done.json'), JSON.stringify({ id: 'product-spec-already-done' }));

  const { nextProductSpecTask } = freshTaskSources(dir);
  assert.equal(nextProductSpecTask(), null);
});

test('nextProductSpecTask processes requests oldest-first and skips a malformed one', () => {
  const dir = makeAdhocFixtureRepo();
  writeProductSpecRequest(dir, 'a-malformed.json', { id: 'bad' }); // missing requestText -- must be skipped, not crash
  writeProductSpecRequest(dir, 'b-real.json', { id: 'real-one', requestText: 'Add a Pipeline Stages board.' });

  const { nextProductSpecTask } = freshTaskSources(dir);
  const task = nextProductSpecTask();
  assert.ok(task);
  assert.equal(task.id, 'product-spec-real-one');
});

test('nextProductSpecTask on an empty/missing requests dir returns null, not a throw', () => {
  const dir = makeAdhocFixtureRepo();
  const { nextProductSpecTask } = freshTaskSources(dir);
  assert.doesNotThrow(() => assert.equal(nextProductSpecTask(), null));
});

function makeBlockedFixtureRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-selfaudit-test-'));
}

function writeBlockedTask(dir, id, source, blockedReason) {
  const blockedDir = path.join(dir, 'queue', 'blocked');
  fs.mkdirSync(blockedDir, { recursive: true });
  fs.writeFileSync(path.join(blockedDir, `${id}.json`), JSON.stringify({ id, source, blockedReason }));
}

test('nextPipelineSelfAuditTask no longer writes coverage as a side effect -- calling it twice with nothing marking coverage returns the SAME task both times', () => {
  const dir = makeBlockedFixtureRepo();
  for (let i = 0; i < 5; i++) {
    writeBlockedTask(dir, `arch-import-x-${i}`, 'arch_import', 'The draft refuses to implement, no code provided.');
  }

  const { nextPipelineSelfAuditTask } = freshTaskSources(dir);
  const first = nextPipelineSelfAuditTask();
  assert.ok(first);
  assert.equal(fs.existsSync(path.join(dir, 'self-audit-coverage.json')), false);

  const second = nextPipelineSelfAuditTask();
  assert.ok(second);
  // Same cluster proposed again (ids differ -- each call mints a fresh Date.now()
  // suffix -- but the signature, the real identity coverage keys on, matches).
  assert.equal(second.promptContext.signature, first.promptContext.signature);
});

test('markPipelineSelfAuditReported writes coverage only when explicitly called, keyed by the task\'s signature', () => {
  const dir = makeBlockedFixtureRepo();
  for (let i = 0; i < 5; i++) {
    writeBlockedTask(dir, `arch-import-y-${i}`, 'arch_import', 'The draft refuses to implement, no code provided.');
  }

  const { nextPipelineSelfAuditTask, markPipelineSelfAuditReported } = freshTaskSources(dir);
  const task = nextPipelineSelfAuditTask();
  assert.ok(task);

  markPipelineSelfAuditReported(task);
  const coveragePath = path.join(dir, 'self-audit-coverage.json');
  assert.ok(fs.existsSync(coveragePath));
  const coverage = JSON.parse(fs.readFileSync(coveragePath, 'utf8'));
  assert.equal(coverage[task.promptContext.signature].taskId, task.id);

  // Now that it's genuinely covered, the same cluster is not proposed again.
  const next = nextPipelineSelfAuditTask();
  assert.equal(next, null);
});

// pipeline_debrief (2026-09-06, "The Debrief" concept) ---------------------------------

function writeDoneTaskForDebrief(dir, id, atIso, source = 'adhoc') {
  fs.mkdirSync(path.join(dir, 'queue', 'done'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'done', `${id}.json`), JSON.stringify({
    id, source, domain: 'adhoc',
    promptContext: { rawText: 'do a thing' },
    mergedAt: atIso,
    history: [{ stage: 'created', at: atIso }, { stage: 'applied', at: atIso }],
  }));
}

function freshTaskSourcesForDebrief(repoRoot) {
  delete require.cache[require.resolve('./debrief-bundle.js')];
  return freshTaskSources(repoRoot);
}

test('nextPipelineDebriefTask returns null below MIN_WINDOW_TASKS and a real task once the window fills', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-debrief-test-'));
  const { MIN_WINDOW_TASKS } = require('./debrief-bundle.js');
  for (let i = 0; i < MIN_WINDOW_TASKS - 1; i++) {
    writeDoneTaskForDebrief(dir, `done-${i}`, `2026-09-0${1 + (i % 8)}T0${i % 8}:00:00Z`);
  }
  const { nextPipelineDebriefTask } = freshTaskSourcesForDebrief(dir);
  assert.equal(nextPipelineDebriefTask(), null);

  writeDoneTaskForDebrief(dir, 'done-extra', '2026-09-08T09:00:00Z');
  const task = nextPipelineDebriefTask();
  assert.ok(task);
  assert.equal(task.source, 'pipeline_debrief');
  assert.equal(task.promptContext.taskIds.length, MIN_WINDOW_TASKS);
  assert.ok(task.promptContext.evidenceText.includes('PIPELINE DETERMINISM AUDIT'));
});

test('markPipelineDebriefReported advances the cursor so the next call never re-selects this window\'s tasks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-debrief-test-'));
  const { MIN_WINDOW_TASKS } = require('./debrief-bundle.js');
  for (let i = 0; i < MIN_WINDOW_TASKS; i++) {
    writeDoneTaskForDebrief(dir, `first-${i}`, `2026-09-0${1 + (i % 8)}T0${i % 8}:00:00Z`);
  }
  const { nextPipelineDebriefTask, markPipelineDebriefReported } = freshTaskSourcesForDebrief(dir);
  const first = nextPipelineDebriefTask();
  assert.ok(first);
  markPipelineDebriefReported(first);

  const coveragePath = path.join(dir, 'debrief-coverage.json');
  assert.ok(fs.existsSync(coveragePath));
  const coverage = JSON.parse(fs.readFileSync(coveragePath, 'utf8'));
  assert.equal(coverage.lastDebriefedAt, first.promptContext.windowEnd);

  // Same window, nothing new past the cursor -- not due again.
  assert.equal(nextPipelineDebriefTask(), null);

  // A fresh batch past the cursor is a genuinely new window.
  for (let i = 0; i < MIN_WINDOW_TASKS; i++) {
    writeDoneTaskForDebrief(dir, `second-${i}`, `2026-09-2${i % 8}T0${i % 8}:00:00Z`);
  }
  const second = nextPipelineDebriefTask();
  assert.ok(second);
  assert.ok(second.promptContext.taskIds.every((id) => id.startsWith('second-')), 'must not re-include the already-covered first window');
});

test('nextPipelineDebriefTask: two concurrent workers racing before markPipelineDebriefReported() persists do NOT mint two tasks for the same window (regression, 2026-09-06)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-debrief-test-'));
  const { MIN_WINDOW_TASKS } = require('./debrief-bundle.js');
  for (let i = 0; i < MIN_WINDOW_TASKS; i++) {
    writeDoneTaskForDebrief(dir, `race-${i}`, `2026-09-0${1 + (i % 8)}T0${i % 8}:00:00Z`);
  }
  const { nextPipelineDebriefTask } = freshTaskSourcesForDebrief(dir);

  // Worker A's tick: computes the window, mints a task, "claims" it by writing the file
  // into its own drafting/ subfolder -- exactly what local-worker.sh does after a
  // generator call returns, and BEFORE this same CLI invocation ever reaches
  // markPipelineDebriefReported() (debrief-coverage.json is deliberately left untouched
  // here, simulating the real race window).
  const workerA = nextPipelineDebriefTask();
  assert.ok(workerA);
  const draftingDir = path.join(dir, 'queue', 'drafting', 'worker-a');
  fs.mkdirSync(draftingDir, { recursive: true });
  fs.writeFileSync(path.join(draftingDir, `${workerA.id}.json`), JSON.stringify(workerA, null, 2));

  // Worker B's tick, moments later, same unchanged coverage cursor -- must see worker A's
  // already-claimed id (now deterministic) via taskIdExistsInQueue and back off instead of
  // minting a second task for the identical 12-task window.
  const workerB = nextPipelineDebriefTask();
  assert.equal(workerB, null, 'a second concurrent tick must not duplicate an already-claimed window');
});

// doc_drift_fix (2026-09-06, "Project Documentation" concept) ------------------------

function writeDriftFlags(dir, flags) {
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'drift-flags.json'), JSON.stringify(flags));
}

function writeFakeReadme(dir, extraRows = []) {
  fs.writeFileSync(path.join(dir, 'README.md'), [
    '# agent-manager',
    '',
    '| Source | Priority | Reads |',
    '|---|---|---|',
    '| `adhoc` | 10 | `queue/adhoc/*.json` |',
    ...extraRows,
    '',
    '## Building the codebase graph',
    'unrelated section',
  ].join('\n'));
}

test('nextDriftFixTask returns null when drift-flags.json has nothing fixable', () => {
  const dir = makeAdhocFixtureRepo();
  writeFakeReadme(dir);
  writeDriftFlags(dir, [{ label: 'x', missingFromStatic: [], staleInStatic: [] }]);
  const { nextDriftFixTask } = freshTaskSources(dir);
  assert.equal(nextDriftFixTask(), null);
});

test('nextDriftFixTask mints a real task with the real registry priority and a deterministic insertion anchor', () => {
  const dir = makeAdhocFixtureRepo();
  writeFakeReadme(dir);
  writeDriftFlags(dir, [{
    label: 'README.md Built-in task sources table vs the live registry',
    staticFile: 'README.md',
    missingFromStatic: ['brain_dump_sort'],
    staleInStatic: [],
  }]);
  const { nextDriftFixTask } = freshTaskSources(dir);
  const task = nextDriftFixTask();
  assert.ok(task);
  assert.equal(task.source, 'doc_drift_fix');
  assert.deepEqual(task.promptContext.missingFromStatic, ['brain_dump_sort']);
  // Real priority from the live registry (42), not something the caller has to supply.
  assert.equal(task.promptContext.priorities.brain_dump_sort, 42);
  assert.match(task.promptContext.insertAfter, /`adhoc`/);
});

test('markDriftFixReported covers the exact gap-state so the same signature is never re-filed, but a NEW gap still is', () => {
  const dir = makeAdhocFixtureRepo();
  writeFakeReadme(dir);
  writeDriftFlags(dir, [{
    label: 'README.md Built-in task sources table vs the live registry',
    staticFile: 'README.md',
    missingFromStatic: ['brain_dump_sort'],
    staleInStatic: [],
  }]);
  const { nextDriftFixTask, markDriftFixReported } = freshTaskSources(dir);
  const first = nextDriftFixTask();
  assert.ok(first);
  markDriftFixReported(first);

  const coveragePath = path.join(dir, 'drift-fix-coverage.json');
  assert.ok(fs.existsSync(coveragePath));

  // Same exact gap-state -- covered, must not re-file.
  assert.equal(nextDriftFixTask(), null);

  // A genuinely different gap-state (a second name now also missing) is a new signature.
  writeDriftFlags(dir, [{
    label: 'README.md Built-in task sources table vs the live registry',
    staticFile: 'README.md',
    missingFromStatic: ['brain_dump_sort', 'path_prefetch_resolve'],
    staleInStatic: [],
  }]);
  const second = nextDriftFixTask();
  assert.ok(second, 'a genuinely new gap-state must still be offered');
  assert.deepEqual(second.promptContext.missingFromStatic.sort(), ['brain_dump_sort', 'path_prefetch_resolve']);
});

test('nextDriftFixTask skips a flag whose label no longer matches any real drift-scan.js PAIRS entry', () => {
  const dir = makeAdhocFixtureRepo();
  writeFakeReadme(dir);
  writeDriftFlags(dir, [{ label: 'a label nothing defines anymore', missingFromStatic: ['x'], staleInStatic: [] }]);
  const { nextDriftFixTask } = freshTaskSources(dir);
  assert.equal(nextDriftFixTask(), null);
});

// staleness_audit (2026-08-22, see staleness-audit.js's own header): per-task counterpart
// to pipeline_self_audit right above -- same coverage-timing discipline (a pure read,
// coverage written only by markStalenessAuditReported() after writeTask() persists it).
function writeStaleBlockedTask(dir, id, extra = {}) {
  const blockedDir = path.join(dir, 'queue', 'blocked');
  fs.mkdirSync(blockedDir, { recursive: true });
  fs.writeFileSync(path.join(blockedDir, `${id}.json`), JSON.stringify({
    id,
    // Title must name a concrete file:line -- staleness-audit.js's titleHasFileLineRef
    // gate makes buildStalenessAuditTask() return null (and nextStalenessAuditTask()
    // mark the candidate skipped) for titles without one, so a gate-less title like the
    // old "stale task <id>" could never produce the audit task these tests assert on.
    title: `stale task ${id} (src/example.js:42)`,
    source: 'manual',
    history: [{ stage: 'blocked', at: '2020-01-01T00:00:00.000Z' }], // far enough in the past to always be stale
    ...extra,
  }));
}

test('nextStalenessAuditTask no longer writes coverage as a side effect -- calling it twice with nothing marking coverage returns the SAME original task both times', () => {
  const dir = makeBlockedFixtureRepo();
  writeStaleBlockedTask(dir, 'stale-target-1');

  const { nextStalenessAuditTask } = freshTaskSources(dir);
  const first = nextStalenessAuditTask();
  assert.ok(first);
  assert.equal(first.source, 'staleness_audit');
  assert.equal(fs.existsSync(path.join(dir, 'staleness-audit-coverage.json')), false);

  const second = nextStalenessAuditTask();
  assert.ok(second);
  assert.equal(second.promptContext.originalTaskId, first.promptContext.originalTaskId);
});

test('markStalenessAuditReported writes coverage keyed by the ORIGINAL task id, so it is not proposed again within the cooldown window', () => {
  const dir = makeBlockedFixtureRepo();
  writeStaleBlockedTask(dir, 'stale-target-2');

  const { nextStalenessAuditTask, markStalenessAuditReported } = freshTaskSources(dir);
  const task = nextStalenessAuditTask();
  assert.ok(task);

  markStalenessAuditReported(task);
  const coveragePath = path.join(dir, 'staleness-audit-coverage.json');
  assert.ok(fs.existsSync(coveragePath));
  const coverage = JSON.parse(fs.readFileSync(coveragePath, 'utf8'));
  assert.equal(coverage['stale-target-2'].taskId, task.id);

  assert.equal(nextStalenessAuditTask(), null);
});

test('nextStalenessAuditTask returns null when nothing in queue/blocked or queue/needs-clarification is actually stale', () => {
  const dir = makeBlockedFixtureRepo();
  const blockedDir = path.join(dir, 'queue', 'blocked');
  fs.mkdirSync(blockedDir, { recursive: true });
  fs.writeFileSync(path.join(blockedDir, 'fresh.json'), JSON.stringify({
    id: 'fresh',
    source: 'manual',
    history: [{ stage: 'blocked', at: new Date().toISOString() }],
  }));

  const { nextStalenessAuditTask } = freshTaskSources(dir);
  assert.equal(nextStalenessAuditTask(), null);
});

// Acceptance, 2026-09-09 (HUB0158 4/4): the live bug this closes -- a stale/likely-fabricated
// task whose TITLE has no file:line ref (this one: 60 days blocked, "AC-34 - Add a metrics
// counter") made buildStalenessAuditTask() return null, and that null used to flow straight
// into taskIdExistsInQueue(task.id) below it, throwing a TypeError on EVERY staleness_audit
// tick while the same candidate got re-picked forever. The guard in nextStalenessAuditTask()
// (HUB0158 3/4) marks such a candidate skipped in the same coverage file a real report uses
// (markStalenessAuditReported()'s own comment names this exact path) and moves on -- so for a
// gate-less title the ONLY observable outcome is that coverage stamp plus a null return, and
// this test asserts both. Remove the `if (task === null)` branch in task-sources.js and this
// test dies with a TypeError on the call itself.
test('nextStalenessAuditTask handles a 60-day-old blocked task whose title has no file:line ref without throwing, marking it skipped/reported', () => {
  const dir = makeBlockedFixtureRepo();
  const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
  const blockedDir = path.join(dir, 'queue', 'blocked');
  fs.mkdirSync(blockedDir, { recursive: true });
  fs.writeFileSync(path.join(blockedDir, 'ac-34.json'), JSON.stringify({
    id: 'ac-34',
    title: 'AC-34 - Add a metrics counter', // no "word:digits" ref -- titleHasFileLineRef()'s gate declines this candidate
    source: 'manual',
    createdAt: sixtyDaysAgo,
    history: [{ stage: 'blocked', at: sixtyDaysAgo }], // 60 days of no forward progress -- comfortably past the staleness threshold
  }));

  const { nextStalenessAuditTask } = freshTaskSources(dir);

  // Must not throw: without the null-guard in task-sources.js this call is a TypeError
  // (buildStalenessAuditTask() declined, so task.id was read on null).
  assert.doesNotThrow(() => nextStalenessAuditTask());

  // Candidate marked skipped in the same coverage file a real report uses -- this is the
  // ONLY record of the decision, since no real staleness_audit task was ever filed.
  const coveragePath = path.join(dir, 'staleness-audit-coverage.json');
  assert.ok(fs.existsSync(coveragePath), 'the skipped candidate must be stamped into the staleness coverage file');
  const coverage = JSON.parse(fs.readFileSync(coveragePath, 'utf8'));
  assert.ok(coverage['ac-34'], 'coverage is keyed by the ORIGINAL task id, as markStalenessAuditReported() does');
  assert.ok(coverage['ac-34'].reason, 'the coverage entry records WHY the candidate was skipped');
  assert.equal(coverage['ac-34'].taskId, null, 'no real task was filed for a skipped candidate');

  // Skipped candidates are suppressed by the same coverage key a normal report uses, so the
  // next tick does not re-offer them (and does not loop on the same null again) until the
  // cooldown window passes.
  assert.equal(nextStalenessAuditTask(), null);
});

// --- nextSecondBrainOpportunitiesTask ----------------------------------------------------

function makeSecondBrainOpportunitiesFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-sbo-test-'));
  process.env.SECOND_BRAIN_DIR = path.join(dir, 'secondbrain');
  return dir;
}

test('nextSecondBrainOpportunitiesTask returns null when SECOND_BRAIN_DIR is unset', () => {
  const dir = makeSecondBrainOpportunitiesFixtureRepo();
  delete process.env.SECOND_BRAIN_DIR;
  const { nextSecondBrainOpportunitiesTask } = freshTaskSources(dir);
  assert.equal(nextSecondBrainOpportunitiesTask(), null);
});

test('nextSecondBrainOpportunitiesTask returns null when Research/ and Ideas/ are both empty/absent', () => {
  const dir = makeSecondBrainOpportunitiesFixtureRepo();
  fs.mkdirSync(path.join(dir, 'secondbrain'), { recursive: true });
  const { nextSecondBrainOpportunitiesTask } = freshTaskSources(dir);
  assert.equal(nextSecondBrainOpportunitiesTask(), null);
});

test('nextSecondBrainOpportunitiesTask returns a task with a non-empty candidates batch for an un-promoted note', () => {
  const dir = makeSecondBrainOpportunitiesFixtureRepo();
  const researchDir = path.join(dir, 'secondbrain', 'Research');
  fs.mkdirSync(researchDir, { recursive: true });
  fs.writeFileSync(path.join(researchDir, 'my-idea.md'), '# My Idea\n\nSome content.');

  const { nextSecondBrainOpportunitiesTask } = freshTaskSources(dir);
  const task = nextSecondBrainOpportunitiesTask();
  assert.ok(task);
  assert.equal(task.source, 'second_brain_opportunities');
  assert.equal(task.promptContext.candidates.length, 1);
  assert.equal(task.promptContext.candidates[0].relPath, path.join('Research', 'my-idea.md'));
  assert.match(task.promptContext.candidates[0].content, /My Idea/);
});

test('nextSecondBrainOpportunitiesTask skips a note already promoted via a matching Projects/<basename>.md', () => {
  const dir = makeSecondBrainOpportunitiesFixtureRepo();
  const ideasDir = path.join(dir, 'secondbrain', 'Ideas');
  fs.mkdirSync(ideasDir, { recursive: true });
  fs.writeFileSync(path.join(ideasDir, 'promoted-idea.md'), '# Promoted');
  fs.mkdirSync(path.join(dir, 'secondbrain', 'Projects'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'secondbrain', 'Projects', 'promoted-idea.md'), '# Project');

  const { nextSecondBrainOpportunitiesTask } = freshTaskSources(dir);
  assert.equal(nextSecondBrainOpportunitiesTask(), null);
});

test('nextSecondBrainOpportunitiesTask skips a note already promoted via a [[wikilink]] from a Projects/ note', () => {
  const dir = makeSecondBrainOpportunitiesFixtureRepo();
  const ideasDir = path.join(dir, 'secondbrain', 'Ideas');
  fs.mkdirSync(ideasDir, { recursive: true });
  fs.writeFileSync(path.join(ideasDir, 'linked-idea.md'), '# Linked');
  fs.mkdirSync(path.join(dir, 'secondbrain', 'Projects'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'secondbrain', 'Projects', 'real-project.md'), 'See [[linked-idea]] for background.');

  const { nextSecondBrainOpportunitiesTask } = freshTaskSources(dir);
  assert.equal(nextSecondBrainOpportunitiesTask(), null);
});

test('nextSecondBrainOpportunitiesTask skips a note marked dismissed in the coverage cursor', () => {
  const dir = makeSecondBrainOpportunitiesFixtureRepo();
  const ideasDir = path.join(dir, 'secondbrain', 'Ideas');
  fs.mkdirSync(ideasDir, { recursive: true });
  fs.writeFileSync(path.join(ideasDir, 'dismissed-idea.md'), '# Dismissed');
  fs.writeFileSync(path.join(dir, 'second-brain-opportunities-coverage.json'), JSON.stringify({
    [path.join('Ideas', 'dismissed-idea.md')]: { dismissed: true },
  }));

  const { nextSecondBrainOpportunitiesTask } = freshTaskSources(dir);
  assert.equal(nextSecondBrainOpportunitiesTask(), null);
});

test('nextSecondBrainOpportunitiesTask skips a note swept within the cooldown window', () => {
  const dir = makeSecondBrainOpportunitiesFixtureRepo();
  const ideasDir = path.join(dir, 'secondbrain', 'Ideas');
  fs.mkdirSync(ideasDir, { recursive: true });
  fs.writeFileSync(path.join(ideasDir, 'recent-idea.md'), '# Recent');
  fs.writeFileSync(path.join(dir, 'second-brain-opportunities-coverage.json'), JSON.stringify({
    [path.join('Ideas', 'recent-idea.md')]: { lastSweptAt: new Date().toISOString() },
  }));

  const { nextSecondBrainOpportunitiesTask } = freshTaskSources(dir);
  assert.equal(nextSecondBrainOpportunitiesTask(), null);
});

test('nextSecondBrainOpportunitiesTask re-offers a note once its cooldown has expired', () => {
  const dir = makeSecondBrainOpportunitiesFixtureRepo();
  const ideasDir = path.join(dir, 'secondbrain', 'Ideas');
  fs.mkdirSync(ideasDir, { recursive: true });
  fs.writeFileSync(path.join(ideasDir, 'old-sweep-idea.md'), '# Old sweep');
  const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(path.join(dir, 'second-brain-opportunities-coverage.json'), JSON.stringify({
    [path.join('Ideas', 'old-sweep-idea.md')]: { lastSweptAt: longAgo },
  }));

  const { nextSecondBrainOpportunitiesTask } = freshTaskSources(dir);
  const task = nextSecondBrainOpportunitiesTask();
  assert.ok(task);
  assert.equal(task.promptContext.candidates.length, 1);
});

test('nextSecondBrainOpportunitiesTask caps the batch at AGENT_MANAGER_SECOND_BRAIN_OPPORTUNITIES_BATCH', () => {
  const dir = makeSecondBrainOpportunitiesFixtureRepo();
  const ideasDir = path.join(dir, 'secondbrain', 'Ideas');
  fs.mkdirSync(ideasDir, { recursive: true });
  for (let i = 0; i < 6; i += 1) {
    fs.writeFileSync(path.join(ideasDir, `idea-${i}.md`), `# Idea ${i}`);
  }
  process.env.AGENT_MANAGER_SECOND_BRAIN_OPPORTUNITIES_BATCH = '2';
  try {
    const { nextSecondBrainOpportunitiesTask } = freshTaskSources(dir);
    const task = nextSecondBrainOpportunitiesTask();
    assert.equal(task.promptContext.candidates.length, 2);
  } finally {
    delete process.env.AGENT_MANAGER_SECOND_BRAIN_OPPORTUNITIES_BATCH;
  }
});

// backlog_decomposition (2026-08-20, see task-sources.js's nextBacklogDecompositionTask
// header): turns a confirmed product spec into an ordered backlog. Idempotency is via a
// spec-content hash baked into the task id (not a separate coverage file), checked
// against taskIdExistsInQueue like every other source here.
function writeProductSpecDoc(dir, content) {
  fs.mkdirSync(path.join(dir, 'Docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Docs', 'PRODUCT_SPEC.md'), content);
}

test('nextBacklogDecompositionTask returns null when no product spec exists yet', () => {
  const dir = makeAdhocFixtureRepo();
  const { nextBacklogDecompositionTask } = freshTaskSources(dir);
  assert.equal(nextBacklogDecompositionTask(), null);
});

test('nextBacklogDecompositionTask returns a task carrying the full spec text once a spec exists', () => {
  const dir = makeAdhocFixtureRepo();
  writeProductSpecDoc(dir, '## Entities\n\n- Contact\n- Company\n');

  const { nextBacklogDecompositionTask } = freshTaskSources(dir);
  const task = nextBacklogDecompositionTask();
  assert.ok(task);
  assert.equal(task.source, 'backlog_decomposition');
  assert.match(task.promptContext.specText, /- Contact/);
  assert.match(task.id, /^backlog-decomposition-[0-9a-f]{12}$/);
});

test('nextBacklogDecompositionTask does not re-propose the same spec version once its task already exists in the queue', () => {
  const dir = makeAdhocFixtureRepo();
  writeProductSpecDoc(dir, '## Entities\n\n- Contact\n');

  const { nextBacklogDecompositionTask } = freshTaskSources(dir);
  const first = nextBacklogDecompositionTask();
  assert.ok(first);

  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, `${first.id}.json`), JSON.stringify({ id: first.id }));

  assert.equal(nextBacklogDecompositionTask(), null);
});

test('nextBacklogDecompositionTask proposes a fresh task once the spec content actually changes', () => {
  const dir = makeAdhocFixtureRepo();
  writeProductSpecDoc(dir, '## Entities\n\n- Contact\n');
  const { nextBacklogDecompositionTask } = freshTaskSources(dir);
  const first = nextBacklogDecompositionTask();

  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, `${first.id}.json`), JSON.stringify({ id: first.id }));

  // A genuine spec edit (e.g. a later product_spec task landing) changes the hash, so a
  // NEW decomposition task is eligible even though the old spec version's is done.
  writeProductSpecDoc(dir, '## Entities\n\n- Contact\n- Company\n- Deal\n');
  const second = nextBacklogDecompositionTask();
  assert.ok(second);
  assert.notEqual(second.id, first.id);
});

// nextCandidateFulfillmentTask's grounding fix (2026-08-21): confirmed live,
// observability-fix-ac-5 fabricated a `find` string matching nothing in the real file,
// because this shared consumer (arch_review/arch_import_review/observability_fix/
// performance_fix/backlog_fulfillment) never read real file content -- only the
// candidate's own prose write-up. See this function's own header comment for the full
// incident.
function writeCandidatesDocWithFiles(dir, candidatesRelPath, filesLine) {
  const candidatesPath = path.join(dir, candidatesRelPath);
  fs.mkdirSync(path.dirname(candidatesPath), { recursive: true });
  fs.writeFileSync(candidatesPath, [
    '### AC-1 · A real finding',
    'Strength: Strong',
    `Files: ${filesLine}`,
    '',
    'Problem:\nSomething.\n\nSolution:\nFix it.\n\nBenefits:\nBetter.',
  ].join('\n'));
  return candidatesPath;
}

// Deterministic one-level pre-split (2026-09-02) --------------------------------------
test('nextCandidateFulfillmentTask marks a >=2-file candidate mustPreSplit, a 1-file one not, and never a Split-Depth:1 one', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/a.js'), 'const a = 1;\n');
  fs.writeFileSync(path.join(dir, 'src/b.js'), 'const b = 2;\n');
  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);

  const twoFile = path.join(dir, 'TWO.md');
  fs.writeFileSync(twoFile, '### AC-1 · Two files\nStrength: Strong\nFiles: src/a.js, src/b.js\n\nProblem:\nx.\n\nSolution:\nchange both.\n\nBenefits:\ny.');
  assert.equal(nextCandidateFulfillmentTask(twoFile, 'pipeline_forensics_fix').promptContext.mustPreSplit, true);

  const oneFile = path.join(dir, 'ONE.md');
  fs.writeFileSync(oneFile, '### AC-2 · One file\nStrength: Strong\nFiles: src/a.js\n\nProblem:\nx.\n\nSolution:\nchange it.\n\nBenefits:\ny.');
  assert.equal(nextCandidateFulfillmentTask(oneFile, 'pipeline_forensics_fix').promptContext.mustPreSplit, false);

  const alreadySplit = path.join(dir, 'SPLIT.md');
  fs.writeFileSync(alreadySplit, '### AC-3 · A sub-candidate\nStrength: Strong\nSplit-Depth: 1\nFiles: src/a.js, src/b.js\n\nProblem:\nx.\n\nSolution:\nstill two files.\n\nBenefits:\ny.');
  const t = nextCandidateFulfillmentTask(alreadySplit, 'pipeline_forensics_fix').promptContext;
  assert.equal(t.splitDepth, 1);
  assert.equal(t.mustPreSplit, false, 'a Split-Depth:1 candidate is never pre-split again -- the recursion stop');
});

// 2026-09-20 (PropertyForager function-length AC-1..3, agent-manager 46 of 50): the 4000-char guard measured the whole section, including
// the `Snippet:` block the harness copies in verbatim (the >100-line function itself, ~10K chars), so EVERY function-length candidate was
// "oversized" and skipped forever. The guard now measures the authored text only; a genuinely long Solution is still skipped.
test('nextCandidateFulfillmentTask: the size guard excludes the harness-added Snippet block, but still skips a candidate whose AUTHORED text is oversized', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  const fn = Array.from({ length: 250 }, (_, i) => `  const v${i} = compute(${i}); // a long function body line to make the snippet big`).join('\n');
  fs.writeFileSync(path.join(dir, 'src/a.js'), `function big() {\n${fn}\n}\n`);
  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const snippetBlock = `Snippet:\n\`\`\`\nfunction big() {\n${fn}\n}\n\`\`\``;

  const bigSnippet = path.join(dir, 'BIG_SNIPPET.md');
  const withSnippet = `### AC-1 · Extract one helper\nStrength: Strong\nFiles: src/a.js\n${snippetBlock}\n\nProblem:\nToo long.\n\nSolution:\nExtract the compute loop into a helper.\n\nBenefits:\nShorter.`;
  assert.ok(withSnippet.length > 4000, 'precondition: over the raw limit only because of the Snippet');
  fs.writeFileSync(bigSnippet, withSnippet);
  const picked = nextCandidateFulfillmentTask(bigSnippet, 'pipeline_forensics_fix');
  assert.ok(picked, 'a candidate that is only big because of its Snippet is eligible');
  assert.match(picked.promptContext.body, /function big\(\)/, 'the model prompt still receives the Snippet');

  const bigProse = path.join(dir, 'BIG_PROSE.md');
  fs.writeFileSync(bigProse, `### AC-2 · Rewrite everything\nStrength: Strong\nFiles: src/a.js\n${snippetBlock}\n\nProblem:\nToo long.\n\nSolution:\n${'Do a lot of things. '.repeat(250)}\n\nBenefits:\nShorter.`);
  assert.equal(nextCandidateFulfillmentTask(bigProse, 'pipeline_forensics_fix'), null, 'an oversized AUTHORED Solution is still skipped');
});

// 2026-09-19 (PropertyForager arch-review-ac-1): the fulfillment fetch read the EXACT repo-relative path only,
// so a candidate whose Files: line said `SearchView` / `SearchView.tsx` fetched nothing and the drafter saw no
// code. It now resolves entries with the same resolver the discovery-time check uses.
test('nextCandidateFulfillmentTask fetches real content for a bare-basename and an extension-less Files: entry, and records the resolved repo-relative path', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'src', 'components'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'components', 'SearchView.tsx'), 'export function SearchView() { return null; }\n');
  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  for (const [name, filesLine] of [['BARE', 'SearchView.tsx'], ['NOEXT', 'SearchView'], ['EXACT', 'src/components/SearchView.tsx']]) {
    const doc = path.join(dir, `${name}.md`);
    fs.writeFileSync(doc, `### AC-1 · A finding\nStrength: Strong\nFiles: ${filesLine}\n\nProblem:\nx.\n\nSolution:\nchange it.\n\nBenefits:\ny.`);
    const pc = nextCandidateFulfillmentTask(doc, 'pipeline_forensics_fix').promptContext;
    assert.deepEqual(pc.fetchedFiles.map((f) => f.path), ['src/components/SearchView.tsx'], `${name}: the drafter is shown the real file`);
    assert.deepEqual(pc.files, ['src/components/SearchView.tsx'], `${name}: declared files are the resolved path`);
  }
});

test('nextCandidateFulfillmentTask keeps an unresolvable Files: entry as written (a candidate proposing a NEW file is still valid)', () => {
  const dir = makeAdhocFixtureRepo();
  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const doc = path.join(dir, 'NEW.md');
  fs.writeFileSync(doc, '### AC-1 · New file\nStrength: Strong\nFiles: src/brand-new.ts\n\nProblem:\nx.\n\nSolution:\nadd it.\n\nBenefits:\ny.');
  const pc = nextCandidateFulfillmentTask(doc, 'pipeline_forensics_fix').promptContext;
  assert.deepEqual(pc.files, ['src/brand-new.ts']);
  assert.deepEqual(pc.fetchedFiles, []);
});

test('nextCandidateFulfillmentTask marks a many-numbered-step single-file candidate mustPreSplit', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/x.js'), 'const x = 1;\n');
  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const p = path.join(dir, 'STEPS.md');
  fs.writeFileSync(p, '### AC-1 · Many steps\nStrength: Strong\nFiles: src/x.js\n\nProblem:\nx.\n\nSolution:\n1. add a constant.\n2. define a helper.\n3. inject it into the loop.\n4. clear the field after.\n\nBenefits:\ny.');
  assert.equal(nextCandidateFulfillmentTask(p, 'pipeline_forensics_fix').promptContext.mustPreSplit, true);
});

// --- Depends-On (2026-09-05, see prompts.js's candidateSplitInstructions for the
// incident: two sibling split candidates -- pipeline-forensics-fix's real AC-13a/AC-13b --
// one structurally depending on the other, both offered for drafting the same tick
// because nothing tracked the relationship the model's own prose already stated) --------

function writeDoneTask(dir, taskId, { mergedAt } = {}) {
  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  const data = { id: taskId, domain: 'default' };
  if (mergedAt) data.mergedAt = mergedAt;
  fs.writeFileSync(path.join(doneDir, `${taskId}.json`), JSON.stringify(data));
}

test('nextCandidateFulfillmentTask skips a candidate whose Depends-On sibling has not reached done/ at all', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/b.js'), 'const b = 1;\n');
  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const p = path.join(dir, 'DEP.md');
  fs.writeFileSync(p, '### AC-2 · guard\nStrength: Strong\nFiles: src/b.js\nDepends-On: AC-1\n\nProblem:\np.\n\nSolution:\ns.\n\nBenefits:\nb.');
  assert.equal(nextCandidateFulfillmentTask(p, 'pipeline_forensics_fix'), null, 'the dependency (pipeline-forensics-fix-ac-1) has not reached done/ at all');
});

test('nextCandidateFulfillmentTask skips a candidate whose Depends-On sibling reached done/ but was never merged', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/b.js'), 'const b = 1;\n');
  writeDoneTask(dir, 'pipeline-forensics-fix-ac-1');
  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const p = path.join(dir, 'DEP.md');
  fs.writeFileSync(p, '### AC-2 · guard\nStrength: Strong\nFiles: src/b.js\nDepends-On: AC-1\n\nProblem:\np.\n\nSolution:\ns.\n\nBenefits:\nb.');
  assert.equal(nextCandidateFulfillmentTask(p, 'pipeline_forensics_fix'), null, 'reaching done/ means the branch was pushed, not that a human merged it yet');
});

test('nextCandidateFulfillmentTask offers a candidate once its Depends-On sibling has actually merged', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/b.js'), 'const b = 1;\n');
  writeDoneTask(dir, 'pipeline-forensics-fix-ac-1', { mergedAt: '2026-09-05T00:00:00.000Z' });
  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const p = path.join(dir, 'DEP.md');
  fs.writeFileSync(p, '### AC-2 · guard\nStrength: Strong\nFiles: src/b.js\nDepends-On: AC-1\n\nProblem:\np.\n\nSolution:\ns.\n\nBenefits:\nb.');
  const task = nextCandidateFulfillmentTask(p, 'pipeline_forensics_fix');
  assert.ok(task, 'the dependency is merged -- this candidate must now be offered');
  assert.equal(task.id, 'pipeline-forensics-fix-ac-2');
});

test('nextCandidateFulfillmentTask is unaffected (regression) for a candidate with no Depends-On line at all', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/a.js'), 'const a = 1;\n');
  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const p = path.join(dir, 'NODEP.md');
  fs.writeFileSync(p, '### AC-1 · independent\nStrength: Strong\nFiles: src/a.js\n\nProblem:\np.\n\nSolution:\ns.\n\nBenefits:\nb.');
  const task = nextCandidateFulfillmentTask(p, 'pipeline_forensics_fix');
  assert.ok(task);
  assert.equal(task.id, 'pipeline-forensics-fix-ac-1');
});

// --- Pre-draft premise recheck (2026-09-06, real incident: AC-4/AC-7) -----------------

function writeNeedsClarificationTask(dir, id, task) {
  const ncDir = path.join(dir, 'queue', 'needs-clarification');
  fs.mkdirSync(ncDir, { recursive: true });
  fs.writeFileSync(path.join(ncDir, `${id}.json`), JSON.stringify({ id, ...task }));
}

test('nextCandidateFulfillmentTask archives (not drafts) a candidate whose named signature has ZERO live needs-clarification members', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/local-tool-client.js'), 'const x = 1;\n');
  // The dir exists (a real deployment always has this dir) but is EMPTY -- a genuine
  // zero-count, distinct from "can't determine" (no dir at all), which the check must
  // never guess on.
  fs.mkdirSync(path.join(dir, 'queue', 'needs-clarification'), { recursive: true });
  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const p = path.join(dir, 'STALE.md');
  fs.writeFileSync(p, [
    '### AC-4 · Add a wrap-up nudge',
    'Strength: Strong',
    'Files: src/local-tool-client.js',
    '',
    'Problem:\nWhen the model exhausts its turn budget, it never emits a RESOLUTION line, producing the manual::no-resolution-line signature.',
    '',
    'Solution:\nAdd a nudge.',
    '',
    'Benefits:\nFewer blocks.',
  ].join('\n'));

  // No queue/needs-clarification/ tasks at all with this signature -- live count is 0.
  const task = nextCandidateFulfillmentTask(p, 'pipeline_forensics_fix');
  assert.equal(task, null, 'must not offer a draft -- the candidate is archived instead');

  const archived = JSON.parse(fs.readFileSync(path.join(dir, 'queue', 'done', '_archived_no_action', 'pipeline-forensics-fix-ac-4.json'), 'utf8'));
  assert.equal(archived.id, 'pipeline-forensics-fix-ac-4');
  assert.match(archived.history[archived.history.length - 1].detail, /manual::no-resolution-line/);
  assert.match(archived.history[archived.history.length - 1].detail, /ZERO live/);
});

test('nextCandidateFulfillmentTask still offers a candidate whose named signature has a live needs-clarification member', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/local-tool-client.js'), 'const x = 1;\n');
  writeNeedsClarificationTask(dir, 'still-stuck-1', {
    source: 'manual',
    blockedReason: 'Agentic implement pass did not end with a RESOLUTION: line -- cannot determine outcome',
    history: [],
  });
  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const p = path.join(dir, 'LIVE.md');
  fs.writeFileSync(p, [
    '### AC-4 · Add a wrap-up nudge',
    'Strength: Strong',
    'Files: src/local-tool-client.js',
    '',
    'Problem:\nWhen the model exhausts its turn budget, it never emits a RESOLUTION line, producing the manual::no-resolution-line signature.',
    '',
    'Solution:\nAdd a nudge.',
    '',
    'Benefits:\nFewer blocks.',
  ].join('\n'));

  const task = nextCandidateFulfillmentTask(p, 'pipeline_forensics_fix');
  assert.ok(task, 'the signature still has a live member -- must still be offered for drafting');
  assert.equal(task.id, 'pipeline-forensics-fix-ac-4');
});

test('nextCandidateFulfillmentTask is unaffected (regression) for a candidate that names no signature at all', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/a.js'), 'const a = 1;\n');
  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const p = path.join(dir, 'NOSIG.md');
  fs.writeFileSync(p, '### AC-9 · ordinary fix\nStrength: Strong\nFiles: src/a.js\n\nProblem:\np.\n\nSolution:\ns.\n\nBenefits:\nb.');
  const task = nextCandidateFulfillmentTask(p, 'pipeline_forensics_fix');
  assert.ok(task);
  assert.equal(task.id, 'pipeline-forensics-fix-ac-9');
});

test('nextCandidateFulfillmentTask archives a candidate that cites a symbol absent from its own cited (real) file content', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/local-draft.js'), 'function draftTask() { return null; }\n');
  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const p = path.join(dir, 'BADCITE.md');
  fs.writeFileSync(p, [
    '### AC-7 · Retry once on empty plan',
    'Strength: Strong',
    'Files: src/local-draft.js',
    '',
    'Problem:\nIn `src/local-draft.js`, the `checkEmptyPlanResponse` function returns immediately without retrying.',
    '',
    'Solution:\nAdd a retry.',
    '',
    'Benefits:\nFewer blocks.',
  ].join('\n'));

  const task = nextCandidateFulfillmentTask(p, 'pipeline_forensics_fix');
  assert.equal(task, null, 'checkEmptyPlanResponse does not appear anywhere in the real fetched file content');

  const archived = JSON.parse(fs.readFileSync(path.join(dir, 'queue', 'done', '_archived_no_action', 'pipeline-forensics-fix-ac-7.json'), 'utf8'));
  assert.match(archived.history[archived.history.length - 1].detail, /checkEmptyPlanResponse/);
});

test('nextCandidateFulfillmentTask still offers a candidate whose cited symbol genuinely exists in the real fetched file', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/local-draft.js'), 'function draftTask() { return null; }\n');
  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const p = path.join(dir, 'GOODCITE.md');
  fs.writeFileSync(p, [
    '### AC-8 · Real fix',
    'Strength: Strong',
    'Files: src/local-draft.js',
    '',
    'Problem:\nIn `src/local-draft.js`, the `draftTask` function has a bug.',
    '',
    'Solution:\nFix it.',
    '',
    'Benefits:\nBetter.',
  ].join('\n'));

  const task = nextCandidateFulfillmentTask(p, 'pipeline_forensics_fix');
  assert.ok(task, 'draftTask genuinely exists in the real fetched content -- must still be offered');
  assert.equal(task.id, 'pipeline-forensics-fix-ac-8');
});

test('nextCandidateFulfillmentTask skips past a blocked (unmet-dependency) candidate to offer a later, independent one instead of stalling', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/a.js'), 'const a = 1;\n');
  fs.writeFileSync(path.join(dir, 'src/b.js'), 'const b = 1;\n');
  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const p = path.join(dir, 'MIXED.md');
  fs.writeFileSync(p, [
    '### AC-1 · guard', 'Strength: Strong', 'Files: src/a.js', 'Depends-On: AC-0',
    '', 'Problem:', 'p1.', '', 'Solution:', 's1.', '', 'Benefits:', 'b1.',
    '', '### AC-2 · independent', 'Strength: Strong', 'Files: src/b.js',
    '', 'Problem:', 'p2.', '', 'Solution:', 's2.', '', 'Benefits:', 'b2.',
  ].join('\n'));
  const task = nextCandidateFulfillmentTask(p, 'pipeline_forensics_fix');
  assert.ok(task);
  assert.equal(task.id, 'pipeline-forensics-fix-ac-2', 'must skip past the blocked AC-1 rather than returning null for the whole doc');
});

test('nextCandidateFulfillmentTask fetches real, current content for a file that actually exists on disk', () => {
  const dir = makeAdhocFixtureRepo();
  fs.writeFileSync(path.join(dir, 'worker.js'), 'try {\n  risky();\n} catch {}\n');
  const candidatesPath = writeCandidatesDocWithFiles(dir, 'CANDIDATES.md', 'worker.js');

  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const task = nextCandidateFulfillmentTask(candidatesPath, 'arch_review');
  assert.ok(task);
  assert.equal(task.promptContext.fetchedFiles.length, 1);
  assert.equal(task.promptContext.fetchedFiles[0].path, 'worker.js');
  assert.equal(task.promptContext.fetchedFiles[0].content, 'try {\n  risky();\n} catch {}\n');
});

test('pipeline_forensics_fix: a candidate in Docs/PIPELINE_FIX_CANDIDATES.md mints a grounded fix task', (t) => {
  const dir = makeAdhocFixtureRepo();
  // pipeline_forensics_fix is a core-scope source (src/lib/source-scope.js): declare this temp repo as the core repo.
  const savedCore = process.env.AGENT_MANAGER_CORE_REPO_ROOT;
  process.env.AGENT_MANAGER_CORE_REPO_ROOT = dir;
  t.after(() => { if (savedCore === undefined) delete process.env.AGENT_MANAGER_CORE_REPO_ROOT; else process.env.AGENT_MANAGER_CORE_REPO_ROOT = savedCore; });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'local-tool-client.js'), 'function readFileTool() { /* no line window */ }\n');
  const candidatesPath = writeCandidatesDocWithFiles(dir, path.join('Docs', 'PIPELINE_FIX_CANDIDATES.md'), 'src/local-tool-client.js');

  freshTaskSources(dir);
  delete require.cache[require.resolve('./prompts.js')];
  require('./prompts.js'); // wires updateTaskSource('pipeline_forensics_fix', ...)
  const { getRegisteredSource } = require('./task-source-registry.js');
  const src = getRegisteredSource('pipeline_forensics_fix');
  assert.ok(src, 'pipeline_forensics_fix is registered');
  assert.equal(src.candidateFulfillment, true);
  assert.equal(typeof src.buildImplementPrompt, 'function', 'archReview implement prompt is wired');

  const task = src.next();
  assert.ok(task, 'a fix task was minted from the candidate doc');
  assert.equal(task.source, 'pipeline_forensics_fix');
  assert.equal(task.promptContext.fetchedFiles[0].path, 'src/local-tool-client.js');
  assert.match(task.promptContext.fetchedFiles[0].content, /no line window/);
});

test('nextCandidateFulfillmentTask does not throw and returns an empty fetchedFiles for a named file that does not exist', () => {
  const dir = makeAdhocFixtureRepo();
  const candidatesPath = writeCandidatesDocWithFiles(dir, 'CANDIDATES.md', 'does/not/exist.js');

  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const task = nextCandidateFulfillmentTask(candidatesPath, 'arch_review');
  assert.ok(task);
  assert.deepEqual(task.promptContext.fetchedFiles, []);
  assert.deepEqual(task.promptContext.files, ['does/not/exist.js']);
});

test('nextCandidateFulfillmentTask refuses to read a path that escapes the repo root', () => {
  const dir = makeAdhocFixtureRepo();
  const candidatesPath = writeCandidatesDocWithFiles(dir, 'CANDIDATES.md', '../../../etc/passwd');

  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const task = nextCandidateFulfillmentTask(candidatesPath, 'arch_review');
  assert.ok(task);
  assert.deepEqual(task.promptContext.fetchedFiles, []);
});

test('nextCandidateFulfillmentTask truncates an individually oversized fetched file rather than sending it all', () => {
  const dir = makeAdhocFixtureRepo();
  fs.writeFileSync(path.join(dir, 'huge.js'), 'x'.repeat(20000));
  const candidatesPath = writeCandidatesDocWithFiles(dir, 'CANDIDATES.md', 'huge.js');

  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const task = nextCandidateFulfillmentTask(candidatesPath, 'arch_review');
  assert.ok(task.promptContext.fetchedFiles[0].content.length < 20000);
  assert.match(task.promptContext.fetchedFiles[0].content, /\[truncated\]/);
});

// windowFetchedFileContent -----------------------------------------------------------
// 2026-08-27, root-caused live via observability-fix-ac-9: a flat truncation from byte 0
// cut off task-sources.js/dead-process-check.js before the candidate's own named catch
// block ever appeared in the snapshot, and the drafter -- given no real evidence of where
// the real target was -- hallucinated an edit to a nonexistent file instead. Candidate
// prose reliably backtick-quotes the real symbol/snippet it's about; centering the window
// on the first quoted span that's a real substring match fixes this without needing any
// line-number info (which doesn't exist yet at candidate-creation time).
test('windowFetchedFileContent centers the window on a backtick-quoted symbol from the candidate section instead of truncating from byte 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-window-test-'));
  const { windowFetchedFileContent } = freshTaskSources(dir);

  const padding = 'x'.repeat(9000);
  const content = `${padding}\nfunction theRealTarget() { return 1; }\n${padding}`;
  const section = 'Problem:\nThe `theRealTarget` function has a bug.\n\nSolution:\nFix it.';

  const windowed = windowFetchedFileContent(content, section, 2000).text;

  assert.match(windowed, /theRealTarget/, 'the quoted symbol must actually be present, not truncated away');
  assert.match(windowed, /\[truncated\]/);
});

test('windowFetchedFileContent falls back to flat truncation from the start when no quoted symbol matches real content', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-window-test-'));
  const { windowFetchedFileContent } = freshTaskSources(dir);

  const content = `start-marker\n${'x'.repeat(9000)}`;
  const section = 'Problem:\nSomething about `aSymbolThatIsNotInTheFile`.\n\nSolution:\nFix it.';

  const windowed = windowFetchedFileContent(content, section, 2000).text;

  assert.match(windowed, /start-marker/);
  assert.match(windowed, /\[truncated\]$/);
  assert.match(windowed, /LOW-CONFIDENCE GROUNDING/, 'zero anchors at all must be surfaced as low confidence to the model');
});

// 2026-08-27, root-caused live via observability-fix-ac-26: its quoted code snippet
// (`catch (err) { return null; }`) was a paraphrase, not a verbatim match of the real
// bare `catch {` / `return null;` on separate lines -- the quoted-symbol anchor above
// correctly fails to match, but the candidate's prose still reliably cites "at line NNN",
// a second, more permissive anchor for exactly this case.
test('windowFetchedFileContent falls back to a cited line number when no quoted symbol matches real content', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-window-test-'));
  const { windowFetchedFileContent } = freshTaskSources(dir);

  const padding = 'x'.repeat(9000);
  const content = `${padding}\nfunction theRealTarget() { return 1; }\n${padding}`;
  const targetLine = content.split('\n').findIndex((l) => l.includes('theRealTarget')) + 1;
  const section = `Problem:\nThe function at line ${targetLine} has a bug (quotes a paraphrase, not a real match: \`somethingElseEntirely()\`).\n\nSolution:\nFix it.`;

  const windowed = windowFetchedFileContent(content, section, 2000).text;

  assert.match(windowed, /theRealTarget/, 'the cited line must actually be present, not truncated away');
});

test('windowFetchedFileContent prefers a matching quoted symbol over a cited line number when both are present', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-window-test-'));
  const { windowFetchedFileContent } = freshTaskSources(dir);

  const padding = 'x'.repeat(9000);
  const content = `${padding}\nfunction realQuotedTarget() {}\n${padding}\nfunction wrongLineTarget() {}\n${padding}`;
  const wrongLine = content.split('\n').findIndex((l) => l.includes('wrongLineTarget')) + 1;
  const section = `Problem:\nSee \`function realQuotedTarget() {}\` (also mentioned near line ${wrongLine}).`;

  const windowed = windowFetchedFileContent(content, section, 2000).text;

  assert.match(windowed, /realQuotedTarget/, 'a real quoted-symbol match must win over a line citation');
});

test('windowFetchedFileContent ignores a line citation that is out of range for the file, falling back to flat truncation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-window-test-'));
  const { windowFetchedFileContent } = freshTaskSources(dir);

  const content = `start-marker\n${'x'.repeat(9000)}`;
  const section = 'Problem:\nSomething at line 999999 (`aSymbolThatIsNotInTheFile`).';

  const windowed = windowFetchedFileContent(content, section, 2000).text;

  assert.match(windowed, /start-marker/);
  assert.match(windowed, /\[truncated\]$/);
  assert.match(windowed, /LOW-CONFIDENCE GROUNDING/, 'zero anchors at all must be surfaced as low confidence to the model');
});

// Snippet: field ------------------------------------------------------------------------
// 2026-08-27, Grimmethy: "we should be looking for code content instead of the line
// itself." A Snippet: field is real code text the scanner/reviewer already read at
// review time (applyArchDiscoveryCandidates writes it deterministically, never touched
// by the model), so it's a stronger anchor than a quoted-in-prose symbol that can be a
// paraphrase (observability-fix-ac-26) or a line citation that can drift.
test('windowFetchedFileContent uses a Snippet: field as the primary anchor when present', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-window-test-'));
  const { windowFetchedFileContent } = freshTaskSources(dir);

  const padding = 'x'.repeat(9000);
  const content = `${padding}\nfunction realTarget() { return 1; }\n${padding}`;
  const section = [
    'Files: foo.js',
    'Snippet:',
    '```',
    'function realTarget() { return 1; }',
    '```',
    '',
    'Problem:\nSomething paraphrased and unhelpful, quoting `wrongSymbolEntirely`.',
  ].join('\n');

  const windowed = windowFetchedFileContent(content, section, 2000).text;

  assert.match(windowed, /realTarget/, 'the snippet must locate the real target even though the prose quote is wrong');
});

test('windowFetchedFileContent matches a Snippet: field even when real code has been reformatted (whitespace-only drift)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-window-test-'));
  const { windowFetchedFileContent } = freshTaskSources(dir);

  const padding = 'x'.repeat(9000);
  const content = `${padding}\nfunction   realTarget( )  {  return 1;  }\n${padding}`;
  const section = [
    'Files: foo.js',
    'Snippet:',
    '```',
    'function realTarget() { return 1; }',
    '```',
    '',
    'Problem:\nSomething.',
  ].join('\n');

  const windowed = windowFetchedFileContent(content, section, 2000).text;

  assert.match(windowed, /realTarget/, 'whitespace-only reformatting must not defeat the match');
});

test('windowFetchedFileContent falls through to the quoted-symbol anchor when the Snippet: field does not match real content at all', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-window-test-'));
  const { windowFetchedFileContent } = freshTaskSources(dir);

  const padding = 'x'.repeat(9000);
  const content = `${padding}\nfunction realTarget() { return 1; }\n${padding}`;
  const section = [
    'Files: foo.js',
    'Snippet:',
    '```',
    'totallyDifferentCodeNotInTheFile()',
    '```',
    '',
    'Problem:\nSee `realTarget` for the bug.',
  ].join('\n');

  const windowed = windowFetchedFileContent(content, section, 2000).text;

  assert.match(windowed, /realTarget/, 'a non-matching snippet must not block the weaker fallback anchors from still working');
});

test('windowFetchedFileContent returns content unchanged when it is already under the size cap', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-window-test-'));
  const { windowFetchedFileContent } = freshTaskSources(dir);

  const content = 'small content, well under the cap';
  assert.equal(windowFetchedFileContent(content, 'Problem:\n`whatever`', 2000).text, content);
});

// Multi-region, 2026-09-02: a candidate that names a helper to ADD and a call site to
// WIRE it into needs BOTH in the window -- the old first-match-wins single window centred
// on whichever it mentioned first, so the drafter added the helper and never called it
// (pipeline-forensics-fix-ac-6/-ac-8).
test('windowFetchedFileContent windows every distinct symbol a multi-part candidate names, joined by a gap marker', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-window-test-'));
  const { windowFetchedFileContent } = freshTaskSources(dir);

  const pad = 'x'.repeat(6000);
  const content = `${pad}\nfunction wireSiteHere() { /* call site */ }\n${pad}\nconst helperInsertPoint = 1;\n${pad}`;
  const section = 'Problem:\nThe `helperInsertPoint` area needs a new helper.\n\nSolution:\nAdd it, then call it from `wireSiteHere`.';

  const windowed = windowFetchedFileContent(content, section, 4000).text;

  assert.match(windowed, /helperInsertPoint/, 'the insertion-point anchor must be in the window');
  assert.match(windowed, /wireSiteHere/, 'the call-site anchor must ALSO be in the window');
  assert.match(windowed, /\[gap\]/, 'the two regions are joined by an explicit gap marker');
});

test('windowFetchedFileContent windows all occurrences of a repeated helper name (definition + call sites)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-window-test-'));
  const { windowFetchedFileContent } = freshTaskSources(dir);

  const pad = 'y'.repeat(5000);
  const content = `function makeThing() {}\n${pad}\nconst a = makeThing();\n${pad}\nreturn makeThing;\n${pad}`;
  const section = 'Solution:\nChange what `makeThing` returns everywhere it is used.';

  const windowed = windowFetchedFileContent(content, section, 3000).text;
  // all three occurrences land in their own (merged) regions
  assert.equal((windowed.match(/makeThing/g) || []).length >= 3, true);
});

test('windowFetchedFileContent skips a backtick symbol that is too generic (appears everywhere) as an anchor', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-window-test-'));
  const { collectAnchorHits } = require('./sdk/lib/file-grounding.js');
  freshTaskSources(dir);
  const content = Array.from({ length: 30 }, () => 'const result = get();').join('\n') + '\nfunction theOneThing() {}\n';
  const hits = collectAnchorHits(content, 'Solution:\nfix `result` handling in `theOneThing`.');
  // `result` occurs 30x -> dropped; `theOneThing` occurs once -> kept
  assert.equal(hits.some((h) => content.slice(h.index).startsWith('theOneThing')), true);
  assert.equal(hits.length <= 2, true, '`result` (30 occurrences) must not have produced 30 anchor hits');
});

// CLI/round-trip: confirms nextCandidateFulfillmentTask actually wires the windowing in,
// not just the unit-level helper -- the exact observability-fix-ac-9 shape (candidate
// names a symbol deep in a large file, past where flat truncation used to cut off).
test('nextCandidateFulfillmentTask centers a large fetched file\'s window on the candidate\'s own quoted target symbol', () => {
  const dir = makeAdhocFixtureRepo();
  const padding = 'x'.repeat(9000);
  fs.writeFileSync(path.join(dir, 'big.js'), `${padding}\nfunction realTargetSymbol() { return 1; }\n${padding}`);
  const candidatesPath = path.join(dir, 'CANDIDATES.md');
  fs.writeFileSync(candidatesPath, [
    '### AC-1 · A real finding',
    'Strength: Strong',
    'Files: big.js',
    '',
    'Problem:\nThe `realTargetSymbol` function swallows errors.\n\nSolution:\nFix it.\n\nBenefits:\nBetter.',
  ].join('\n'));

  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const task = nextCandidateFulfillmentTask(candidatesPath, 'arch_review');

  assert.match(task.promptContext.fetchedFiles[0].content, /realTargetSymbol/, 'the real target symbol must survive truncation, not just the file\'s first bytes');
});

// 2026-09-02: the Files: line is often incomplete -- a candidate that must change a caller
// in one file and its callee's signature in another only lists the caller. Pull any
// repo-relative source path the prose names into fetchedFiles as context (not as a
// declared edit target).
test('nextCandidateFulfillmentTask also fetches a src/ file named only in the candidate prose, flagged as context', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/local-draft.js'), 'function draft() {}\n');
  fs.writeFileSync(path.join(dir, 'src/prompts.js'), 'function buildPlanPrompt(ctx) { return ctx; }\n');
  const candidatesPath = path.join(dir, 'CANDIDATES.md');
  fs.writeFileSync(candidatesPath, [
    '### AC-1 · Retry once on empty plan response',
    'Strength: Strong',
    'Files: src/local-draft.js',
    '',
    'Problem:\nNo retry on an empty plan.\n\nSolution:\nCall `buildPlanPrompt` (in `src/prompts.js`) with a second retry arg.\n\nBenefits:\nFewer spurious blocks.',
  ].join('\n'));

  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const task = nextCandidateFulfillmentTask(candidatesPath, 'pipeline_forensics_fix');
  const paths = task.promptContext.fetchedFiles.map((f) => f.path);
  assert.deepEqual(task.promptContext.files, ['src/local-draft.js'], 'the declared edit target list is unchanged');
  assert.ok(paths.includes('src/prompts.js'), 'the prose-named file is fetched too');
  assert.equal(task.promptContext.fetchedFiles.find((f) => f.path === 'src/prompts.js').context, true);
});

// 2026-10-05 (brain dump bd-1791177888894): a relative require specifier and an any-directory path in the prose are context too -- TaxHarvest arch-review-ac-47 was drafted
// without agent-task-statuses.js because only src/-prefixed paths were recognised.
test('nextCandidateFulfillmentTask fetches a module named only by a relative require specifier and a deep path, flagged as context, declared files unchanged', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'app/backend/pipeline'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app/backend/pipeline/db-v2.js'), 'const [A, B] = require("./statuses");\n');
  fs.writeFileSync(path.join(dir, 'app/backend/pipeline/statuses.js'), "module.exports = { STATUS: { pending: 'pending' } };\n");
  fs.mkdirSync(path.join(dir, 'app/frontend/api'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app/frontend/api/properties.ts'), 'export interface PropertyRecord {}\n');
  const candidatesPath = path.join(dir, 'CANDIDATES.md');
  fs.writeFileSync(candidatesPath, [
    '### AC-47 · Replace positional destructuring with STATUS.* in db-v2.js',
    'Strength: Strong',
    'Files: app/backend/pipeline/db-v2.js',
    '',
    "Problem:\nPositional destructuring of the statuses array is fragile.\n\nSolution:\nReplace the import with `const { STATUS } = require('./statuses');` and use the PropertyRecord type from app/frontend/api/properties.ts where relevant.\n\nBenefits:\nSelf-documenting statuses.",
  ].join('\n'));
  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const task = nextCandidateFulfillmentTask(candidatesPath, 'arch_review');
  assert.deepEqual(task.promptContext.files, ['app/backend/pipeline/db-v2.js'], 'the declared edit target list is unchanged');
  const ctx = task.promptContext.fetchedFiles.filter((f) => f.context).map((f) => f.path);
  assert.deepEqual(ctx, ['app/backend/pipeline/statuses.js', 'app/frontend/api/properties.ts']);
  assert.ok(task.promptContext.fetchedFiles.find((f) => f.path === 'app/backend/pipeline/db-v2.js' && !f.context), 'the declared file is fetched as before, not as context');
});

// Round-trip: applyArchDiscoveryCandidates (the writer, apply-group-a.js) through
// nextCandidateFulfillmentTask (the reader, here) -- confirms the two independent
// parsers actually agree on the Snippet: field's shape, not just that each one
// individually does something with a hand-written fixture string.
test('nextCandidateFulfillmentTask uses a Snippet: field written by applyArchDiscoveryCandidates to locate the real target in a large file', () => {
  const dir = makeAdhocFixtureRepo();
  const padding = 'x'.repeat(9000);
  fs.writeFileSync(path.join(dir, 'big.js'), `${padding}\n  } catch {\n    return [];\n  }\n${padding}`);
  const candidatesPath = path.join(dir, 'CANDIDATES.md');

  const { applyArchDiscoveryCandidates } = require('./apply-group-a.js');
  applyArchDiscoveryCandidates({
    implementResponse: [
      '### AC-1 · Silent catch swallows the error',
      'Strength: Strong',
      'Files: big.js',
      '',
      'Problem:\nA paraphrased description that never quotes the real code (`somethingElseParaphrased`).\n\nSolution:\nFix it.\n\nBenefits:\nBetter.',
    ].join('\n'),
    candidatesPath,
    snippet: '  } catch {\n    return [];\n  }',
  });

  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const task = nextCandidateFulfillmentTask(candidatesPath, 'arch_review');

  assert.match(
    task.promptContext.fetchedFiles[0].content,
    /return \[\];/,
    'the real Snippet: field must locate the target even though the prose quote is unrelated',
  );
});

test('nextCandidateFulfillmentTask fetches multiple named files, skipping only the ones that fail', () => {
  const dir = makeAdhocFixtureRepo();
  fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;');
  const candidatesPath = writeCandidatesDocWithFiles(dir, 'CANDIDATES.md', 'a.js, b.js');

  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const task = nextCandidateFulfillmentTask(candidatesPath, 'arch_review');
  assert.equal(task.promptContext.fetchedFiles.length, 1);
  assert.equal(task.promptContext.fetchedFiles[0].path, 'a.js');
  assert.deepEqual(task.promptContext.files, ['a.js', 'b.js']);
});

// Regression, 2026-08-24: caught live -- a real task (arch-review-ac-10, "AC-10 ·
// Example candidate", Files: foo.js, Problem: "...", Solution: "...") sat permanently
// un-completable for weeks and kept getting blindly bulk-requeued, since this function
// had always trusted ANY "Strength: Strong" section as actionable content with no check
// that the section's own Problem/Solution prose was real, not an unfilled template
// placeholder.
test('nextCandidateFulfillmentTask skips a candidate whose Problem/Solution is an unfilled "..." placeholder', () => {
  const dir = makeAdhocFixtureRepo();
  const candidatesPath = path.join(dir, 'CANDIDATES.md');
  fs.writeFileSync(candidatesPath, [
    '### AC-10 · Example candidate',
    'Strength: Strong',
    'Files: foo.js',
    '',
    'Problem: ...',
    'Solution: ...',
  ].join('\n'));

  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const task = nextCandidateFulfillmentTask(candidatesPath, 'arch_review');
  assert.equal(task, null, 'a placeholder-only candidate must never become a real task');
});

test('nextCandidateFulfillmentTask still queues a real candidate that legitimately proposes a brand-new file (no referenced files exist yet, but Problem/Solution are real prose)', () => {
  const dir = makeAdhocFixtureRepo();
  const candidatesPath = writeCandidatesDocWithFiles(dir, 'CANDIDATES.md', 'src/does-not-exist-yet.js');

  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const task = nextCandidateFulfillmentTask(candidatesPath, 'arch_review');
  assert.ok(task, 'a real finding proposing a new file must not be rejected just because the file does not exist yet');
  assert.deepEqual(task.promptContext.fetchedFiles, []);
});

// Regression, 2026-08-26: caught live -- arch-review-ac-7 listed 5 files (none with a
// directory prefix, two of them not real files at all -- both actually live together in
// one other file) despite the discovery prompt's own explicit instruction to copy paths
// exactly as given. Every one of the 5 silently failed to resolve, but the task was
// queued anyway, doomed to the same "no real implementation code" degenerate/blocked
// cycle every single pass -- the identical shape of gap the AC-10 placeholder-body fix
// above already closed for the Problem/Solution text, just never closed for "Files:".
test('nextCandidateFulfillmentTask skips a candidate that lists multiple files where NONE resolve (path hallucination, not a legitimate new-file proposal)', () => {
  const dir = makeAdhocFixtureRepo();
  const candidatesPath = writeCandidatesDocWithFiles(dir, 'CANDIDATES.md', 'madeUpFile.js, alsoMadeUp.js, thirdOne.js');

  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const task = nextCandidateFulfillmentTask(candidatesPath, 'arch_review');
  assert.equal(task, null, 'a multi-file candidate where nothing resolves must never become a real task');
});

test('nextCandidateFulfillmentTask still queues a candidate with multiple files when AT LEAST ONE resolves', () => {
  const dir = makeAdhocFixtureRepo();
  fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;');
  const candidatesPath = writeCandidatesDocWithFiles(dir, 'CANDIDATES.md', 'a.js, madeUpFile.js');

  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const task = nextCandidateFulfillmentTask(candidatesPath, 'arch_review');
  assert.ok(task, 'a candidate with at least one real, grounded file must not be rejected just because another listed file does not exist');
  assert.equal(task.promptContext.fetchedFiles.length, 1);
});

test('nextCandidateFulfillmentTask skips a candidate when only Problem (not Solution) is an unfilled placeholder', () => {
  const dir = makeAdhocFixtureRepo();
  const candidatesPath = path.join(dir, 'CANDIDATES.md');
  fs.writeFileSync(candidatesPath, [
    '### AC-11 · Half-filled',
    'Strength: Strong',
    'Files: real.js',
    '',
    'Problem:',
    '...',
    '',
    'Solution:',
    'A genuine fix description.',
    '',
    'Benefits:',
    'Real improvement.',
  ].join('\n'));

  const { nextCandidateFulfillmentTask } = freshTaskSources(dir);
  const task = nextCandidateFulfillmentTask(candidatesPath, 'arch_review');
  assert.equal(task, null);
});

// existingQueuedTaskTitles (2026-08-24, pipeline hardening, Grimmethy: "duplicate-task
// detection before filing") -- feeds brain_dump_sort's classifier a list of what's
// already queued so it can flag a real duplicate before drafting either one.
test('existingQueuedTaskTitles collects titles from adhoc/, research/, and the real queue states', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'existing-titles-test-'));
  const { existingQueuedTaskTitles } = freshTaskSources(dir);

  for (const [state, title] of [
    ['adhoc', 'Add authentication to the dashboard'],
    ['research', 'Investigate a GitHub repo'],
    ['pending', 'Pending task title'],
    ['needs-clarification', 'Held task title'],
    ['blocked', 'Blocked task title'],
  ]) {
    const stateDir = path.join(dir, 'queue', state);
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'x.json'), JSON.stringify({ title }));
  }

  const titles = existingQueuedTaskTitles(dir);
  assert.equal(titles.length, 5);
  assert.ok(titles.includes('Add authentication to the dashboard'));
  assert.ok(titles.includes('Held task title'));
});

test('existingQueuedTaskTitles excludes done/ (finished work) and drafting/ (per-worker subfolders)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'existing-titles-test-'));
  const { existingQueuedTaskTitles } = freshTaskSources(dir);

  fs.mkdirSync(path.join(dir, 'queue', 'done'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'done', 'x.json'), JSON.stringify({ title: 'Already finished' }));
  fs.mkdirSync(path.join(dir, 'queue', 'drafting', 'worker-1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'drafting', 'worker-1', 'x.json'), JSON.stringify({ title: 'Mid-draft' }));

  assert.deepEqual(existingQueuedTaskTitles(dir), []);
});

test('existingQueuedTaskTitles returns an empty array when the queue directory does not exist at all', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'existing-titles-test-'));
  const { existingQueuedTaskTitles } = freshTaskSources(dir);
  assert.deepEqual(existingQueuedTaskTitles(dir), []);
});

test('existingQueuedTaskTitles skips a malformed JSON file rather than throwing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'existing-titles-test-'));
  const { existingQueuedTaskTitles } = freshTaskSources(dir);
  fs.mkdirSync(path.join(dir, 'queue', 'adhoc'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'adhoc', 'bad.json'), '{not valid json');
  fs.writeFileSync(path.join(dir, 'queue', 'adhoc', 'good.json'), JSON.stringify({ title: 'A real title' }));
  assert.deepEqual(existingQueuedTaskTitles(dir), ['A real title']);
});

// nextPipelineHealthAuditTask (2026-08-24, pipeline hardening: "that going looking needs
// to be an automated process") -- pipeline-health-audit.js's own test file covers the
// actual detection logic in isolation; this just proves the due-gating wiring works
// through the real task-sources.js registration.
test('nextPipelineHealthAuditTask returns null (does nothing) when the hourly check is not due yet', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-audit-wiring-test-'));
  const { nextPipelineHealthAuditTask } = freshTaskSources(dir);
  const { markChecked } = require('./pipeline-health-audit.js');
  markChecked(path.join(dir, 'instances'), new Date());

  assert.equal(nextPipelineHealthAuditTask(), null);
});

// Regression (2026-09-15): pipeline-health-audit-sweep.js now calls this every watchdog
// tick regardless of backlog (see that file's own header for the incident this closes).
// markChecked() used to run ONLY on the clean branch, so a PERSISTING anomaly re-filed a
// fresh Date.now()-keyed task on every single tick -- confirmed live within minutes of
// wiring the sweep in. This proves the fix: a real anomaly is still filed once, but the
// very next call (same hour) is a no-op, not a second near-duplicate task.
test('nextPipelineHealthAuditTask marks checked on the anomaly branch too, so a persisting anomaly is not re-filed every call', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-audit-refire-test-'));
  fs.mkdirSync(path.join(dir, 'queue', 'pending'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'queue', 'done'), { recursive: true });
  // recentCompletions === 0 (empty done/) && pending > 5 -> a real THROUGHPUT_STALL
  // anomaly, with no dependency on this machine's real log files.
  for (let i = 0; i < 6; i++) {
    fs.writeFileSync(path.join(dir, 'queue', 'pending', `t${i}.json`), JSON.stringify({ id: `t${i}` }));
  }
  const { nextPipelineHealthAuditTask } = freshTaskSources(dir);

  const first = nextPipelineHealthAuditTask();
  assert.notEqual(first, null, 'the stall anomaly must actually fire on the first call');
  assert.match(first.title, /throughput has stalled|Pipeline health audit/i);

  const second = nextPipelineHealthAuditTask();
  assert.equal(second, null, 'the SAME still-persisting anomaly must not re-file on the very next call');
});

// Cross-HOUR dedup (2026-09-18, pipeline hardening -- see pipeline-health-audit.js's own
// anomalySignature header for the 66-near-duplicate incident this closes). The test right
// above only proves the same-tick/same-hour no-op; this proves the gate that actually
// matters: an HOUR later (isDue() genuinely true again), a still-persisting anomaly must
// not file a second near-duplicate task just because the pid/count numbers differ.
// nextPipelineHealthAuditTask hardcodes its logDir off os.homedir() (no injection point),
// so tailLogErrorSignatures would otherwise read THIS MACHINE's own real
// ~/.local/state/agent-manager/logs/ and mix real log-signature anomalies into the
// result -- confirmed live: a real "ollama-request-timeout" line on the dev machine
// running this suite added a genuinely second anomaly the fixtures below never
// accounted for. Point HOME at an empty temp dir so os.homedir() resolves to a directory
// with no real log files, matching how checkPipelineHealth's OWN tests inject an empty
// logDir directly.
function withIsolatedHome(fn) {
  const prevHome = process.env.HOME;
  process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'health-audit-fake-home-'));
  // tailLogErrorSignatures treats a MISSING logDir as its own anomaly ("unreadable:
  // ENOENT"), not a silent empty result -- create it (empty) so the isolated home looks
  // like a real, readable, log-free machine instead of manufacturing a different anomaly.
  fs.mkdirSync(path.join(process.env.HOME, '.local', 'state', 'agent-manager', 'logs'), { recursive: true });
  try {
    return fn();
  } finally {
    process.env.HOME = prevHome;
  }
}

test('nextPipelineHealthAuditTask does not re-file across separate hourly checks when a pending task already covers the same anomaly type', () => withIsolatedHome(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-audit-cross-hour-dedup-'));
  fs.mkdirSync(path.join(dir, 'queue', 'pending'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'queue', 'done'), { recursive: true });
  // A prior hour's real THROUGHPUT_STALL task, still sitting unresolved in pending/ --
  // same anomaly TYPE, different (older) pending-count number.
  fs.writeFileSync(path.join(dir, 'queue', 'pending', 'pipeline-health-audit-OLD.json'), JSON.stringify({
    id: 'pipeline-health-audit-OLD',
    source: 'pipeline_health_audit',
    promptContext: { anomalies: ['Zero tasks completed in the last hour despite 73 pending -- throughput has stalled.'] },
  }));
  // 6 more pending items (the OLD audit task itself plus 5 filler) so pending > 5 and the
  // SAME anomaly type genuinely still fires this check.
  for (let i = 0; i < 6; i++) {
    fs.writeFileSync(path.join(dir, 'queue', 'pending', `t${i}.json`), JSON.stringify({ id: `t${i}` }));
  }
  const { markChecked } = require('./pipeline-health-audit.js');
  markChecked(path.join(dir, 'instances'), new Date(Date.now() - 2 * 60 * 60 * 1000)); // >1h ago -- isDue() is genuinely true
  const { nextPipelineHealthAuditTask } = freshTaskSources(dir);

  // The daemon-count check reads the REAL process list; stub `ps` with one healthy process per
  // expected daemon so this test doesn't depend on what happens to be running on the machine.
  const cp = require('child_process');
  const realExec = cp.execFileSync;
  const lines = [
    ...require('./lanes.js').getLanes().map((l, i) => `${100 + i} 1 bash scripts/local-worker.sh ${l.id}`),
    '200 1 bash scripts/queue-watcher.sh watchdog',
    '201 1 bash scripts/review-runner.sh reviewer',
  ];
  cp.execFileSync = (cmd, args, opts) => (cmd === 'ps' ? lines.join('\n') : realExec(cmd, args, opts));
  try {
    assert.equal(nextPipelineHealthAuditTask(), null, 'a still-persisting THROUGHPUT_STALL must not file a second task while the first is still pending');
  } finally {
    cp.execFileSync = realExec;
  }
}));

test('nextPipelineHealthAuditTask DOES file when the anomaly type is genuinely new, even with an unrelated pending audit task present', () => withIsolatedHome(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-audit-cross-hour-newtype-'));
  fs.mkdirSync(path.join(dir, 'queue', 'pending'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'queue', 'done'), { recursive: true });
  // An existing pending audit task about a COMPLETELY different anomaly (a daemon-count
  // finding, not a throughput stall) -- must not suppress a genuinely new report.
  fs.writeFileSync(path.join(dir, 'queue', 'pending', 'pipeline-health-audit-OLD.json'), JSON.stringify({
    id: 'pipeline-health-audit-OLD',
    source: 'pipeline_health_audit',
    promptContext: { anomalies: ['worker-1: 2 processes running simultaneously (pids 1, 2) -- should only ever be one'] },
  }));
  for (let i = 0; i < 6; i++) {
    fs.writeFileSync(path.join(dir, 'queue', 'pending', `t${i}.json`), JSON.stringify({ id: `t${i}` }));
  }
  const { markChecked } = require('./pipeline-health-audit.js');
  markChecked(path.join(dir, 'instances'), new Date(Date.now() - 2 * 60 * 60 * 1000));
  const { nextPipelineHealthAuditTask } = freshTaskSources(dir);

  const result = nextPipelineHealthAuditTask();
  assert.notEqual(result, null, 'a genuinely different anomaly type (throughput stall) must still be reported');
  assert.match(result.title, /throughput has stalled/i);
}));

// nextUiVisibilityAuditTask (2026-08-24, Grimmethy: "How do we look for functions and
// code that should have a display in the ui?") -- ui-visibility-audit.js's own test file
// covers the actual detection logic in isolation; this just proves the due-gating wiring
// works through the real task-sources.js registration, same shape as the
// nextPipelineHealthAuditTask wiring test right above.
test('nextUiVisibilityAuditTask returns null (does nothing) when the hourly check is not due yet', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-visibility-wiring-test-'));
  const { nextUiVisibilityAuditTask } = freshTaskSources(dir);
  const { markChecked } = require('./ui-visibility-audit.js');
  markChecked(path.join(dir, 'instances'), new Date());

  assert.equal(nextUiVisibilityAuditTask(), null);
});

test('nextUiVisibilityAuditTask returns null and does not throw when app.py does not exist in this fixture repo', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-visibility-wiring-test-'));
  const { nextUiVisibilityAuditTask } = freshTaskSources(dir);
  assert.equal(nextUiVisibilityAuditTask(), null);
});

// --- product_spec mode selection (2026-08-30: greenfield vs brownfield) ----------------

const { execFileSync } = require('child_process');

function writeSpecRequest(dir, body) {
  const rdir = path.join(dir, 'queue', 'product-spec-requests');
  fs.mkdirSync(rdir, { recursive: true });
  fs.writeFileSync(path.join(rdir, `${body.id}.json`), JSON.stringify(body));
}

function gitInitWithFiles(dir, files) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

test('product_spec: explicit mode:"brownfield" routes to the OUTLINE lane (product_spec_outline), not the greenfield lane, and carries no reasoningTier', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'product-spec-mode-test-'));
  writeSpecRequest(dir, { id: 'bootstrap-1', requestText: 'seed the spec', mode: 'brownfield' });
  const { nextProductSpecTask, nextProductSpecOutlineTask } = freshTaskSources(dir);

  assert.equal(nextProductSpecTask(), null, 'greenfield lane must not claim a brownfield request');

  const task = nextProductSpecOutlineTask();
  assert.equal(task.source, 'product_spec_outline');
  assert.equal(task.id, 'product-spec-outline-bootstrap-1');
  assert.equal(task.promptContext.specMode, 'brownfield');
  assert.equal(task.reasoningTier, undefined, 'the redesigned brownfield lane runs on the local model -- no high tier');
});

test('product_spec: explicit mode:"greenfield" wins even with many source files, stays on the greenfield lane, reasoningTier unset', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'product-spec-mode-test-'));
  gitInitWithFiles(dir, { 'a.py': '1', 'b.py': '2', 'c.js': '3' });
  writeSpecRequest(dir, { id: 'bootstrap-1', requestText: 'seed the spec', mode: 'greenfield' });
  const { nextProductSpecTask, nextProductSpecOutlineTask } = freshTaskSources(dir);
  const task = nextProductSpecTask();
  assert.equal(task.source, 'product_spec');
  assert.equal(task.promptContext.specMode, 'greenfield');
  assert.equal(task.reasoningTier, undefined);
  assert.equal(nextProductSpecOutlineTask(), null, 'outline lane must not claim a greenfield request');
});

test('product_spec: no mode + a git repo with a committed source file -> auto brownfield -> outline lane', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'product-spec-mode-test-'));
  gitInitWithFiles(dir, { 'server/app.py': 'print(1)\n', 'README.md': '# x\n' });
  writeSpecRequest(dir, { id: 'bootstrap-1', requestText: 'seed the spec' });
  const { nextProductSpecTask, nextProductSpecOutlineTask } = freshTaskSources(dir);
  assert.equal(nextProductSpecTask(), null);
  assert.equal(nextProductSpecOutlineTask().promptContext.specMode, 'brownfield');
});

test('product_spec: no mode + a git repo with only a README -> auto greenfield', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'product-spec-mode-test-'));
  gitInitWithFiles(dir, { 'README.md': '# concept\n', 'notes.txt': 'ideas\n' });
  writeSpecRequest(dir, { id: 'bootstrap-1', requestText: 'seed the spec' });
  const { nextProductSpecTask } = freshTaskSources(dir);
  const task = nextProductSpecTask();
  assert.equal(task.promptContext.specMode, 'greenfield');
  assert.equal(task.reasoningTier, undefined);
});

test('product_spec: no mode + repoRoot is not a git repo -> greenfield, no throw', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'product-spec-mode-test-'));
  fs.writeFileSync(path.join(dir, 'x.py'), '1'); // present but untracked / no git
  writeSpecRequest(dir, { id: 'bootstrap-1', requestText: 'seed the spec' });
  const { nextProductSpecTask } = freshTaskSources(dir);
  assert.equal(nextProductSpecTask().promptContext.specMode, 'greenfield');
});

test('product_spec: no mode + a git repo with NO commits -> greenfield', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'product-spec-mode-test-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'a.py'), '1'); // staged-able but never committed
  writeSpecRequest(dir, { id: 'bootstrap-1', requestText: 'seed the spec' });
  const { nextProductSpecTask } = freshTaskSources(dir);
  assert.equal(nextProductSpecTask().promptContext.specMode, 'greenfield');
});

// --- feeder alreadyPending: count only claimable pending work (HUB0804 2/4) -------------
// Drives the real feeder CLI (task-sources.js main block) in a child process so the node
// branch and the wok branch both run exactly as production runs them. Pending files are
// written into a temp pipeline dir; HOME points at an empty dir so no real logs or lanes leak in.
function runFeederCli(dir, nodeId) {
  const { spawnSync } = require('child_process');
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'feeder-fake-home-'));
  const env = {
    ...process.env,
    HOME: fakeHome,
    AGENT_MANAGER_REPO_ROOT: dir,
    AGENT_MANAGER_PIPELINE_DIR: dir,
  };
  if (nodeId === undefined) delete env.AGENT_MANAGER_NODE_ID; else env.AGENT_MANAGER_NODE_ID = nodeId;
  delete env.AGENT_MANAGER_BRAIN_DUMP_PATH; // isolate the feeder from any inherited brain-dump file
  const res = spawnSync(process.execPath, [path.join(__dirname, 'task-sources.js')], { env, encoding: 'utf8', cwd: dir, timeout: 60000 });
  return { stdout: res.stdout || '', stderr: res.stderr || '', status: res.status };
}

function writePendingTask(dir, name, body) {
  const pdir = path.join(dir, 'queue', 'pending');
  fs.mkdirSync(pdir, { recursive: true });
  const content = typeof body === 'string' ? body : JSON.stringify(body);
  fs.writeFileSync(path.join(pdir, `${name}.json`), content);
}

test('feeder node branch: a pending file leased to another node is logged as unclaimable and does not block generation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feeder-unclaimable-test-'));
  writePendingTask(dir, 'elsewhere-1', { id: 'elsewhere-1', source: 'deep_dive', leasedTo: 'some-other-node' });
  const out = runFeederCli(dir, 'nodeA');
  assert.match(out.stdout + out.stderr, /pending: ignoring 1 unclaimable file\(s\) for node nodeA: elsewhere-1\.json/);
  assert.doesNotMatch(out.stdout, /pending\/ already has work queued/, 'an unclaimable pending file must not count as blocking');
});

test('feeder node branch: an unparseable pending file still counts as blocking', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feeder-unparseable-test-'));
  writePendingTask(dir, 'broken-1', '{not valid json');
  const out = runFeederCli(dir, 'nodeA');
  assert.doesNotMatch(out.stdout + out.stderr, /ignoring \d+ unclaimable file/, 'an unparseable file must not be logged as unclaimable');
  assert.match(out.stdout, /pending\/ already has work queued/, 'an unparseable file must still block generation');
});

test('feeder node branch: the unclaimable log line caps names at 5 and reports the remainder as (+K more)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feeder-name-cap-test-'));
  for (let i = 1; i <= 7; i++) {
    writePendingTask(dir, `elsewhere-${i}`, { id: `elsewhere-${i}`, source: 'deep_dive', leasedTo: 'some-other-node' });
  }
  const out = runFeederCli(dir, 'nodeA');
  assert.match(out.stdout + out.stderr, /pending: ignoring 7 unclaimable file\(s\) for node nodeA: .*\(\+2 more\)/);
  const line = (out.stdout + out.stderr).split('\n').find((l) => l.startsWith('pending: ignoring 7'));
  assert.ok(line, 'the log line must be emitted');
  assert.equal(line.split(', ').length, 5, 'at most 5 names are listed');
});

test('feeder wok branch (no node id): an unclaimable-looking pending file never prints the unclaimable line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feeder-wok-test-'));
  writePendingTask(dir, 'elsewhere-1', { id: 'elsewhere-1', source: 'deep_dive', leasedTo: 'some-other-node' });
  const out = runFeederCli(dir, undefined);
  assert.doesNotMatch(out.stdout + out.stderr, /ignoring \d+ unclaimable file/, 'the wok branch must not print the node-only line');
});

// --- adhoc no-changes-needed review guidance (2026-08-30) -----------------------------
test('adhoc reviewGuidance/reviewCompletenessQuestion have a dedicated no-changes-needed (coverage-check) branch', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adhoc-nc-guidance-'));
  freshTaskSources(dir);
  const { getRegisteredSource } = require('./task-source-registry.js');
  const adhoc = getRegisteredSource('adhoc');

  const nc = adhoc.reviewGuidance({ adhocResolution: 'no-changes-needed' });
  assert.match(nc, /COVERAGE check/);
  assert.match(nc, /EXTENSION/);
  assert.match(nc, /RELATED-BUT-DIFFERENT surface/);

  const ncq = adhoc.reviewCompletenessQuestion({ adhocResolution: 'no-changes-needed' });
  assert.match(ncq, /EVERY concrete object/);

  // other resolutions are unchanged
  assert.match(adhoc.reviewGuidance({ adhocResolution: 'implemented' }), /real `git diff` shown/);
  assert.equal(adhoc.reviewCompletenessQuestion({ adhocResolution: 'implemented' }), null);
  assert.match(adhoc.reviewGuidance({ adhocResolution: 'decompose' }), /DECOMPOSE/);
});

// 2026-09-12, root-caused live from the single biggest sub-pattern in a 31-task
// pipeline_debrief blocked cluster: the drafting prompt explicitly permits omitting the
// NOW WHAT Files: line and recommending in prose when AVAILABLE FILES is empty or none
// fit, but the review guidance's reject list never carried that same exception -- real
// drafts that correctly followed the drafting instruction got rejected anyway for "no
// real file cited."
test('pipeline_debrief reviewGuidance/reviewCompletenessQuestion do NOT require a NOW WHAT file citation when AVAILABLE FILES was empty or none fit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-debrief-guidance-'));
  freshTaskSources(dir);
  const { getRegisteredSource } = require('./task-source-registry.js');
  const debrief = getRegisteredSource('pipeline_debrief');

  assert.match(debrief.reviewGuidance, /empty.*omitting the Files: line.*CORRECT|CORRECT, REQUIRED behavior/i);
  assert.match(debrief.reviewGuidance, /only reject if a real, relevant file WAS available/i);
  assert.match(debrief.reviewCompletenessQuestion, /omitting the Files: line in prose is correct and complete/i);

  // The reject condition for a real, invented/skipped file citation must still stand --
  // this is a narrowed exception, not a removal of the requirement.
  assert.match(debrief.reviewGuidance, /invents a file\/symbol not in the evidence/);
});

// 2026-09-18 (brain-dump bd-1789602083513, "unifying pattern, 3rd confirmed instance"):
// same shape as the pipeline_debrief fix just above -- pipeline_forensics' own drafting
// instructions (prompts.js) explicitly tell the model to say "0 winners, cannot contrast"
// when the evidence genuinely has no successful sibling tasks, but the review guidance's
// reject list never carried a matching exception -- a draft that correctly reported "0
// contrast winner task(s)" got rejected for "failing the mandatory requirement to
// contrast," identical in shape to the debrief NOW-WHAT-citation false rejection.
test('pipeline_forensics reviewGuidance does NOT require a real contrast when the evidence shows ZERO winner tasks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-forensics-guidance-'));
  freshTaskSources(dir);
  const { getRegisteredSource } = require('./task-source-registry.js');
  const forensics = getRegisteredSource('pipeline_forensics');

  assert.match(forensics.reviewGuidance, /ZERO winner tasks available to contrast against/i);
  assert.match(forensics.reviewGuidance, /CORRECT, REQUIRED behavior/i);
  assert.match(forensics.reviewGuidance, /do NOT reject a draft for failing to contrast against winners that do not exist/i);

  // The reject condition for a genuinely fabricated divergence, or a root cause asserted
  // with winners actually available but not used, must still stand.
  assert.match(forensics.reviewGuidance, /fabricates a divergence the evidence cannot support/i);
  assert.match(forensics.reviewGuidance, /no counterfactual and no contrast when winner tasks WERE actually available/i);
});

test('product_spec_section: consumes the outline doc top-to-bottom, one Strong AC at a time, with the spec doc path and fetched code attached', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'product-spec-section-test-'));
  fs.mkdirSync(path.join(dir, 'server'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'server', 'app.py'), 'def generate():\n    return 1\n');
  fs.mkdirSync(path.join(dir, 'Docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Docs', 'PRODUCT_SPEC_OUTLINE.md'), [
    '# Product Spec Outline',
    '',
    '### AC-1 · Data Model',
    'Strength: Strong',
    'Files: server/app.py',
    '',
    'Problem:',
    'The entities the generate endpoint operates on.',
    'Solution:',
    'Document the fields and their types from server/app.py.',
    'Benefits:',
    'A later build task can rely on the shape.',
    '',
  ].join('\n'));

  const { nextProductSpecSectionTask } = freshTaskSources(dir);
  const task = nextProductSpecSectionTask();
  assert.equal(task.source, 'product_spec_section');
  assert.equal(task.id, 'product-spec-section-ac-1');
  assert.equal(task.promptContext.candidateId, 'AC-1');
  assert.equal(task.promptContext.title, 'Data Model');
  assert.equal(task.promptContext.specRelPath, path.join('Docs', 'PRODUCT_SPEC.md'));
  assert.ok(task.promptContext.fetchedFiles.some((f) => f.path === 'server/app.py' && f.content.includes('def generate')));
});

// --- derived findings are HELD while an overlapping open task exists (2026-09-21, PF; see derived-gate.js) -----------------------------------
function writeDerivedFixture(dir, id, rawText, extra = {}) {
  const derivedDir = path.join(dir, 'queue', 'derived');
  fs.mkdirSync(derivedDir, { recursive: true });
  fs.writeFileSync(path.join(derivedDir, `${id}.json`), JSON.stringify({
    id, title: id, source: 'derived_task', domain: 'adhoc', createdAt: new Date().toISOString(), promptContext: { rawText }, ...extra,
  }));
}

test('nextDerivedTask skips past a derived finding held by an open overlapping task and takes the next one (the lane is never blocked)', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'queue', 'adhoc'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'adhoc', 'hub-child.json'), JSON.stringify({ id: 'hub-child', source: 'manual', domain: 'adhoc', createdAt: '2026-09-21T00:00:00.000Z', promptContext: { rawText: 'Edit src/components/PropertyAerialView.tsx' } }));
  writeDerivedFixture(dir, 'held-finding', 'tile math is duplicated in src/components/PropertyAerialView.tsx');
  writeDerivedFixture(dir, 'free-finding', 'a stale comment in docker-compose.yml');
  const { nextDerivedTask } = freshTaskSources(dir);
  const task = nextDerivedTask();
  assert.ok(task, 'the lane still gets work');
  assert.equal(task.id, 'free-finding');
});

test('nextDerivedTask releases the held finding once the overlapping task is gone', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'queue', 'adhoc'), { recursive: true });
  const blockerPath = path.join(dir, 'queue', 'adhoc', 'hub-child.json');
  fs.writeFileSync(blockerPath, JSON.stringify({ id: 'hub-child', source: 'manual', domain: 'adhoc', createdAt: '2026-09-21T00:00:00.000Z', promptContext: { rawText: 'Edit src/components/PropertyAerialView.tsx' } }));
  writeDerivedFixture(dir, 'held-finding', 'tile math is duplicated in src/components/PropertyAerialView.tsx');
  let { nextDerivedTask } = freshTaskSources(dir);
  assert.equal(nextDerivedTask(), null, 'held while the open task names the same file');
  fs.unlinkSync(blockerPath);
  ({ nextDerivedTask } = freshTaskSources(dir));
  assert.equal(nextDerivedTask().id, 'held-finding');
});

test('the hold applies to the derived source only: an adhoc task is never held by an overlapping one', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'queue', 'adhoc'), { recursive: true });
  for (const [id, at] of [['first', '2026-09-21T00:00:00.000Z'], ['second', '2026-09-21T01:00:00.000Z']]) {
    fs.writeFileSync(path.join(dir, 'queue', 'adhoc', `${id}.json`), JSON.stringify({ id, source: 'manual', domain: 'adhoc', createdAt: at, promptContext: { rawText: 'Edit src/App.tsx' } }));
  }
  const { nextAdhocTask } = freshTaskSources(dir);
  assert.ok(nextAdhocTask(), 'overlapping adhoc tasks still run');
});

// capability_debrief (2026-10-17, design note section 5a) -------------------------------

function writeCapabilityLedger(dir, rows) {
  const { logPipelineEvent } = require('./pipeline-history.js');
  for (const r of rows) logPipelineEvent(dir, 'attempt', r);
}

const CAP_SMALL = { source: 'change_review', model: 'qwen3-vl:8b-instruct', tier: 8, lane: 'worker-rx580', numCtx: 16384, wallMs: 300000, reason: 'Ollama request timed out after 300000ms' };
const CAP_BIG = { source: 'change_review', model: 'qwen3.8:27b', tier: 27, lane: 'worker-3090', outcome: 'ok', wallMs: 90000 };

test('nextCapabilityDebriefTask: null with no failure cluster; one deterministic task per cluster once 3 small-lane failures sit beside a larger tier', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-capdebrief-test-'));
  let { nextCapabilityDebriefTask } = freshTaskSources(dir);
  assert.equal(nextCapabilityDebriefTask(), null);

  writeCapabilityLedger(dir, [{ ...CAP_SMALL, taskId: 'a1', outcome: 'timeout' }, { ...CAP_SMALL, taskId: 'a2', outcome: 'timeout' }, CAP_BIG]);
  ({ nextCapabilityDebriefTask } = freshTaskSources(dir));
  assert.equal(nextCapabilityDebriefTask(), null, 'two failures is below the cluster threshold');

  writeCapabilityLedger(dir, [{ ...CAP_SMALL, taskId: 'a3', outcome: 'timeout' }]);
  ({ nextCapabilityDebriefTask } = freshTaskSources(dir));
  const task = nextCapabilityDebriefTask();
  assert.ok(task);
  assert.equal(task.source, 'capability_debrief');
  assert.match(task.id, /^capability-debrief-[0-9a-f]{12}$/);
  assert.equal(task.promptContext.clusterSource, 'change_review');
  assert.ok(task.promptContext.evidenceText.includes('CAPABILITY DEBRIEF BUNDLE'));
  assert.equal(nextCapabilityDebriefTask().id, task.id, 'same id on a second call: two workers must collide on it');
});

test('nextCapabilityDebriefTask: a debriefed cluster is not offered again, and a cluster on a degraded lane is skipped as a hardware suspect', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-capdebrief2-test-'));
  const rows = ['a1', 'a2', 'a3'].map((taskId) => ({ ...CAP_SMALL, taskId, outcome: 'timeout' }));
  writeCapabilityLedger(dir, [...rows, CAP_BIG]);
  const { nextCapabilityDebriefTask } = freshTaskSources(dir);
  const task = nextCapabilityDebriefTask();
  assert.ok(task);
  const { markDebriefedByKey } = require('./capability-debrief-bundle.js');
  markDebriefedByKey(path.join(dir, 'instances'), task.promptContext.clusterKey, { verdict: 'queued' });
  assert.equal(nextCapabilityDebriefTask(), null);

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-capdebrief3-test-'));
  writeCapabilityLedger(dir2, [...rows, CAP_BIG]);
  const now = Date.now();
  const sample = (tps, ago) => ({ at: new Date(now - ago).toISOString(), ok: true, tps, totalMs: 1, error: null });
  fs.mkdirSync(path.join(dir2, 'instances'), { recursive: true });
  fs.writeFileSync(path.join(dir2, 'instances', 'lane-health.worker-rx580.json'), JSON.stringify({ samples: [sample(26, 9e5), sample(27, 8e5), sample(25, 7e5), sample(0.6, 1e3)] }));
  const fresh = freshTaskSources(dir2);
  assert.equal(fresh.nextCapabilityDebriefTask(), null);
});

test('capability_debrief is registered as a core, advisory-prose source at priority 96 that probing must never offer to a small lane', () => {
  freshTaskSources(fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-capdebrief4-test-')));
  const reg = require('./task-source-registry.js').getRegisteredSource('capability_debrief');
  assert.equal(reg.priority, 96);
  assert.equal(reg.scope, 'core');
  assert.equal(reg.advisoryProse, true);
  assert.equal(reg.probe, false);
  assert.equal(typeof reg.apply, 'function');
});

// 2026-10-18: an entry whose work already exists as a task is linked to it, not sorted again (brain-dump-existing-work.js).
test('nextBrainDumpSortTask links an entry whose work already exists, keeps a concurrent edit, and returns the next entry', () => {
  const dir = makeBrainDumpFixtureRepo();
  const entries = [
    { id: 'bd-done-work', serial: 1903, rawText: 'already carried by hand', status: 'captured', capturedAt: '2026-10-18T03:00:00.000Z' },
    { id: 'bd-fresh', serial: 1904, rawText: 'not started', status: 'captured', capturedAt: '2026-10-18T03:00:00.000Z' },
  ];
  fs.writeFileSync(process.env.AGENT_MANAGER_BRAIN_DUMP_PATH, JSON.stringify({ entries }));
  fs.mkdirSync(path.join(dir, 'queue', 'done'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'done', 'adhoc-carried-1.json'), JSON.stringify({ id: 'adhoc-carried-1', promptContext: { raisedFrom: 'brain-dump-1903' } }));
  const { nextBrainDumpSortTask } = freshTaskSources(dir);

  // A dashboard capture lands between the generator's read and its write: the write must keep it.
  const realRead = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function patched(p, ...rest) {
    const out = realRead.call(fs, p, ...rest);
    if (p === process.env.AGENT_MANAGER_BRAIN_DUMP_PATH && ++reads === 1) {
      const d = JSON.parse(String(out));
      d.entries.push({ id: 'bd-new-capture', rawText: 'captured meanwhile', status: 'captured' });
      fs.writeFileSync(p, JSON.stringify(d));
    }
    return out;
  };
  let task;
  try { task = nextBrainDumpSortTask(); } finally { fs.readFileSync = realRead; }

  assert.equal(task.id, 'brain-dump-sort-bd-fresh', 'the entry with existing work is skipped');
  const saved = JSON.parse(fs.readFileSync(process.env.AGENT_MANAGER_BRAIN_DUMP_PATH, 'utf8')).entries;
  const linked = saved.find((e) => e.id === 'bd-done-work');
  assert.equal(linked.status, 'actioned');
  assert.equal(linked.queuedTaskId, 'adhoc-carried-1');
  assert.equal(linked.linkedExistingWork.how, 'raisedFrom');
  assert.equal(linked.linkedExistingWork.by, 'generator');
  assert.equal(saved.find((e) => e.id === 'bd-fresh').status, 'captured');
  assert.ok(saved.find((e) => e.id === 'bd-new-capture'), 'the concurrent capture survived the link write');
  const hist = fs.readFileSync(path.join(dir, 'instances', 'pipeline-history.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    .filter((e) => e.type === 'brain-dump-existing-work');
  assert.equal(hist.length, 1);
  assert.equal(hist[0].entryId, 'bd-done-work');
  assert.equal(hist[0].taskId, 'adhoc-carried-1');
});

// --- nextDeepDiveTask: a community that already has a task must not cost any file reads (2026-10-22) --------
// Measured on the live agent-manager queue: the generation tick every lane runs between tasks took 71-77 s (45 s in this function) because each of
// ~2,000 onboarded communities re-parsed the repo's graph JSON and read its source files BEFORE the "already has a task" check. These pin the
// cheap exact skip, the once-per-project graph parse, and every behaviour the old loop had around it (slices, the stale-counter reset, no-node
// communities), so the speed-up cannot change which task is emitted.

// One onboarded fake clone for THIS project. spec.communities: [{ id, files, consumedSlices?, task?: 'unsliced' | 's<N>' }]. A file's degree is its
// index + 1, so the highest-index file ranks first.
function deepDiveWorld(communities, { slug = 'lead-repo' } = {}) {
  const dir = makeDeepDiveFixtureRepo();
  fs.writeFileSync(process.env.AGENT_MANAGER_PROJECT_SEARCH_INDEX_PATH, fixtureIndexMd([]));
  const clone = path.join(dir, 'clones', slug);
  fs.mkdirSync(clone, { recursive: true });
  const nodes = [];
  const links = [];
  for (const c of communities) {
    for (let k = 0; k < c.files; k += 1) {
      const file = `c${c.id}_f${k}.js`;
      fs.writeFileSync(path.join(clone, file), `// community ${c.id} file ${k}\n` + 'x'.repeat(100));
      nodes.push({ id: `${c.id}:${k}`, community: c.id, source_file: file });
      for (let d = 0; d <= k; d += 1) links.push({ source: `${c.id}:${k}`, target: `sink-${c.id}-${k}-${d}` });
    }
    if (c.task) {
      const id = c.task === 'unsliced' ? `deep-dive-${slug}-${c.id}` : `deep-dive-${slug}-${c.id}-${c.task}`;
      fs.mkdirSync(path.join(dir, 'queue', 'done'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'queue', 'done', `${id}.json`), '{}');
    }
  }
  fs.writeFileSync(path.join(clone, '.deep-dive-graph.json'), JSON.stringify({ nodes, links }));
  const coverage = {
    projects: {
      [slug]: {
        sourceUrl: `https://github.com/x/${slug}`,
        clonePath: clone,
        relevantToProject: path.basename(dir),
        communities: communities.map((c) => ({ id: c.id, name: `community ${c.id}`, lastReviewedAt: null, ...(c.consumedSlices ? { consumedSlices: c.consumedSlices } : {}) })),
      },
    },
  };
  fs.writeFileSync(process.env.AGENT_MANAGER_DEEP_DIVE_COVERAGE_PATH, JSON.stringify(coverage, null, 2));
  return { dir, clone, readCoverage: () => JSON.parse(fs.readFileSync(process.env.AGENT_MANAGER_DEEP_DIVE_COVERAGE_PATH, 'utf8')) };
}

// Runs fn with fs.readFileSync counting reads of the graph file and of source files inside the clone.
function countReads(clone, fn) {
  const real = fs.readFileSync;
  const reads = { graph: 0, source: 0 };
  fs.readFileSync = function patched(p, ...rest) {
    const s = String(p);
    if (s.endsWith('.deep-dive-graph.json')) reads.graph += 1;
    else if (s.startsWith(clone) && s.endsWith('.js')) reads.source += 1;
    return real.call(this, p, ...rest);
  };
  try { return { result: fn(), reads }; } finally { fs.readFileSync = real; }
}

test('deep_dive emits the one community without a task and reads the graph once and only that community\'s files', () => {
  const comms = [];
  for (let id = 0; id < 40; id += 1) comms.push({ id, files: 3, task: id === 17 ? undefined : 'unsliced' });
  const w = deepDiveWorld(comms);
  const { nextDeepDiveTask } = freshTaskSources(w.dir);
  const { result, reads } = countReads(w.clone, () => nextDeepDiveTask());
  assert.ok(result, 'the one community without a task must be emitted');
  assert.equal(result.id, 'deep-dive-lead-repo-17');
  assert.deepEqual(result.promptContext.files.map((f) => f.path), ['c17_f2.js', 'c17_f1.js', 'c17_f0.js'], 'highest-degree file first, as before');
  assert.equal(reads.graph, 1, 'one parse of the project graph per call, not one per community');
  assert.equal(reads.source, 3, 'source files are read only for the community that emits');
});

test('deep_dive with every community already tasked returns null and reads no source file at all', () => {
  const w = deepDiveWorld(Array.from({ length: 60 }, (_, id) => ({ id, files: 4, task: 'unsliced' })));
  const { nextDeepDiveTask } = freshTaskSources(w.dir);
  const { result, reads } = countReads(w.clone, () => nextDeepDiveTask());
  assert.equal(result, null);
  assert.equal(reads.source, 0);
  assert.equal(reads.graph, 1);
});

test('deep_dive still slices a community over the cap: s0 first (coverage advanced), then s1 once s0 has a task', () => {
  const w = deepDiveWorld([{ id: 5, files: 13 }]);
  const { nextDeepDiveTask } = freshTaskSources(w.dir);
  const first = nextDeepDiveTask();
  assert.equal(first.id, 'deep-dive-lead-repo-5-s0');
  assert.equal(first.promptContext.files.length, 12);
  assert.equal(w.readCoverage().projects['lead-repo'].communities[0].consumedSlices, 1);
  fs.mkdirSync(path.join(w.dir, 'queue', 'done'), { recursive: true });
  fs.writeFileSync(path.join(w.dir, 'queue', 'done', 'deep-dive-lead-repo-5-s0.json'), '{}');
  const second = freshTaskSources(w.dir).nextDeepDiveTask();
  assert.equal(second.id, 'deep-dive-lead-repo-5-s1');
  assert.deepEqual(second.promptContext.files.map((f) => f.path), ['c5_f0.js']);
});

test('deep_dive: a community that grew past the cap after its unsliced task finished is NOT skipped by the cheap check', () => {
  // 13 ranked files > 12, an unsliced task exists, no slice counter: the old loop emitted s0, so must this one.
  const w = deepDiveWorld([{ id: 9, files: 13, task: 'unsliced' }]);
  const t = freshTaskSources(w.dir).nextDeepDiveTask();
  assert.ok(t, 'a grown community must still emit');
  assert.equal(t.id, 'deep-dive-lead-repo-9-s0');
});

test('deep_dive: a stale slice counter on a now-small community is still reset and saved (the cheap skip must not bypass it)', () => {
  const w = deepDiveWorld([{ id: 3, files: 4, consumedSlices: 2, task: 'unsliced' }]);
  assert.equal(freshTaskSources(w.dir).nextDeepDiveTask(), null);
  assert.ok(!w.readCoverage().projects['lead-repo'].communities[0].consumedSlices, 'consumedSlices must be reset to 0 exactly as before');
});

test('deep_dive: a community with no graph nodes is skipped and the next one still emits', () => {
  const w = deepDiveWorld([{ id: 1, files: 0 }, { id: 2, files: 2 }]);
  const t = freshTaskSources(w.dir).nextDeepDiveTask();
  assert.equal(t.id, 'deep-dive-lead-repo-2');
});

test('deep_dive: a community exactly at the cap with a finished task is skipped, one file over is not', () => {
  const at = deepDiveWorld([{ id: 1, files: 12, task: 'unsliced' }]);
  assert.equal(freshTaskSources(at.dir).nextDeepDiveTask(), null);
  const over = deepDiveWorld([{ id: 1, files: 13, task: 'unsliced' }]);
  assert.equal(freshTaskSources(over.dir).nextDeepDiveTask().id, 'deep-dive-lead-repo-1-s0');
});


// isDependencySatisfied: a fully built NESTED hub (2026-10-23, chat plugin HUB0003). Its record stays in queue/coordinating/ until the stacked branch merges, so it
// never reaches done/ and the dependents of "piece 1" waited for ever.
function writeCoordinatingFile(dir, id, content) {
  const d = path.join(dir, 'queue', 'coordinating'); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `${id}.json`), JSON.stringify(content));
}
const subHub = (statuses, stacked = { branch: 'agent/decompose-parent', seq: 1, total: 3 }) => ({
  id: 'sub-hub-1', stacked, subTasks: statuses.map((status, i) => ({ id: `p${i}`, status })),
});

test('nextAdhocTask: a dependency on a nested hub whose pieces are all built on the shared stacked branch is satisfied', () => {
  const dir = makeAdhocFixtureRepo();
  writeCoordinatingFile(dir, 'sub-hub-1', subHub(['pending-merge', 'pending-merge', 'merged']));
  writeAdhocFile(dir, 'dependent.json', { id: 'adhoc-dependent-1', title: 'x', dependsOn: ['sub-hub-1'] });
  const { nextAdhocTask } = freshTaskSources(dir);
  const task = nextAdhocTask();
  assert.ok(task, 'the sub-hub is built; its dependent must not wait for a merge of the whole branch');
  assert.equal(task.id, 'adhoc-dependent-1');
});

test('nextAdhocTask: a nested hub with an open or blocked piece, no pieces, no stacked branch, or no record still holds its dependent', () => {
  const cases = {
    'one piece in progress': subHub(['pending-merge', 'in-progress']),
    'one piece blocked': subHub(['pending-merge', 'blocked']),
    'no pieces': subHub([]),
    'no stacked branch': subHub(['pending-merge'], undefined),
  };
  for (const [label, rec] of Object.entries(cases)) {
    const dir = makeAdhocFixtureRepo();
    if (label === 'no stacked branch') delete rec.stacked;
    writeCoordinatingFile(dir, 'sub-hub-1', rec);
    writeAdhocFile(dir, 'dependent.json', { id: 'adhoc-dependent-1', title: 'x', dependsOn: ['sub-hub-1'] });
    const { nextAdhocTask } = freshTaskSources(dir);
    assert.equal(nextAdhocTask(), null, label);
  }
  const dir = makeAdhocFixtureRepo();
  writeAdhocFile(dir, 'dependent.json', { id: 'adhoc-dependent-1', title: 'x', dependsOn: ['no-such-record'] });
  assert.equal(freshTaskSources(dir).nextAdhocTask(), null, 'no record at all');
});

// prerequisiteHubs (hub-prerequisites.js, 2026-10-23): a piece that needs files only another open hub's unmerged branch has waits for that hub's MERGE.
test('nextAdhocTask holds a piece whose prerequisite hub is still coordinating, and claims it once that hub has left coordinating/', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'queue', 'coordinating'), { recursive: true });
  const hubFile = path.join(dir, 'queue', 'coordinating', 'adhoc-hub6.json');
  fs.writeFileSync(hubFile, JSON.stringify({ id: 'adhoc-hub6', hubLabel: 'HUB0006', subTasks: [] }));
  writeAdhocFile(dir, 'piece.json', { id: 'adhoc-piece-1', title: 'Needs accounts.py from HUB0006', createdAt: new Date().toISOString(), prerequisiteHubs: ['HUB0006'] });
  const { nextAdhocTask } = freshTaskSources(dir);
  assert.equal(nextAdhocTask(), null, 'held while HUB0006 is still open');
  fs.unlinkSync(hubFile);
  const task = freshTaskSources(dir).nextAdhocTask();
  assert.ok(task);
  assert.equal(task.id, 'adhoc-piece-1');
  assert.deepEqual(task.prerequisiteHubs, ['HUB0006'], 'the field survives the claim');
});

test('nextAdhocTask is unchanged for a task with no prerequisiteHubs even while hubs are open', () => {
  const dir = makeAdhocFixtureRepo();
  fs.mkdirSync(path.join(dir, 'queue', 'coordinating'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'coordinating', 'adhoc-hub6.json'), JSON.stringify({ id: 'adhoc-hub6', hubLabel: 'HUB0006', subTasks: [] }));
  writeAdhocFile(dir, 'plain.json', { id: 'adhoc-plain-1', title: 'Ordinary task' });
  const task = freshTaskSources(dir).nextAdhocTask();
  assert.equal(task && task.id, 'adhoc-plain-1');
});

// --- feature rank in the second claim path (FF-1/1d): nextAdhocTask must agree with pickClaimableTasks ---
function withRankMap(ranks, fn) {
  const instancesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-rank-'));
  if (ranks) fs.writeFileSync(path.join(instancesDir, 'feature-rank.json'), JSON.stringify({ ranks, receivedAt: new Date().toISOString(), count: Object.keys(ranks).length }));
  const prev = process.env.AGENT_MANAGER_INSTANCES_DIR;
  process.env.AGENT_MANAGER_INSTANCES_DIR = instancesDir;
  const featureRank = require('./feature-rank.js');
  featureRank._resetCache();
  try { return fn(); } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_INSTANCES_DIR; else process.env.AGENT_MANAGER_INSTANCES_DIR = prev;
    featureRank._resetCache();
  }
}
// Files are written oldest first, so "today's order" (mtime) is the order of the list.
function adhocRepoWith(tasks) {
  const dir = makeAdhocFixtureRepo();
  let t = Date.now() / 1000 - 1000;
  for (const task of tasks) {
    writeAdhocFile(dir, `${task.id}.json`, { title: task.id, promptContext: { rawText: 'x' }, createdAt: '2026-11-30T00:00:00.000Z', ...task });
    t += 10;
    fs.utimesSync(path.join(dir, 'queue', 'adhoc', `${task.id}.json`), t, t);
  }
  return dir;
}
const firstAdhoc = (dir) => { const task = freshTaskSources(dir).nextAdhocTask(); return task && task.id; };

test('nextAdhocTask: lower rank first, and a ranked task beats an older unranked one', () => {
  withRankMap({ 'feature-a': 10, 'feature-b': 1 }, () => {
    assert.equal(firstAdhoc(adhocRepoWith([{ id: 'old-unranked' }, { id: 'rank-10', featureSlug: 'feature-a' }, { id: 'rank-1', featureSlug: 'feature-b' }])), 'rank-1');
    assert.equal(firstAdhoc(adhocRepoWith([{ id: 'old-unranked' }, { id: 'rank-10', featureSlug: 'feature-a' }])), 'rank-10');
  });
});

test('nextAdhocTask: premium still beats rank 1, ranked or not', () => {
  withRankMap({ 'feature-b': 1 }, () => {
    assert.equal(firstAdhoc(adhocRepoWith([{ id: 'rank-1', featureSlug: 'feature-b' }, { id: 'premium-unranked', premiumPriority: true }])), 'premium-unranked');
  });
});

test('nextAdhocTask: a ranked adhoc file beats an unranked decompose child', () => {
  withRankMap({ 'feature-b': 1 }, () => {
    const tasks = [{ id: 'child-unranked', atomic: true }, { id: 'rank-1', featureSlug: 'feature-b' }];
    assert.equal(firstAdhoc(adhocRepoWith(tasks)), 'rank-1');
  });
  withRankMap(null, () => {
    assert.equal(firstAdhoc(adhocRepoWith([{ id: 'plain-older' }, { id: 'child-unranked', atomic: true }])), 'child-unranked', 'without a map the decompose child keeps its bump');
  });
});

test('nextAdhocTask: a missing map, or slugs the map does not list, give today\'s order', () => {
  const tasks = [{ id: 'older', featureSlug: 'feature-a' }, { id: 'newer', featureSlug: 'feature-b' }];
  withRankMap(null, () => { assert.equal(firstAdhoc(adhocRepoWith(tasks)), 'older'); });
  withRankMap({ 'something-else': 1 }, () => { assert.equal(firstAdhoc(adhocRepoWith(tasks)), 'older'); });
});

test('both claim paths pick the same first task for the same fixture', () => {
  const { pickClaimableTasks } = require('./next-claimable-task.js');
  const fixtures = [
    [{ id: 'old-unranked' }, { id: 'rank-10', featureSlug: 'feature-a' }, { id: 'rank-1', featureSlug: 'feature-b' }],
    [{ id: 'rank-1', featureSlug: 'feature-b' }, { id: 'premium-unranked', premiumPriority: true }],
    [{ id: 'older' }, { id: 'newer' }],
  ];
  withRankMap({ 'feature-a': 10, 'feature-b': 1 }, () => {
    for (const tasks of fixtures) {
      const viaAdhoc = firstAdhoc(adhocRepoWith(tasks));
      // The same records as pending files, with the same ages, for the other path.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-both-'));
      const pendingDir = path.join(dir, 'queue', 'pending');
      fs.mkdirSync(pendingDir, { recursive: true });
      let t = Date.now() / 1000 - 1000;
      for (const task of tasks) {
        const file = path.join(pendingDir, `${task.id}.json`);
        fs.writeFileSync(file, JSON.stringify({ title: task.id, source: 'manual', domain: 'default', ...task }));
        t += 10; fs.utimesSync(file, t, t);
      }
      const viaPending = pickClaimableTasks(pendingDir, 'worker-1', { graceMs: 0 })[0];
      assert.equal(viaPending, `${viaAdhoc}.json`, JSON.stringify(tasks.map((x) => x.id)));
    }
  });
});

test('both claim paths rank a hub piece by its hub\'s featureSlug (FF-1/1e): a piece of a ranked hub goes before an older ranked task of a lower feature', () => {
  const { pickClaimableTasks } = require('./next-claimable-task.js');
  withRankMap({ 'feature-top': 1, 'feature-low': 7 }, () => {
    const tasks = [{ id: 'older-low', featureSlug: 'feature-low' }, { id: 'piece-of-top', promptContext: { rawText: 'x', decomposedFrom: 'hub-top' } }];
    const hub = { id: 'hub-top', featureSlug: 'feature-top', subTasks: [{ id: 'piece-of-top', status: 'pending' }] };
    const adhocDir = adhocRepoWith(tasks);
    fs.mkdirSync(path.join(adhocDir, 'queue', 'coordinating'), { recursive: true });
    fs.writeFileSync(path.join(adhocDir, 'queue', 'coordinating', 'hub-top.json'), JSON.stringify(hub));
    assert.equal(firstAdhoc(adhocDir), 'piece-of-top');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-hubslug-'));
    const pendingDir = path.join(dir, 'queue', 'pending');
    fs.mkdirSync(pendingDir, { recursive: true });
    fs.mkdirSync(path.join(dir, 'queue', 'coordinating'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'queue', 'coordinating', 'hub-top.json'), JSON.stringify(hub));
    let t = Date.now() / 1000 - 1000;
    for (const task of tasks) { const file = path.join(pendingDir, `${task.id}.json`); fs.writeFileSync(file, JSON.stringify({ title: task.id, source: 'manual', domain: 'default', ...task })); t += 10; fs.utimesSync(file, t, t); }
    assert.equal(pickClaimableTasks(pendingDir, 'worker-1', { graceMs: 0 })[0], 'piece-of-top.json');
    // the same fixture with the hub record gone: the piece is unranked and the ranked task goes first, in both paths
    fs.rmSync(path.join(dir, 'queue', 'coordinating', 'hub-top.json'));
    fs.rmSync(path.join(adhocDir, 'queue', 'coordinating', 'hub-top.json'));
    assert.equal(pickClaimableTasks(pendingDir, 'worker-1', { graceMs: 0 })[0], 'older-low.json');
    assert.equal(firstAdhoc(adhocDir), 'older-low');
  });
});

// --- critical state in the second claim path: the same rule as pickClaimableTasks ---
test('nextAdhocTask: the critical task or feature goes before premium; with nothing critical premium is first as before', () => {
  withRankMap(null, () => {
    const dir = process.env.AGENT_MANAGER_INSTANCES_DIR;
    const critical = require('./critical-state.js');
    const tasks = [{ id: 'premium-old', premiumPriority: true }, { id: 'plain-critical' }, { id: 'feature-piece', featureSlug: 'feature-a' }];
    assert.equal(firstAdhoc(adhocRepoWith(tasks)), 'premium-old');
    critical.setCritical({ type: 'task', id: 'plain-critical', setBy: 'operator-ui' }, dir);
    assert.equal(firstAdhoc(adhocRepoWith(tasks)), 'plain-critical');
    for (const item of critical.readCriticalList(dir)) critical.clearCritical(dir, item.id);
    critical.setCritical({ type: 'feature', id: 'feature-a', setBy: 'operator-ui' }, dir);
    assert.equal(firstAdhoc(adhocRepoWith(tasks)), 'feature-piece');
    for (const item of critical.readCriticalList(dir)) critical.clearCritical(dir, item.id);
    assert.equal(firstAdhoc(adhocRepoWith(tasks)), 'premium-old');
  });
});

// FF-32: every listed critical item counts in this path, not only the first one.
test('nextAdhocTask: a task covered only by the second critical item goes before a non-critical premium task', () => {
  withRankMap(null, () => {
    const dir = process.env.AGENT_MANAGER_INSTANCES_DIR;
    const critical = require('./critical-state.js');
    const tasks = [{ id: 'premium-old', premiumPriority: true }, { id: 'plain-other' }, { id: 'second-critical' }];
    assert.equal(critical.setCritical({ type: 'task', id: 'not-queued-here', setBy: 'operator-ui' }, dir).ok, true);
    assert.equal(critical.setCritical({ type: 'task', id: 'second-critical', setBy: 'operator-ui' }, dir).ok, true);
    assert.equal(critical.readCriticalList(dir).length, 2);
    try {
      assert.equal(firstAdhoc(adhocRepoWith(tasks)), 'second-critical');
    } finally { for (const item of critical.readCriticalList(dir)) critical.clearCritical(dir, item.id); }
  });
});

test('nextAdhocTask: a task covered by the first critical item goes before one covered by the second, even a premium older one', () => {
  withRankMap(null, () => {
    const dir = process.env.AGENT_MANAGER_INSTANCES_DIR;
    const critical = require('./critical-state.js');
    const tasks = [{ id: 'x-second', premiumPriority: true }, { id: 'y-first' }];
    assert.equal(critical.setCritical({ type: 'task', id: 'y-first', setBy: 'operator-ui' }, dir).ok, true);
    assert.equal(critical.setCritical({ type: 'task', id: 'x-second', setBy: 'operator-ui' }, dir).ok, true);
    try {
      assert.equal(firstAdhoc(adhocRepoWith(tasks)), 'y-first');
    } finally { for (const item of critical.readCriticalList(dir)) critical.clearCritical(dir, item.id); }
  });
});

// --- findMergedReplacement and replacement-based dependency release -----------------------
// A merged adhoc-redo-* task whose raisedFrom or replaces field names a dependency releases
// that dependency for downstream tasks (2026-12-01, HUB1145: a redo task replacing a never-
// merged dependency must let dependents proceed).

test('findMergedReplacement: a merged adhoc-redo- with raisedFrom matching depId returns {replacementId, matchedBy: "raisedFrom"}', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-replacement-')) + '/';
  const { findMergedReplacement } = freshTaskSources(dir);
  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, 'adhoc-redo-x.json'), JSON.stringify({
    id: 'adhoc-redo-x',
    mergedAt: '2026-12-01T00:00:00.000Z',
    promptContext: { raisedFrom: 'replacement for agent/dep-to-release' },
  }));
  const result = findMergedReplacement(dir, 'dep-to-release');
  assert.ok(result);
  assert.equal(result.replacementId, 'adhoc-redo-x');
  assert.equal(result.matchedBy, 'raisedFrom');
});

test('findMergedReplacement: a merged adhoc-redo- with depId in replaces array returns {replacementId, matchedBy: "replaces"}', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-replacement-')) + '/';
  const { findMergedReplacement } = freshTaskSources(dir);
  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, 'adhoc-redo-y.json'), JSON.stringify({
    id: 'adhoc-redo-y',
    mergedAt: '2026-12-01T00:00:00.000Z',
    replaces: ['other-dep', 'dep-to-release', 'another'],
  }));
  const result = findMergedReplacement(dir, 'dep-to-release');
  assert.ok(result);
  assert.equal(result.replacementId, 'adhoc-redo-y');
  assert.equal(result.matchedBy, 'replaces');
});

test('findMergedReplacement: an unmerged adhoc-redo- does not release (no mergedAt)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-replacement-')) + '/';
  const { findMergedReplacement } = freshTaskSources(dir);
  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, 'adhoc-redo-z.json'), JSON.stringify({
    id: 'adhoc-redo-z',
    promptContext: { raisedFrom: 'replacement for agent/dep-to-release' },
  }));
  assert.equal(findMergedReplacement(dir, 'dep-to-release'), null);
});

test('findMergedReplacement: a no-code-disposition adhoc-redo- without mergedAt does not release', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-replacement-')) + '/';
  const { findMergedReplacement } = freshTaskSources(dir);
  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, 'adhoc-redo-w.json'), JSON.stringify({
    id: 'adhoc-redo-w',
    terminalDisposition: 'noop',
    promptContext: { raisedFrom: 'replacement for agent/dep-to-release' },
  }));
  assert.equal(findMergedReplacement(dir, 'dep-to-release'), null);
});

test('findMergedReplacement: a replacement of adhoc-ff-30 does not release adhoc-ff-3 (whole-element match)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-replacement-')) + '/';
  const { findMergedReplacement } = freshTaskSources(dir);
  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, 'adhoc-redo-v.json'), JSON.stringify({
    id: 'adhoc-redo-v',
    mergedAt: '2026-12-01T00:00:00.000Z',
    replaces: ['adhoc-ff-30'],
  }));
  assert.equal(findMergedReplacement(dir, 'adhoc-ff-3'), null);
});

test('findMergedReplacement: a merged adhoc-redo- with real-world raisedFrom form (replacement for agent/<depId>) returns {replacementId, matchedBy: "raisedFrom"}', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-replacement-')) + '/';
  const { findMergedReplacement } = freshTaskSources(dir);
  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, 'adhoc-redo-real.json'), JSON.stringify({
    id: 'adhoc-redo-real',
    mergedAt: '2026-12-01T00:00:00.000Z',
    promptContext: { raisedFrom: 'needs-work-worker (replacement for agent/dep-to-release)' },
  }));
  const result = findMergedReplacement(dir, 'dep-to-release');
  assert.ok(result);
  assert.equal(result.replacementId, 'adhoc-redo-real');
  assert.equal(result.matchedBy, 'raisedFrom');
});

test('findMergedReplacement: raisedFrom with a longer depId suffix (dep-to-release-2) does not release dep-to-release', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-replacement-')) + '/';
  const { findMergedReplacement } = freshTaskSources(dir);
  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, 'adhoc-redo-prefix.json'), JSON.stringify({
    id: 'adhoc-redo-prefix',
    mergedAt: '2026-12-01T00:00:00.000Z',
    promptContext: { raisedFrom: 'needs-work-worker (replacement for agent/dep-to-release-2)' },
  }));
  assert.equal(findMergedReplacement(dir, 'dep-to-release'), null);
});

test('findMergedReplacement: raisedFrom with two markers, second one matches dep-to-release', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-replacement-')) + '/';
  const { findMergedReplacement } = freshTaskSources(dir);
  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, 'adhoc-redo-multi.json'), JSON.stringify({
    id: 'adhoc-redo-multi',
    mergedAt: '2026-12-01T00:00:00.000Z',
    promptContext: { raisedFrom: 'worker (replacement for agent/dep-to-release-2, replacement for agent/dep-to-release)' },
  }));
  const result = findMergedReplacement(dir, 'dep-to-release');
  assert.ok(result);
  assert.equal(result.matchedBy, 'raisedFrom');
});

test('findMergedReplacement: a merged replacement in a different pipeline dir does not release', () => {
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-replacement-'));
  const { findMergedReplacement } = freshTaskSources(srcDir);
  const srcDone = path.join(srcDir, 'queue', 'done');
  fs.mkdirSync(srcDone, { recursive: true });
  fs.writeFileSync(path.join(srcDone, 'adhoc-redo-u.json'), JSON.stringify({
    id: 'adhoc-redo-u',
    mergedAt: '2026-12-01T00:00:00.000Z',
    promptContext: { raisedFrom: 'replacement for agent/dep-to-release' },
  }));
  const tgtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-replacement-'));
  assert.equal(findMergedReplacement(tgtDir, 'dep-to-release'), null);
});

test('isDependencySatisfied: a dependency with its own discarded record and no replacement stays blocked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-replacement-')) + '/';
  const { isDependencySatisfied } = freshTaskSources(dir);
  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  // discarded record: no mergedAt, terminalDisposition 'dismissed' is in NO_CODE_COMING_DISPOSITIONS
  // but the task says "discarded" which is NOT in the set -- so it stays blocked
  fs.writeFileSync(path.join(doneDir, 'dep-discarded.json'), JSON.stringify({
    id: 'dep-discarded',
    terminalDisposition: 'discarded',
  }));
  assert.equal(isDependencySatisfied(dir, 'dep-discarded'), false);
});

test('isDependencySatisfied: an own merged record is still satisfied (regression guard)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-replacement-')) + '/';
  const { isDependencySatisfied } = freshTaskSources(dir);
  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, 'dep-merged.json'), JSON.stringify({
    id: 'dep-merged',
    mergedAt: '2026-12-01T00:00:00.000Z',
  }));
  assert.equal(isDependencySatisfied(dir, 'dep-merged'), true);
});

test('isDependencySatisfied: replacement-based release lets a dependent proceed when own record has no mergedAt', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-replacement-')) + '/';
  const { isDependencySatisfied } = freshTaskSources(dir);
  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  // The dependency itself has no mergedAt (unmerged), but a replacement exists
  fs.writeFileSync(path.join(doneDir, 'dep-no-merge.json'), JSON.stringify({
    id: 'dep-no-merge',
  }));
  fs.writeFileSync(path.join(doneDir, 'adhoc-redo-rel.json'), JSON.stringify({
    id: 'adhoc-redo-rel',
    mergedAt: '2026-12-01T00:00:00.000Z',
    promptContext: { raisedFrom: 'replacement for agent/dep-no-merge' },
  }));
  assert.equal(isDependencySatisfied(dir, 'dep-no-merge'), true);
});

test('isDependencySatisfied: return value is always a boolean', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sources-replacement-')) + '/';
  const { isDependencySatisfied } = freshTaskSources(dir);
  assert.equal(typeof isDependencySatisfied(dir, 'any'), 'boolean');
  assert.equal(typeof isDependencySatisfied(dir, ''), 'boolean');
  assert.equal(typeof isDependencySatisfied(dir, null), 'boolean');
  assert.equal(typeof isDependencySatisfied(dir, undefined), 'boolean');
});

test('nextBrainDumpSortTask sorts an owner-captured entry before older machine-filed findings and stamps ownerCaptured (2026-12-07)', () => {
  const dir = makeBrainDumpFixtureRepo();
  fs.writeFileSync(process.env.AGENT_MANAGER_BRAIN_DUMP_PATH, JSON.stringify({
    entries: [
      { id: 'bd-1', rawText: 'older machine finding', status: 'captured', raisedBy: 'side-finding-sweep' },
      { id: 'bd-2', rawText: 'another machine finding', status: 'captured', raisedBy: 'pipeline_debrief' },
      { id: 'bd-3', rawText: 'the owner\'s note', status: 'captured' },
      { id: 'bd-4', rawText: 'a later owner note', status: 'captured' },
    ],
  }));
  const { nextBrainDumpSortTask } = freshTaskSources(dir);
  const task = nextBrainDumpSortTask();
  assert.equal(task.id, 'brain-dump-sort-bd-3');
  assert.equal(task.ownerCaptured, true);
});

test('nextBrainDumpSortTask with only machine-filed entries takes the oldest and does not stamp ownerCaptured', () => {
  const dir = makeBrainDumpFixtureRepo();
  fs.writeFileSync(process.env.AGENT_MANAGER_BRAIN_DUMP_PATH, JSON.stringify({
    entries: [
      { id: 'bd-1', rawText: 'older machine finding', status: 'captured', raisedBy: 'side-finding-sweep' },
      { id: 'bd-2', rawText: 'newer machine finding', status: 'captured', raisedBy: 'side-finding-sweep' },
    ],
  }));
  const { nextBrainDumpSortTask } = freshTaskSources(dir);
  const task = nextBrainDumpSortTask();
  assert.equal(task.id, 'brain-dump-sort-bd-1');
  assert.equal('ownerCaptured' in task, false);
});

// --- HUB0804 3/4: node pending gate and unleased generation skip (folded tests a-f) ---
function writeAdhocTask(dir, name, body) {
  const adir = path.join(dir, 'queue', 'adhoc');
  fs.mkdirSync(adir, { recursive: true });
  fs.writeFileSync(path.join(adir, `${name}.json`), JSON.stringify(body));
}

test('HUB0804 3/4 (a): grimm node: an unleased pending file does not block generation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub0804-3-a-'));
  writePendingTask(dir, 'unleased-1', { id: 'unleased-1', source: 'deep_dive' });
  const out = runFeederCli(dir, 'grimm');
  assert.doesNotMatch(out.stdout, /pending\/ already has work queued/);
});

test('HUB0804 3/4 (b): grimm node: a pending file leased to grimm blocks generation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub0804-3-b-'));
  writePendingTask(dir, 'mine-1', { id: 'mine-1', source: 'deep_dive', leasedTo: 'grimm' });
  const out = runFeederCli(dir, 'grimm');
  assert.match(out.stdout, /pending\/ already has work queued/);
});

test('HUB0804 3/4 (c): wok: an unleased pending file blocks generation as before', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub0804-3-c-'));
  writePendingTask(dir, 'unleased-1', { id: 'unleased-1', source: 'deep_dive' });
  const out = runFeederCli(dir, undefined);
  assert.match(out.stdout, /pending\/ already has work queued/);
});

test('HUB0804 3/4 (d): the unclaimable count line reports the exact count', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub0804-3-d-'));
  writePendingTask(dir, 'elsewhere-1', { id: 'elsewhere-1', source: 'deep_dive', leasedTo: 'some-other-node' });
  writePendingTask(dir, 'elsewhere-2', { id: 'elsewhere-2', source: 'deep_dive', leasedTo: 'some-other-node' });
  const out = runFeederCli(dir, 'nodeA');
  assert.match(out.stdout + out.stderr, /pending: ignoring 2 unclaimable file\(s\) for node nodeA: /);
});

test('HUB0804 3/4 (e): a malformed pending file blocks generation on a node', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub0804-3-e-'));
  writePendingTask(dir, 'broken-1', '{not valid json');
  const out = runFeederCli(dir, 'grimm');
  assert.match(out.stdout, /pending\/ already has work queued/);
});

test('HUB0804 3/4 (f): an unleased generation on a node is skipped and not written to pending/', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub0804-3-f-'));
  writeAdhocTask(dir, 'adhoc-1', { id: 'adhoc-1', title: 'unleased adhoc', source: 'manual' });
  const out = runFeederCli(dir, 'nodeA');
  assert.match(out.stdout + out.stderr, /generation skipped: adhoc-1 \(source manual\) is unleased on node nodeA; 1 skipped this process/);
  assert.equal(fs.existsSync(path.join(dir, 'queue', 'pending', 'adhoc-1.json')), false);
  assert.equal(fs.existsSync(path.join(dir, 'queue', 'adhoc', 'adhoc-1.json')), true, 'the adhoc source file must stay in place');
});
