'use strict';

// What a merge does to the index of a repo: generate the pages, send them to main, write the system index and count again.
//
// Trigger: the `branch_merged` event, through the readmit sweep (src/branch-conflict-readmit-sweep.js). No timer. The describing can
// take long (one local model call per changed file), so the sweep starts this as its own process and goes on; a merge that arrives
// while it runs is noted and runs after it. Until a repo has index pages (the roll-out makes them), only this checkout's repo is
// indexed. WIKI_INDEX=off does nothing; dry-run (default) builds pages in the state folder, publishes nothing and files nothing.
//
// A description that fails the privacy check is replaced, counted and logged (src/wiki-index/privacy.js).
// A repo with no codebase map gets one (src/wiki-index/codebase-map.js) on the same branch as its pages, and which repos have none is
// recorded on each merge (src/wiki-index/map-status.js).
// A page or map not written, a description missing, a branch not made or a step that throws files one premium friction task per
// repo, not repeated while one is open. The log and counts are local; the task names no repo but this one.
//
//   node src/wiki-index/on-merge.js <repo folder> --pipeline-dir <folder>

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { generateRepoIndex } = require('./generate.js');
const { publishPages, rejectedIndexBranch } = require('./publish.js');
const { writeSystemIndex } = require('./system.js');
const { measureReach } = require('./reach.js');
const { pagePath } = require('./plan.js');
const { writeMapIfMissing } = require('./codebase-map.js');
const { mapStatus } = require('./map-status.js');
const { writeFeatureStatus } = require('./feature-status.js');
const { add: addPending } = require('./node-refresh-pending.js');
const state = require('./state.js');
const { resolveHead, hasFile, fetchCounts } = require('./remote-head.js');
const { MAP_REL } = require('../codebase-map-check.js');
const { subscribeFeatureCompleted } = require('../post-op/completion-events.js');
const { onFeatureCompleted } = require('../post-op/completion.js');
const { postOpSources } = require('../post-op/sources.js');

const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');
const OPEN_STATES = ['adhoc', 'pending', 'drafting', 'review', 'approved', 'awaiting-confirm', 'blocked', 'needs-clarification', 'coordinating'];

// Has index pages: on origin's base head when the repo has an origin (the checkout may lag), else in the folder.
function inScope(repoRoot) {
  if (state.realOf(repoRoot) === state.realOf(PACKAGE_ROOT)) return true;
  const rel = pagePath(state.repoNameFor(repoRoot));
  const head = resolveHead(repoRoot);
  return head.kind === 'ref' ? hasFile(repoRoot, head.ref, rel) : head.kind === 'local' && fs.existsSync(path.join(repoRoot, rel));
}

// Is the follow-on codebase map in the checkout's tree: the file is there, and on origin's base head when the repo has an origin.
function mapInCheckout(repoRoot) {
  if (!fs.existsSync(path.join(repoRoot, MAP_REL))) return false;
  const head = resolveHead(repoRoot);
  return head.kind !== 'ref' || hasFile(repoRoot, head.ref, MAP_REL);
}

// The agent-manager queue the friction task goes into: this checkout's registered pipeline folder.
function ownQueue(env) {
  const file = env.AGENT_MANAGER_PROJECTS_PATH || path.join(PACKAGE_ROOT, 'projects.json');
  let entries = [];
  try { entries = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* the fallback below */ }
  const own = entries.find((e) => e && e.repoRoot && state.realOf(e.repoRoot) === state.realOf(PACKAGE_ROOT) && e.pipelineDir);
  const pipelineDir = own ? own.pipelineDir : PACKAGE_ROOT;
  return { pipelineDir, domainsPath: (own && own.domainsPath) || path.join(pipelineDir, 'task-domains.json') };
}

function openTask(pipelineDir, stem) {
  return OPEN_STATES.some((name) => {
    try {
      return fs.readdirSync(path.join(pipelineDir, 'queue', name), { recursive: true }).some((f) => path.basename(String(f)).startsWith(stem));
    } catch {
      return false;
    }
  });
}

