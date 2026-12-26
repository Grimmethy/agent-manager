'use strict';

// On every merge, file refactor tasks for the files the merge left over their size caps (feature 'over-the-size-cap-never-blocks-a-change', FF-3).
// The size check never blocks a change any more (scripts/size-ratchet-check.js lists the offenders); THIS is what makes sure each one gets a task.
//
// Trigger: a `branch_merged` line in the queue-events journal (docs/agents/queue-events.md). No timer and no poll: the caller is the readmit sweep's
// "main moved" branch (src/branch-conflict-readmit-sweep.js), and with no such event since this consumer's own position ('size-refactor') nothing is
// read from git at all.
//
// What it scans: the files that changed on the checkout since the commit this consumer saw last (state file size-refactor-on-merge-state.json in the
// pipeline dir). The event itself carries only {branch, taskId}, no sha, so the commit range is kept here; the first run has no last commit and
// looks at the newest commit's own files (HEAD^1..HEAD). Only those files are measured (scanOffenders with `only`), checked against the allowlist
// with the SAME rule as the check (checkRatchet), and handed to the filer (src/size-refactor-filer.js), whose marker dedupe stops a second task
// for a file that already has an open one.
//
// Mode: AGENT_MANAGER_SIZE_REFACTOR = off | dry-run | on, default dry-run. dry-run files nothing and records the would-file list in the state file
// and in size-refactor-on-merge.log; turning it on is the owner's.
//
// Catch-up, on demand: node src/size-refactor-on-merge.js --catch-up [--apply] [--max-new N] scans the whole repository once and files a task for
// every file over its cap today, through the same filer; default dry-run, default at most 5 new tasks per run.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const queueEvents = require('./queue-events.js');

const CONSUMER = 'size-refactor';
const STATE_FILE = 'size-refactor-on-merge-state.json';
const LOG_FILE = 'size-refactor-on-merge.log';
const DEFAULT_MAX_NEW = 5;

function mode(env = process.env) {
  const m = String(env.AGENT_MANAGER_SIZE_REFACTOR || '').trim().toLowerCase();
  return m === 'off' || m === 'on' ? m : 'dry-run';
}

function defaultGit(repoDir, args) {
  const r = spawnSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', timeout: 60000 });
  if (r.status !== 0) return { error: (r.stderr || r.error?.message || 'git failed').trim().slice(0, 300) };
  return { out: r.stdout };
}

function readState(fsImpl, pipelineDir) {
  try { return JSON.parse(fsImpl.readFileSync(path.join(pipelineDir, STATE_FILE), 'utf8')) || {}; } catch { return {}; }
}

