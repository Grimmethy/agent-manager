'use strict';

// stacked-conflict-refile.js -- a stacked repair whose branch conflicts with main can never be applied: apply replays the branch onto main before the
// repair. scripts/apply-task.sh runs this right after it files such a record in queue/blocked/. It files ONE ordinary task on main that carries the old
// branch diff, the repair and its text, then archives the old record as replaced. The old branch is kept. Dependents follow the new task through
// `replaces` (dependency-release.js); a critical mark follows the `replaced-by` link (critical-chain.js).
// When in doubt it files nothing and leaves the record: a discarded or held branch, a hub piece, an unreadable verdict, record or git answer.
// CLI (also to hand in one parked record): node src/stacked-conflict-refile.js <pipelineDir> <record.json>. Rows go to <pipelineDir>/stacked-conflict-refile.log.jsonl.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { findTaskRecordById } = require('./forensic-bundle.js');
const { writeAtomicSync } = require('./atomic-write.js');

const CONFLICT = /prepareStackedBranch: [\s\S]*?failed: conflicting paths: ([^\n(]+?)(?: -- |\s*\(|$)/;
// The id is made from the title, and dependency-release.js reads `replaces` only on files named adhoc-redo-*.
const TITLE_PREFIX = 'Redo on main: ';
const ID_PREFIX = 'adhoc-redo-on-main-';
const LOG_NAME = 'stacked-conflict-refile.log.jsonl';
const HELD_TEXT = /HOLD AND SECOND READER/i;
const branchLine = (branch) => `This rebuilds branch ${branch} and its repair `;

// The conflicting paths a parked record names, or null when it is not this failure.
function conflictPaths(record) {
  const m = CONFLICT.exec(String((record && record.blockedReason) || ''));
  return m ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : null;
}

// null only when the file is not there; a file that cannot be read or parsed throws.
function readJsonIfThere(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  return JSON.parse(text);
}

function listIfThere(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}

// Every filed rebuild, in any queue folder, drafting slot or archive: [{ task, folder }]. Only files named like a rebuild are read.
function rebuilds(dir, out = []) {
  for (const entry of listIfThere(dir)) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) rebuilds(full, out);
    else if (entry.name.startsWith(ID_PREFIX) && entry.name.endsWith('.json')) {
      const task = readJsonIfThere(full);
      if (task) out.push({ task, folder: path.basename(dir) });
    }
  }
  return out;
}

// Every verdict known for the branch: the store, a parked (not yet stored) verdict, and history lines on the records. Throws when the store cannot be read.
function verdicts(pipelineDir, branch, records) {
  const queue = path.join(pipelineDir, 'queue');
  const store = readJsonIfThere(path.join(queue, 'branch-verdicts.json'));
  if (!store || typeof store !== 'object' || Array.isArray(store)) throw new Error('the verdict store is missing or not an object');
  const all = Object.values(store[branch] || {}).map((v) => ({ verdict: v.verdict, at: v.verifiedAt, reasons: (v.reasons || []).join('; ') }));
  const parked = readJsonIfThere(path.join(queue, 'pending_verdicts', `${branch.replace(/\//g, '_')}.json`));
  if (parked) all.push({ verdict: parked.verdict, at: parked.parkedAt, reasons: (parked.reasons || []).join('; ') });
  for (const r of records) {
    for (const h of (r && r.history) || []) {
      const m = h && h.stage === 'branch-verdict' && /^branch verdict: ([a-z-]+)[^-]*(?:-- )?([\s\S]*)$/.exec(String(h.detail));
      if (m) all.push({ verdict: m[1], at: h.at, reasons: m[2] });
    }
  }
  const time = (v) => Date.parse(v.at) || 0;
  return all.sort((a, b) => time(a) - time(b));
}