// -> { filed: id } | { open: true } | { error }
function fileFriction(repoRoot, problems, env) {
  const own = state.realOf(repoRoot) === state.realOf(PACKAGE_ROOT);
  const repoName = state.repoNameFor(repoRoot);
  const key = own ? repoName : `repo-${crypto.createHash('sha1').update(repoName).digest('hex').slice(0, 8)}`;
  const title = `Wiki index failed for ${key}`;
  try {
    const queue = ownQueue(env);
    if (openTask(queue.pipelineDir, `adhoc-wiki-index-failed-for-${key}-`)) return { open: true };
    const what = own
      ? problems.join('\n')
      : `The index of another registered repo failed. Its name and the reasons are in the file on-merge.log of the wiki-index state folder (key ${key}).`;
    const rawText = `Repo: agent-manager.\nSAW (src/wiki-index/on-merge.js, on a merge):\n${what}\n`
      + 'WANTED: find the cause and fix it, so every file stays within three steps of the system index.\n'
      + 'ACCEPTANCE: the next merge generates every page with every description, and node src/wiki-index/reach.js reports 0 islands.';
    const { queueAdhocTask } = require('../queue-adhoc-task.js');
    const { record } = queueAdhocTask({ title, promptContext: { rawText }, domain: 'adhoc', premiumPriority: true, premiumSetBy: 'source', kind: 'friction', severity: 'orange' }, queue);
    return { filed: record.id };
  } catch (e) {
    return { error: `the friction task was not filed: ${e.message}` };
  }
}

// One post-op run for a completed feature. Its promise never rejects: a failure goes to on-merge.log and, when indexing is on, one friction task.
async function handleCompletion(env, options, featureId) {
  const queue = ownQueue(env);
  const writeLog = (row) => {
    try {
      fs.mkdirSync(state.stateDir(env), { recursive: true });
      fs.appendFileSync(path.join(state.stateDir(env), 'on-merge.log'), `${JSON.stringify(row)}\n`);
    } catch (e) { console.error(`wiki-index on-merge: the log was not written: ${e.message}`); }
  };
  try {
    const append = (row) => {
      const dir = path.join(queue.pipelineDir, 'instances');
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, 'post-op.jsonl'), `${JSON.stringify(row)}\n`);
    };
    const escalate = ({ error }) => { throw error; };
    // FF-55: the same completion event puts one goal check in the CEO's work list; a failure is logged and the feature shows as not checked.
    const gc = require('../goal-check.js').onFeatureCompletedGoalCheck(featureId, { pipelineDir: queue.pipelineDir });
    if (gc.error) writeLog({ at: new Date().toISOString(), goalCheck: { featureId, error: gc.error } });
    await onFeatureCompleted(featureId, {
      sources: postOpSources({ pipelineDir: queue.pipelineDir, featureSlug: featureId }),
      append,
      escalate,
      client: options.postOpClient,
    });
  } catch (e) {
    const error = String((e && e.message) || e).slice(0, 300);
    const row = { at: new Date().toISOString(), postOp: { featureId, error } };
    if (state.indexMode(env) === 'on') {
      try {
        if (openTask(queue.pipelineDir, 'adhoc-post-op-failed-after-a-merge-')) {
          row.friction = { open: true };
        } else {
          const rawText = `Repo: agent-manager.\nSAW (src/post-op, on a merge that completed feature ${featureId}):\n${error}\n`
            + 'WANTED: find the cause and fix it, so every completed feature gets its row in post-op.jsonl.\n'
            + 'ACCEPTANCE: a merge that completes a feature appends one row for it to post-op.jsonl in the agent-manager pipeline folder.';
          const { queueAdhocTask } = require('../queue-adhoc-task.js');
          const { record } = queueAdhocTask({ title: 'Post-op failed after a merge', promptContext: { rawText }, domain: 'adhoc', premiumPriority: true, premiumSetBy: 'source', kind: 'friction', severity: 'orange' }, queue);
          row.friction = { filed: record.id };
        }
      } catch (fe) {
        row.friction = { error: `the friction task was not filed: ${fe.message}` };
      }
    } else {
      row.wouldFile = true;
    }
    writeLog(row);
  }
}

// An earlier index branch of this repo that was rejected, as the reason text, or null. A check that throws (offline, no origin) is not a rejection: the run goes on as it always did.
function earlierRejected(repoRoot, options) {
  try {
    return (options.rejected || rejectedIndexBranch)(repoRoot, { pipelineDir: options.pipelineDir });
  } catch {
    return null;
  }
}

