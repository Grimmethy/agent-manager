'use strict';

// Node code apply (multi-node plan, node code sync): a node applies the bundle wok published into inDir (latest.json names the sha, the bundle file and the branch) to its own checkout.
// latest.json is either the old single object {sha, bundle, branch} (the default repo, agent-manager) or a list of {repo, sha, bundle, branch}; applyCode picks the entry for its repo option.
// It reads HEAD, runs scripts/import-repo-bundle.sh and reads HEAD again: no network, no service restart, no timers. Nothing here decides when it is called.
// A code version is codeSha: a lowercase 40-hex string (HEAD of the agent-manager checkout) or null.

const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { refresh } = require('./node-code-refresh');

const IMPORT_SCRIPT = path.join(__dirname, '..', 'scripts', 'import-repo-bundle.sh');
const IMPORT_TIMEOUT_MS = 120000;
const SHA_PATTERN = /^[0-9a-f]{40}$/;

// Builds every latest.json validation message: one literal prefix, so the wording stays in one place.
function applyCodeMessage(detail) { return 'applyCode: latest.json ' + detail; }
const DEFAULT_REPO = 'agent-manager';

// Default run: stdout of a command, no shell.
function defaultRun(cmd, args) {
  return childProcess.execFileSync(cmd, args, { encoding: 'utf8' });
}

// Default runStatus: exit status (null on timeout or signal) and stdout, no shell, bounded by IMPORT_TIMEOUT_MS.
function defaultRunStatus(cmd, args) {
  const r = childProcess.spawnSync(cmd, args, { encoding: 'utf8', timeout: IMPORT_TIMEOUT_MS });
  return { status: r.status, stdout: r.stdout || '' };
}

// Reads and validates <inDir>/latest.json for one repo; throws Error('applyCode: ...') when it is missing, unparsable or malformed.
// A list is searched for the entry whose repo matches; the old single object counts as the entry of the default repo.
function readLatest(inDir, repo = DEFAULT_REPO) {
  let latest;
  try {
    latest = JSON.parse(fs.readFileSync(path.join(inDir, 'latest.json'), 'utf8'));
  } catch (e) {
    throw new Error(applyCodeMessage(`missing or unparsable in ${inDir}: ${e.message}`));
  }
  if (!latest || typeof latest !== 'object') throw new Error(applyCodeMessage('is not an object'));
  let entry = latest;
  if (Array.isArray(latest)) {
    entry = latest.find((item) => item && typeof item === 'object' && item.repo === repo);
  } else if (repo !== DEFAULT_REPO) {
    entry = null;
  }
  if (!entry) throw new Error(applyCodeMessage(`has no entry for ${repo}`));
  const { sha, bundle, branch } = entry;
  if (typeof sha !== 'string' || !SHA_PATTERN.test(sha)) throw new Error(applyCodeMessage('sha must be 40 lowercase hex'));
  if (typeof bundle !== 'string' || !bundle || bundle.includes('/') || bundle.includes('..')) {
    throw new Error(applyCodeMessage('bundle must be a plain file name'));
  }
  return { sha, bundle, branch };
}

// HEAD of the node checkout, trimmed.
function headOf(run, nodeRepoDir) {
  return run('git', ['-C', nodeRepoDir, 'rev-parse', 'HEAD']).trim();
}

// True when `git -C <repoDir> rev-parse --is-inside-work-tree`, run through the injected run, prints true. Synchronous like applyCode (the shared contract sketched a Promise; this returns a plain object instead of a Promise).
// A throw (not a repo, git missing) or any output other than true is a refusal: { ok: false, reason: 'not-a-git-work-tree' }. Otherwise { ok: true }.
function checkRepoIsWorkTree(repoDir, run) {
  let out;
  try {
    out = run('git', ['-C', repoDir, 'rev-parse', '--is-inside-work-tree']);
  } catch (e) {
    return { ok: false, reason: 'not-a-git-work-tree' };
  }
  return String(out).trim() === 'true' ? { ok: true } : { ok: false, reason: 'not-a-git-work-tree' };
}

// One audit line per refusal, and one NOTICE per process pointing at the one-time conversion (runbook, section 2a).
let noticeShown = false;
function defaultAudit(line) { process.stderr.write(`${line}\n`); }
function refuseNotWorkTree(repoDir, audit) {
  audit(`applyCode: refused ${repoDir}: not-a-git-work-tree; nothing changed`);
  if (!noticeShown) {
    noticeShown = true;
    audit(`applyCode: NOTICE ${repoDir} is a plain copy, not a git clone; convert it once (multi-node runbook, section 2a, One-time conversion)`);
  }
}

// Applies the bundle named by <inDir>/latest.json to the checkout at nodeRepoDir. deps.repo (default 'agent-manager') picks the latest.json entry.
// Returns { applied: false, reason: 'current', sha } when HEAD already has the sha (nothing else runs);
// { applied: true, sha } after a clean import; { applied: false, reason: 'dirty-or-diverged' } when the import exits 3.
// Any other exit (2, timeout, signal), or a HEAD that does not match after the import, throws.
function applyCode(inDir, nodeRepoDir, deps = {}) {
  const run = deps.run || defaultRun;
  const runStatus = deps.runStatus || defaultRunStatus;
  const repo = typeof deps.repo === 'string' && deps.repo ? deps.repo : DEFAULT_REPO;
  const audit = deps.audit || defaultAudit;
  const check = deps.checkWorkTree || ((dir) => checkRepoIsWorkTree(dir, run));
  const verdict = check(nodeRepoDir);
  if (!verdict.ok) {
    refuseNotWorkTree(nodeRepoDir, audit);
    return { applied: false, reason: verdict.reason };
  }
  const { sha, bundle, branch } = readLatest(inDir, repo);
  const headSha = headOf(run, nodeRepoDir);
  const refreshAudit = typeof deps.audit === 'function' ? deps.audit : () => {};
  const notify = typeof deps.notify === 'function' ? deps.notify : () => {};
  const refreshResult = refresh({
    headSha,
    publishedSha: sha,
    seq: deps.seq || 1,
    fileMtimes: deps.fileMtimes || [],
    headTime: deps.headTime || 0,
    clean: deps.clean === true,
    onMaster: deps.onMaster === true,
    runner: runStatus,
    audit: refreshAudit,
    notify,
  });
  if (refreshResult === 'refused' || refreshResult === 'failed') {
    refreshAudit(`refresh ${refreshResult}: proceeding with applyCode`);
  }
  if (headSha === sha) return { applied: false, reason: 'current', sha };
  const result = runStatus(IMPORT_SCRIPT, [path.join(inDir, bundle), nodeRepoDir, branch]);
  if (result.status === 3) return { applied: false, reason: 'dirty-or-diverged' };
  if (result.status !== 0) {
    throw new Error(`applyCode: import-repo-bundle.sh exited ${result.status}: ${String(result.stdout).trim()}`);
  }
  const head = headOf(run, nodeRepoDir);
  if (head !== sha) throw new Error(`applyCode: HEAD is ${head} after the import, expected ${sha}`);
  return { applied: true, sha };
}

module.exports = { applyCode, checkRepoIsWorkTree };
