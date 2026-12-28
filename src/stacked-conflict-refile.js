'use strict';

// stacked-conflict-refile.js -- a stacked repair whose branch conflicts with main can never be applied: apply replays the branch onto main before the
// repair, so no answer to the parked record helps. scripts/apply-task.sh runs this once, right after it files such a record in queue/blocked/. It files ONE
// ordinary task on main that carries the old branch diff, the repair and its text, then archives the old record as replaced. The old branch is kept.
// Dependents follow the new task through `replaces` (dependency-release.js); a critical mark follows the `replaced-by` link (critical-chain.js).
// CLI: node src/stacked-conflict-refile.js <pipelineDir> <record.json>. It prints one line and appends it to <pipelineDir>/stacked-conflict-refile.log.jsonl.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const CONFLICT = /prepareStackedBranch: [\s\S]*?failed: conflicting paths: ([^\n(]+?)(?: -- |\s*\(|$)/;
// The id is made from the title, and dependency-release.js reads `replaces` only on files named adhoc-redo-*.
const TITLE_PREFIX = 'Redo on main: ';
const LOG_NAME = 'stacked-conflict-refile.log.jsonl';

// The records parked before this existed: run once per pipeline (a marker file), on the first apply run after the merge. A record counts when its
// reason, or else its last apply-failed/blocked history entry, is this failure. pending/ is left alone: those are tried again and meet the hook.
const MARKER = 'stacked-conflict-refile.backlog-done';
function backlog({ pipelineDir, repoRoot, domainsPath }) {
  const marker = path.join(pipelineDir, MARKER);
  try { fs.writeFileSync(marker, `${new Date().toISOString()}\n`, { flag: 'wx' }); } catch { return []; }
  const rows = [];
  for (const state of ['blocked', 'needs-clarification']) {
    const dir = path.join(pipelineDir, 'queue', state);
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { continue; }
    for (const name of names) {
      const file = path.join(dir, name);
      const record = readJson(file);
      if (!record || !(record.stacked && record.stacked.branch)) continue;
      let reason = record.blockedReason;
      if (!conflictPaths(record)) {
        const last = (record.history || []).filter((h) => h && (h.stage === 'apply-failed' || h.stage === 'blocked')).pop();
        reason = last && last.detail;
      }
      if (!conflictPaths({ blockedReason: reason })) continue;
      try {
        rows.push(refile({ pipelineDir, file, repoRoot: repoRoot || record.generatedForRepoRoot, domainsPath, reason }));
      } catch (e) {
        const row = { action: 'failed', reason: `${record.id}: ${e.message}` };
        fs.appendFileSync(path.join(pipelineDir, LOG_NAME), `${JSON.stringify({ at: new Date().toISOString(), taskId: record.id, ...row })}\n`);
        rows.push(row);
      }
    }
  }
  return rows;
}