// The index steps of one run: generate, map, publish, status, system index, reach. Fills row and problems; a failing step files a problem and never throws.
async function indexAndPublish(repoRoot, options, { env, mode, repoName, row, problems }) {
  try {
    const built = await (options.generate || generateRepoIndex)(repoRoot, { env, call: options.call });
    row.changed = built.changed.length;
    row.neutralized = (built.neutralized || []).length;
    if (row.neutralized) row.neutralizedFiles = built.neutralized;
    for (const f of built.failed) problems.push(`page not generated: ${f.path || 'all'}: ${f.reason}`);
    // The files whose model call failed (describe.js marks them status 'failed'), for the roll-out's per-repo count.
    row.failedFiles = (built.missing || []).filter((m) => m && m.status === 'failed').length;
    if (built.missing.length) {
      // A page with no description stops the run before publish: the outer try logs it and fileFriction files one task.
      const names = built.missing.map((m) => (m && m.path) || '(unnamed page)').join(', ');
      throw new Error(`${built.missing.length} description(s) missing for page(s) ${names}; first reason: ${built.missing[0].reason}`);
    }
    let pages = built.changed;
    try {
      const map = await (options.writeMap || writeMapIfMissing)(repoRoot, { env, built, publish: false });
      row.mapWritten = map.written;
      if (!map.ok) problems.push(`the codebase map was not written: ${map.reason}`);
      else if (map.written) pages = [...pages, map.page];
    } catch (e) {
      problems.push(`the codebase map was not written: ${String((e && e.message) || e).slice(0, 300)}`);
    }
    if (mode === 'on') {
      row.published = (options.publish || publishPages)(repoRoot, pages, { env, pipelineDir: options.pipelineDir });
      if (!row.published.ok) problems.push(row.published.reason);
      else {
        try {
          (options.addPending || addPending)(repoName, env);
        } catch (e) {
          row.pending = { error: String((e && e.message) || e).slice(0, 300) };
        }
      }
    }
    const status = mapStatus({ env, repos: options.repos });
    if (!status.ok) problems.push(status.reason);
    const system = writeSystemIndex(options.repos, { env });
    if (!system.ok) problems.push(system.reason);
    // Right after a publish the map may not be merged yet: then the count would be taken against a checkout without its input.
    if (mode === 'on' && !mapInCheckout(repoRoot)) {
      row.reach = { state: 'pending-map' };
    } else {
      const reach = measureReach(repoRoot, { env });
      row.reach = { state: reach.state, files: reach.files, islands: reach.islands, reason: reach.reason };
      if (reach.state !== 'checked') problems.push(`the files could not be counted: ${reach.reason}`);
    }
  } catch (e) {
    problems.push(`a step failed: ${String((e && e.message) || e).slice(0, 300)}`);
  }
}

// One run. -> a row, also appended to on-merge.log in the state folder. With publishing on, an earlier rejected index branch is found first, and then no step runs.
async function runOnMerge(repoRoot, options = {}) {
  const env = options.env || process.env;
  const mode = state.indexMode(env);
  const repoName = state.repoNameFor(repoRoot);
  const row = { at: new Date().toISOString(), repo: repoName, mode };
  const problems = [];
  const rejected = mode === 'on' ? earlierRejected(repoRoot, options) : null;
  if (rejected) {
    row.published = { ok: false, reason: rejected };
    row.skipped = true;
    problems.push(rejected);
  } else {
    await indexAndPublish(repoRoot, options, { env, mode, repoName, row, problems });
  }
  // Of this process so far: how many repos it fetched itself, and how many it read from the fetch of a run that overlapped.
  row.fetches = { ...fetchCounts };
  row.clean = problems.length === 0;
  if (problems.length) {
    row.problems = problems;
    if (mode === 'on') row.friction = fileFriction(repoRoot, problems, env);
    else row.wouldFile = true;
  }
  try {
    fs.mkdirSync(state.stateDir(env), { recursive: true });
    fs.appendFileSync(path.join(state.stateDir(env), 'on-merge.log'), `${JSON.stringify(row)}\n`);
  } catch (e) {
    console.error(`wiki-index on-merge: the log was not written: ${e.message}`);
  }
  return row;
}

// Never stops the merge's own work; a failure is logged with the other rows of on-merge.log.
function refreshFeatureStatus(env, options) {
  let out;
  try { out = writeFeatureStatus({ env, repos: options.repos }); } catch (e) { out = { ok: false, reason: String(e.message) }; }
  if (out.ok && out.skipped) return out;
  try {
    fs.mkdirSync(state.stateDir(env), { recursive: true });
    fs.appendFileSync(path.join(state.stateDir(env), 'on-merge.log'), `${JSON.stringify({ at: new Date().toISOString(), featureStatus: out })}\n`);
  } catch (e) { console.error(`wiki-index on-merge: the log was not written: ${e.message}`); }
  return out;
}

const lockPath = (repoRoot, env) => path.join(state.stateDir(env), `on-merge-${state.repoNameFor(repoRoot)}.lock`);
const running = (pid) => Number.isInteger(pid) && pid > 0 && fs.existsSync(`/proc/${pid}`);