function writeState(fsImpl, pipelineDir, state) {
  const file = path.join(pipelineDir, STATE_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fsImpl.writeFileSync(tmp, `${JSON.stringify(state)}\n`);
  fsImpl.renameSync(tmp, file);
}

// The check's problem lines -> the { files, functions } shape the filer takes. A line it cannot read is skipped.
function offendersFromProblems(problems) {
  const out = { files: {}, functions: {} };
  for (const problem of problems || []) {
    const m = /^(file|function) (.+?)\s+(?:grew to|has)\s+(\d+)/.exec(String(problem));
    if (!m) continue;
    out[m[1] === 'file' ? 'files' : 'functions'][m[2]] = Number(m[3]);
  }
  return out;
}

const countOffenders = (o) => Object.keys(o.files).length + Object.keys(o.functions).length;

function realDeps() {
  const { scanOffenders, allowlistPath } = require('../scripts/size-ratchet-regen.js');
  const { checkRatchet } = require('../scripts/size-ratchet-check.js');
  const { fileRefactorTasks } = require('./size-refactor-filer.js');
  return { scan: scanOffenders, check: checkRatchet, filer: fileRefactorTasks, readAllowlist: () => JSON.parse(fs.readFileSync(allowlistPath(), 'utf8')) };
}

// Journal entry point. Never throws: a failure is returned as { action: 'error', error } and the journal position is NOT moved, so the next
// merge event tries again.
async function onBranchMerged(repoDir, options = {}) {
  const env = options.env || process.env;
  const fsImpl = options.fs || fs;
  const pipelineDir = options.pipelineDir || repoDir;
  const current = mode(env);
  if (current === 'off') return { action: 'skipped', reason: 'mode-off' };
  let drained;
  try { drained = queueEvents.drain(pipelineDir, CONSUMER, { fs: fsImpl }); } catch (e) { return { action: 'error', error: String(e && e.message || e).slice(0, 300) }; }
  if (!drained.events.some((e) => e && e.type === 'branch_merged')) {
    drained.commit();
    return { action: 'idle' };
  }
  try {
    const git = options.git || defaultGit;
    const deps = { ...realDeps(), ...(options.deps || {}) };
    const head = git(repoDir, ['rev-parse', 'HEAD']);
    if (head.error) return { action: 'error', error: head.error };
    const headSha = head.out.trim();
    const state = readState(fsImpl, pipelineDir);
    const range = state.lastSha && state.lastSha !== headSha ? [state.lastSha, headSha] : state.lastSha ? null : ['HEAD^1', 'HEAD'];
    let files = [];
    if (range) {
      const diff = git(repoDir, ['diff', '--name-only', '--diff-filter=ACMR', range[0], range[1]]);
      if (diff.error) return { action: 'error', error: diff.error };
      files = diff.out.split('\n').filter(Boolean);
    }
    const offenders = files.length ? offendersFromProblems(deps.check(deps.scan(repoDir, undefined, files), deps.readAllowlist())) : { files: {}, functions: {} };
    let filed = [];
    let result = null;
    if (countOffenders(offenders)) {
      result = await deps.filer({ offenders, pipelineDir, dryRun: current !== 'on', maxNew: options.maxNew || DEFAULT_MAX_NEW });
      filed = (result.filed || []).map((t) => t.file || t.title || t.id);
    }
    const row = { at: new Date().toISOString(), mode: current, head: headSha, scanned: files.length, offenders: countOffenders(offenders),
      [current === 'on' ? 'filed' : 'wouldFile']: filed, skippedOpen: result ? (result.skippedOpen || []).length : 0, errors: result ? (result.errors || []).length : 0 };
    writeState(fsImpl, pipelineDir, { lastSha: headSha, last: row });
    try { fsImpl.appendFileSync(path.join(pipelineDir, LOG_FILE), `${JSON.stringify(row)}\n`); } catch { /* the log is best-effort */ }
    drained.commit();
    return { action: countOffenders(offenders) ? (current === 'on' ? 'filed' : 'dry-run') : 'none', ...row };
  } catch (e) {
    return { action: 'error', error: String(e && e.message || e).slice(0, 300) };
  }
}

// One pass over the whole repository. Dry-run unless apply is true. Returns the filer's result plus the offender count.
async function catchUp(repoDir, options = {}) {
  const deps = { ...realDeps(), ...(options.deps || {}) };
  const offenders = deps.scan(repoDir);
  const result = await deps.filer({ offenders, pipelineDir: options.pipelineDir || repoDir, dryRun: options.apply !== true, maxNew: options.maxNew || DEFAULT_MAX_NEW });
  return { offenders: countOffenders(offenders), dryRun: options.apply !== true, ...result };
}

module.exports = { onBranchMerged, catchUp, mode, offendersFromProblems, CONSUMER, STATE_FILE, LOG_FILE };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const repoDir = argv.find((a) => !a.startsWith('--') && a !== opt('--pipeline-dir') && a !== opt('--max-new')) || process.env.AGENT_MANAGER_REPO_ROOT || path.resolve(__dirname, '..');
  const pipelineDir = opt('--pipeline-dir') || process.env.AGENT_MANAGER_PIPELINE_DIR || repoDir;
  const maxNew = Number(opt('--max-new')) || DEFAULT_MAX_NEW;
  const run = argv.includes('--catch-up') ? catchUp(repoDir, { pipelineDir, apply: argv.includes('--apply'), maxNew }) : onBranchMerged(repoDir, { pipelineDir, maxNew });
  run.then((r) => { console.log(JSON.stringify(r, null, 2)); }).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