// The conflicting paths a parked record names, or null when it is not this failure.
function conflictPaths(record) {
  const m = CONFLICT.exec(String((record && record.blockedReason) || ''));
  return m ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : null;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// A task's record in any queue folder or archive month, or null.
function findRecord(pipelineDir, id) {
  const queue = path.join(pipelineDir, 'queue');
  const list = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
  const dirs = list(queue).map((n) => path.join(queue, n));
  for (const month of list(path.join(queue, 'done', '_archived'))) dirs.push(path.join(queue, 'done', '_archived', month));
  for (const d of dirs) {
    const rec = readJson(path.join(d, `${id}.json`));
    if (rec) return rec;
  }
  return null;
}

// The newest hold or needs-work verdict recorded on the old task or on the branch's own task: { hold, reasons }.
function verdicts(records) {
  const found = [];
  for (const r of records) {
    for (const h of (r && r.history) || []) {
      if (h && h.stage === 'branch-verdict' && /\b(hold|needs-work)\b/i.test(String(h.detail))) found.push(h);
    }
  }
  found.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const last = found[found.length - 1];
  const hold = found.some((h) => /\bhold\b/i.test(String(h.detail))) || records.some((r) => r && /HOLD AND SECOND READER/i.test(String((r.promptContext || {}).rawText || '')));
  return { hold, reasons: last ? String(last.detail) : '' };
}

function git(repoRoot, args) {
  return execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

// The whole change of the old branch against its merge base with main. null when no copy of the branch can be read.
function branchDiff(repoRoot, branch, reason) {
  const rescued = /old tip kept on ([^\s)]+)/.exec(String(reason || ''));
  const main = ['origin/main', 'origin/master'].find((r) => { try { git(repoRoot, ['rev-parse', '--verify', '--quiet', r]); return true; } catch { return false; } });
  if (!main) return null;
  for (const ref of [`origin/${branch}`, rescued && `origin/${rescued[1]}`, rescued && rescued[1], branch].filter(Boolean)) {
    try {
      const base = git(repoRoot, ['merge-base', main, ref]).trim();
      const diff = git(repoRoot, ['diff', base, ref]);
      if (diff.trim()) return { ref, diff, main };
    } catch { /* not this copy */ }
  }
  return null;
}

function taskText({ record, paths, old, v }) {
  const repair = String((record.rawDiff) || '').trim();
  const original = String((record.promptContext || {}).rawText || JSON.stringify(record.promptContext));
  return [
    'ONE PIECE, DO NOT SPLIT. Hand in the code, not a plan.' + (v.hold ? ' HOLD AND SECOND READER.' : ''),
    '',
    `This rebuilds branch ${record.stacked.branch} and its repair on the current ${old.main}, because the two conflict in: ${paths.join(', ')}.`,
    'Start from main. Put the old branch change in by hand, then the repair. Where a hunk no longer fits, keep what main does now AND what the branch was for.',
    'Any instruction below to build on the old branch head, or to make the diff against main exactly equal a patch, no longer applies.',
    ...(v.reasons ? ['', 'A verdict on the old branch said (answer it in this build):', v.reasons] : []),
    '',
    '## The old branch change (against its merge base)',
    '```diff',
    old.diff.trimEnd(),
    '```',
    ...(repair ? ['', '## The repair (made on top of the old branch)', '```diff', repair, '```'] : []),
    '',
    '## The repair task as it was written (its acceptance lines still hold)',
    original,
  ].join('\n');
}

// Files the rebuild for one parked record. Returns { action: 'filed'|'skipped', reason?, newId? }.
function refile({ pipelineDir, file, repoRoot, domainsPath, reason, now = new Date() }) {
  const read = readJson(file);
  const record = read && reason ? { ...read, blockedReason: reason } : read;
  if (!record) return { action: 'skipped', reason: 'record cannot be read' };
  const paths = conflictPaths(record);
  if (!paths || !(record.stacked && record.stacked.branch)) return { action: 'skipped', reason: 'not a stacked conflict' };
  const branch = record.stacked.branch;
  const log = path.join(pipelineDir, LOG_NAME);
  const note = (row) => {
    fs.appendFileSync(log, `${JSON.stringify({ at: now.toISOString(), taskId: record.id, branch, ...row })}\n`);
    return row;
  };
  const skip = (reason) => note({ action: 'skipped', reason });
  const owner = findRecord(pipelineDir, branch.replace(/^agent\//, ''));
  if (owner && String(owner.title || '').startsWith(TITLE_PREFIX)) return skip('the branch is itself a rebuild: second conflict, left for the dev manager');
  let rows = [];
  try { rows = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { rows = []; }
  const earlier = rows.find((r) => r.action === 'filed' && r.branch === branch);
  if (earlier) return skip(`the branch is already rebuilt as ${earlier.newId}, left for the dev manager`);
  const old = branchDiff(repoRoot, branch, record.blockedReason);
  if (!old) return skip('no copy of the old branch can be read');

  const v = verdicts([record, owner]);
  const { queueAdhocTask } = require('./queue-adhoc-task.js');
  const { record: made } = queueAdhocTask({
    title: `${TITLE_PREFIX}${record.title}`,
    promptContext: { rawText: taskText({ record, paths, old, v }) },
    domain: record.domain,
    dependsOn: (record.dependsOn || []).filter((d) => d !== record.id),
    premiumPriority: record.premiumPriority,
    premiumSetBy: record.premiumSetBy,
    featureSlug: record.featureSlug,
    replaces: [record.id],
    generatedForRepoRoot: record.generatedForRepoRoot,
    ...(record.kind === 'friction' ? { kind: record.kind, blocks: record.blocks, severity: record.severity } : {}),
  }, { pipelineDir, domainsPath });

  // Archived in a month folder, not in _archived_no_action, and without `stacked`: both of those read as finished, which would release dependents and drop a critical mark before the rebuild merges.
  const dir = path.join(pipelineDir, 'queue', 'done', '_archived', now.toISOString().slice(0, 7));
  fs.mkdirSync(dir, { recursive: true });
  const { stacked, ...rest } = record;
  const archived = {
    ...rest,
    replacedStacked: stacked,
    terminalDisposition: 'replaced',
    links: [...(record.links || []), { kind: 'replaced-by', taskId: made.id, note: 'stacked branch conflicts with main' }],
    history: [...(record.history || []), { stage: 'replaced', at: now.toISOString(), detail: `rebuilt on main as ${made.id}; old branch ${branch} kept` }],
  };
  fs.writeFileSync(path.join(dir, path.basename(file)), `${JSON.stringify(archived, null, 2)}\n`);
  fs.unlinkSync(file);
  return note({ action: 'filed', newId: made.id, paths });
}

function main(argv = process.argv.slice(2), env = process.env) {
  const [pipelineDir, file] = argv;
  const domains = env.AGENT_MANAGER_DOMAINS_PATH || (pipelineDir && path.join(pipelineDir, 'task-domains.json'));
  if (pipelineDir && file === '--backlog') {
    for (const r of backlog({ pipelineDir, repoRoot: env.AGENT_MANAGER_REPO_ROOT, domainsPath: domains })) process.stdout.write(`[stacked-conflict-refile] backlog: ${r.action} ${r.newId || r.reason}\n`);
    return 0;
  }
  if (!pipelineDir || !file) { process.stderr.write('usage: node src/stacked-conflict-refile.js <pipelineDir> <record.json>\n'); return 2; }
  const repoRoot = env.AGENT_MANAGER_REPO_ROOT || (readJson(file) || {}).generatedForRepoRoot;
  const r = refile({ pipelineDir, file, repoRoot, domainsPath: domains });
  if (r.reason !== 'not a stacked conflict') process.stdout.write(`[stacked-conflict-refile] ${path.basename(file)}: ${r.action} ${r.newId || r.reason}\n`);
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { refile, backlog, conflictPaths };