// The holder of the lock runs; anyone else leaves an `again` mark and returns. A lock left by a process that is gone is taken over.
async function runLocked(repoRoot, options = {}) {
  const env = options.env || process.env;
  const lock = lockPath(repoRoot, env);
  const again = `${lock}.again`;
  const alive = options.alive || running;
  fs.mkdirSync(state.stateDir(env), { recursive: true });
  const take = () => {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (alive(Number(fs.readFileSync(lock, 'utf8')))) return false;
      fs.writeFileSync(lock, String(process.pid));
      return true;
    }
  };
  const rows = [];
  if (!take()) {
    fs.writeFileSync(again, '');
    return { action: 'queued', rows };
  }
  for (;;) {
    fs.rmSync(again, { force: true });
    try {
      rows.push(await runOnMerge(repoRoot, options));
    } finally {
      fs.rmSync(lock, { force: true });
    }
    if (!fs.existsSync(again) || !take()) return { action: 'ran', rows };
  }
}

// The status page covers every repo, so one run at a time is enough: merges that arrive while it runs leave an `again` mark, and the running one reads once more.
function refreshOneAtATime(env, options) {
  const lock = path.join(state.stateDir(env), 'feature-status.lock');
  const again = `${lock}.again`;
  const alive = options.alive || running;
  fs.mkdirSync(state.stateDir(env), { recursive: true });
  const take = () => {
    try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); return true; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let holder = NaN;
      try { holder = Number(fs.readFileSync(lock, 'utf8')); } catch { /* released just now: taken over below */ }
      if (holder !== process.pid && alive(holder)) return false;
      fs.writeFileSync(lock, String(process.pid));
      return true;
    }
  };
  if (!take()) { fs.writeFileSync(again, ''); return { queued: true }; }
  let out;
  do {
    fs.rmSync(again, { force: true });
    try { out = (options.refresh || refreshFeatureStatus)(env, options); } finally { fs.rmSync(lock, { force: true }); }
  } while (fs.existsSync(again) && take());
  try { fs.rmdirSync(state.stateDir(env)); } catch { /* only an empty folder goes: a run with nothing to write leaves nothing behind */ }
  return out;
}

// A merge's feature status refresh. A feature that reaches complete during that refresh gets its post-op run; the runs are awaited before this returns, so the subscription is removed after them. options.refresh replaces the default refreshFeatureStatus.
async function refreshWithPostOp(env, options = {}) {
  const pending = [];
  const unsubscribe = subscribeFeatureCompleted((featureId) => {
    pending.push(handleCompletion(env, options, featureId));
  });
  try {
    refreshOneAtATime(env, options);
    await Promise.all(pending);
  } finally {
    unsubscribe();
  }
}

// The merge event's entry. options: { env?, pipelineDir, detach? } -> { action: 'skipped' | 'started' | 'ran' | 'queued', ... }
async function onBranchMerged(repoRoot, options = {}) {
  const env = options.env || process.env;
  if (state.indexMode(env) === 'off') return { action: 'skipped', reason: 'mode-off' };
  // Detached: nothing below runs in the caller. The status page and the scope check fetch every registered repo, which held the re-admission sweeps for minutes per project.
  if (options.detach) {
    const child = (options.spawn || spawn)(process.execPath, [__filename, repoRoot, '--pipeline-dir', options.pipelineDir || ''], {
      detached: true,
      stdio: 'ignore',
      env: state.pinArbiter({ ...env, AGENT_MANAGER_PIPELINE_DIR: options.pipelineDir || env.AGENT_MANAGER_PIPELINE_DIR || '' }),
    });
    child.on('error', (e) => console.error(`wiki-index on-merge did not start: ${e.message}`));
    child.unref();
    return { action: 'started' };
  }
  // A merge is also when a checklist line is ticked: the feature status page is read again, whichever repo merged.
  await refreshWithPostOp(env, options);
  // The roll-out indexes a repo for the first time, so it asks past this.
  if (!options.force && !inScope(repoRoot)) return { action: 'skipped', reason: 'the repo has no index pages yet' };
  return runLocked(repoRoot, options);
}

module.exports = { refreshFeatureStatus, refreshOneAtATime, refreshWithPostOp, onBranchMerged, runOnMerge, fileFriction, inScope };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const at = argv.indexOf('--pipeline-dir');
  const pipelineDir = (at >= 0 && argv[at + 1]) || process.env.AGENT_MANAGER_PIPELINE_DIR;
  const repoRoot = path.resolve(argv[0] && !argv[0].startsWith('--') ? argv[0] : PACKAGE_ROOT);
  state.pinArbiter(process.env);
  onBranchMerged(repoRoot, { pipelineDir })
    .then((r) => process.stdout.write(`${JSON.stringify(r)}\n`))
    .catch((e) => { console.error(e.message); process.exitCode = 1; });
}