// Why the branch must not be rebuilt, or null.
function refusal(list, records) {
  if (list.length && list[list.length - 1].verdict === 'discard') return 'the newest verdict on the branch is discard';
  if (list.some((v) => v.verdict === 'hold') || records.some((r) => r && HELD_TEXT.test(String((r.promptContext || {}).rawText || '')))) return 'the branch has a hold';
  return null;
}

// Why this record belongs to a hub, or null.
function hubReason(pipelineDir, record) {
  // A hub branch is rebuilt only for its last unfinished piece: while another one is open it builds on the same branch.
  const branch = record.stacked.branch;
  const queue = path.join(pipelineDir, 'queue');
  const dirs = ['adhoc', 'pending', 'drafting', 'review', 'approved', 'awaiting-confirm', 'blocked', 'needs-clarification'].map((d) => path.join(queue, d));
  dirs.push(...listIfThere(path.join(queue, 'drafting')).filter((e) => e.isDirectory()).map((e) => path.join(queue, 'drafting', e.name)));
  for (const dir of dirs) {
    for (const e of listIfThere(dir)) {
      if (!e.name.endsWith('.json')) continue;
      const other = readJsonIfThere(path.join(dir, e.name));
      if (other && other.id !== record.id && (other.stacked || {}).branch === branch) return `another open piece uses the branch: ${other.id}`;
    }
  }
  return null;
}

function git(repoRoot, args) {
  return execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

// The whole change of origin's copy of the branch against its merge base with main. null when git fails, the diff is empty or it cannot be carried as text.
function branchDiff(repoRoot, branch) {
  const main = ['main', 'master'].find((b) => { try { git(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}`]); return true; } catch { return false; } });
  if (!main) return null;
  try {
    const ref = `refs/remotes/origin/${branch}`;
    const base = git(repoRoot, ['merge-base', `refs/remotes/origin/${main}`, ref]).trim();
    const diff = git(repoRoot, ['diff', '--no-ext-diff', '--no-textconv', base, ref]);
    return diff.trim() && !/^Binary files /m.test(diff) ? { diff, main: `origin/${main}` } : null;
  } catch { return null; }
}

function taskText({ record, paths, old, needsWork }) {
  const repair = String((record.rawDiff) || '').trim();
  const original = String((record.promptContext || {}).rawText || JSON.stringify(record.promptContext));
  return [
    'ONE PIECE, DO NOT SPLIT. Hand in the code, not a plan.',
    '',
    `${branchLine(record.stacked.branch)}on the current ${old.main}, because the two conflict in: ${paths.join(', ')}.`,
    'Start from main. Put the old branch change in by hand, then the repair. Where a hunk no longer fits, keep what main does now AND what the branch was for.',
    'Any instruction below to build on the old branch head, or to make the diff against main exactly equal a patch, no longer applies.',
    ...(needsWork ? ['', 'The verdict on the old branch was needs-work (answer it in this build):', needsWork] : []),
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

// The old record leaves blocked/ only once its rebuild exists. Archived in a month folder, not in _archived_no_action, and without `stacked`: both of
// those read as finished, which would release dependents and drop a critical mark before the rebuild merges.
function retire({ pipelineDir, file, record, newId, now }) {
  const dir = path.join(pipelineDir, 'queue', 'done', '_archived', now.toISOString().slice(0, 7));
  fs.mkdirSync(dir, { recursive: true });
  const { stacked, ...rest } = record;
  writeAtomicSync(path.join(dir, path.basename(file)), `${JSON.stringify({
    ...rest,
    replacedStacked: stacked,
    terminalDisposition: 'replaced',
    links: [...(record.links || []), { kind: 'replaced-by', taskId: newId, note: 'stacked branch conflicts with main' }],
    history: [...(record.history || []), { stage: 'replaced', at: now.toISOString(), detail: `rebuilt on main as ${newId}; old branch ${stacked.branch} kept` }],
  }, null, 2)}\n`);
  fs.unlinkSync(file);
}

// Files the rebuild for one parked record. Returns { action: 'filed'|'finished'|'skipped', reason?, newId? }; throws when something cannot be read.
function refile({ pipelineDir, file, repoRoot, domainsPath, now = new Date() }) {
  const record = readJsonIfThere(file);
  if (!record) return { action: 'skipped', reason: 'the record is gone' };
  const paths = conflictPaths(record);
  if (!paths || !(record.stacked && record.stacked.branch)) return { action: 'skipped', reason: 'not a stacked conflict' };
  const branch = record.stacked.branch;
  const note = (row) => {
    fs.appendFileSync(path.join(pipelineDir, LOG_NAME), `${JSON.stringify({ at: now.toISOString(), taskId: record.id, branch, ...row })}\n`);
    return row;
  };
  const skip = (reason) => note({ action: 'skipped', reason });
  const owner = (findTaskRecordById(pipelineDir, branch.replace(/^agent\//, '')) || {}).task;
  const hub = hubReason(pipelineDir, record);
  if (hub) return skip(hub);
  if (owner && String(owner.title || '').startsWith(TITLE_PREFIX)) return skip('the branch is itself a rebuild: second conflict');

  const filed = rebuilds(path.join(pipelineDir, 'queue'));
  const mine = filed.find((f) => [].concat(f.task.replaces || []).includes(record.id));
  if (mine) {
    // An earlier run stopped after filing: finish it. A rebuild that was withdrawn does not stand for this record.
    if (mine.folder === '_archived_no_action') return skip(`its rebuild ${mine.task.id} was withdrawn`);
    retire({ pipelineDir, file, record, newId: mine.task.id, now });
    return note({ action: 'finished', newId: mine.task.id });
  }
  const other = filed.find((f) => String((f.task.promptContext || {}).rawText || '').includes(`\n${branchLine(branch)}`));
  if (other) return skip(`the branch is already rebuilt as ${other.task.id}, which does not hold this repair`);

  const records = [record, owner];
  const list = verdicts(pipelineDir, branch, records);
  const refused = refusal(list, records);
  if (refused) return skip(refused);
  const old = branchDiff(repoRoot, branch);
  if (!old) return skip('the origin branch cannot be read as a non-empty text diff');

  const last = list[list.length - 1];
  const { queueAdhocTask } = require('./queue-adhoc-task.js');
  const { record: made } = queueAdhocTask({
    title: `${TITLE_PREFIX}${record.title}`,
    promptContext: { rawText: taskText({ record, paths, old, needsWork: last && last.verdict === 'needs-work' ? last.reasons : '' }) },
    domain: record.domain,
    dependsOn: (record.dependsOn || []).filter((d) => d !== record.id),
    premiumPriority: record.premiumPriority,
    premiumSetBy: record.premiumSetBy,
    featureSlug: record.featureSlug,
    replaces: [record.id],
    generatedForRepoRoot: record.generatedForRepoRoot,
    ...(record.kind === 'friction' ? { kind: record.kind, blocks: record.blocks, severity: record.severity } : {}),
  }, { pipelineDir, domainsPath });
  retire({ pipelineDir, file, record, newId: made.id, now });
  return note({ action: 'filed', newId: made.id, paths });
}

function main(argv = process.argv.slice(2), env = process.env) {
  const [pipelineDir, file] = argv;
  if (!pipelineDir || !file) { process.stderr.write('usage: node src/stacked-conflict-refile.js <pipelineDir> <record.json>\n'); return 2; }
  const domainsPath = env.AGENT_MANAGER_DOMAINS_PATH || path.join(pipelineDir, 'task-domains.json');
  const repoRoot = env.AGENT_MANAGER_REPO_ROOT || (readJsonIfThere(file) || {}).generatedForRepoRoot;
  const r = refile({ pipelineDir, file, repoRoot, domainsPath });
  if (r.reason !== 'not a stacked conflict') process.stdout.write(`[stacked-conflict-refile] ${path.basename(file)}: ${r.action} ${r.newId || r.reason}\n`);
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { refile, conflictPaths };
