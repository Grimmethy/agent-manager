'use strict';

// A piece whose text says to CREATE a file that is already on the base branch is not drafted (feature 'a-piece-whose-work-already-exists-is-closed...', FF-1).
// Seen three times on 2026-11-30 and 2026-12-01: a hub piece 'create src/size-refactor-filer.js' was split, re-split and rebuilt by lanes (and sat 22 hours
// parked) although that module had been merged a day earlier.
//
// Deterministic, no model call. It fires at the START of a draft (before the plan pass, the orient pass and any model call) for an adhoc task. The question is
// asked of git (ls-tree of origin/<base>), never of the working copy. The rule is deliberately narrow, so it cannot close a piece that still has work:
//   - every repo path the text names (a path with a folder and a source extension) must be one the text says to CREATE ('create', 'add', 'new file', 'write'
//     on the same line, before the path, and no 'modify', 'edit', 'update', 'change', 'extend', 'wire', 'call', 'rename', 'remove', 'delete', 'replace'
//     word on that line before it), AND every one of them must already exist on the base;
//   - a piece that names any other path (one it only reads, or edits) is never closed: it may still have work.
//
// Mode: AGENT_MANAGER_CLOSE_EXISTING = off | dry-run | on, default dry-run. dry-run writes a history line and a row in closures.jsonl (shared instances dir) and
// goes on drafting as before; on does not draft: the draft returns blocked with the reason 'no change needed: <file> is already on <base>' (the record parks
// with that exact reason, one requeue or archive away from anything else), and writes the same history line and row. off does nothing.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const LEDGER = 'closures.jsonl';
const PATH_RE = /(?<![\w./-])((?:[\w.-]+\/)+[\w.-]+\.(?:js|mjs|cjs|ts|py|json|md|sh|html|css|yml|yaml))(?![\w-])/g;
const CREATE_RE = /\b(create|creates|add|adds|new file|write|writes|build|builds)\b/i;
const OTHER_RE = /\b(modify|modifies|edit|edits|update|updates|change|changes|extend|extends|wire|wires|call|calls|rename|renames|remove|removes|delete|deletes|replace|replaces|fix|fixes|read|reads|import|imports|require|requires|register|registers)\b/i;

// Unset or empty -> 'dry-run' (the documented default). Any other value that is not off/on/dry-run throws: a misspelt mode must not silently become dry-run.
function mode(env = process.env) {
  const raw = String(env.AGENT_MANAGER_CLOSE_EXISTING || '').trim();
  if (raw === '') return 'dry-run';
  const m = raw.toLowerCase();
  if (m === 'off' || m === 'on' || m === 'dry-run') return m;
  throw new Error(`AGENT_MANAGER_CLOSE_EXISTING has unrecognised value '${raw}' (expected off, on or dry-run)`);
}

// -> { create: [paths], other: [paths] } from the lines of a task's text. A path counts as a create target when a create word precedes it on its line and
// no other-change word does; every other path the text names is 'other'. Lines starting with '#' or inside a 'Files:' line are read like any other.
function targetsOf(text) {
  const create = [];
  const other = [];
  for (const line of String(text || '').split('\n')) {
    PATH_RE.lastIndex = 0;
    let m;
    while ((m = PATH_RE.exec(line)) !== null) {
      const before = line.slice(0, m.index);
      const p = m[1].replace(/^\.\//, '');
      const createIdx = before.search(CREATE_RE);
      const isCreate = createIdx >= 0 && !OTHER_RE.test(before.slice(createIdx));
      const list = isCreate ? create : other;
      if (!list.includes(p)) list.push(p);
    }
  }
  return { create, other: other.filter((p) => !create.includes(p)) };
}

// Pure. exists(path) -> boolean for the BASE branch. -> { close: boolean, files, reason }.
function decide(text, exists) {
  const { create, other } = targetsOf(text);
  if (!create.length) return { close: false, reason: 'no create target named' };
  if (other.length) return { close: false, reason: `names other paths that may still need work: ${other.slice(0, 3).join(', ')}` };
  const missing = create.filter((p) => !exists(p));
  if (missing.length) return { close: false, reason: `${missing[0]} is not on the base yet` };
  return { close: true, files: create, reason: `all ${create.length} create target(s) are already on the base` };
}

function git(repoRoot, args) {
  const r = spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', timeout: 30000 });
  if (r.error) {
    // A spawn failure or timeout is not the same as a missing ref (a non-zero exit): callers must not read it as absent.
    const e = new Error(`git ${args.join(' ')} failed: ${r.error.code || r.error.message}`);
    e.gitError = true;
    throw e;
  }
  return r.status === 0 ? r.stdout : null;
}

// The base: origin/master or origin/main, whichever the repo has. -> { ref, exists(path) } or null when neither can be read.
function baseReader(repoRoot, gitFn = git) {
  for (const base of ['master', 'main']) {
    if (gitFn(repoRoot, ['rev-parse', '--verify', '--quiet', `origin/${base}`]) !== null) {
      return { base, exists: (p) => { const out = gitFn(repoRoot, ['ls-tree', '--name-only', `origin/${base}`, '--', p]); return out !== null && out.split('\n').includes(p); } };
    }
  }
  return null;
}

function ledgerPath(env = process.env) {
  const dir = String(env.AGENT_MANAGER_INSTANCES_DIR || '').trim() || require('./instances-dir.js').sharedInstancesDir(env.AGENT_MANAGER_PIPELINE_DIR || process.cwd());
  return path.join(dir, LEDGER);
}

// The whole check for one task. Throws only on an unrecognised AGENT_MANAGER_CLOSE_EXISTING (see mode()); every other failure is swallowed. -> null when nothing applies (mode off, not an adhoc task, a rule says no, git unreadable), else
// { mode, close, files, base, reason, text } for the caller to act on. The row is written here (dry-run and on alike).
function checkTask(task, { repoRoot, env = process.env, gitFn = git, now = () => new Date() } = {}) {
  // Outside the try below on purpose: an unrecognised AGENT_MANAGER_CLOSE_EXISTING must surface to the caller, not be swallowed as null.
  const m = mode(env);
  try {
    if (m === 'off' || !task || (task.source && task.source !== 'adhoc')) return null;
    const text = (task.promptContext && task.promptContext.rawText) || '';
    const reader = baseReader(repoRoot, gitFn);
    if (!reader) return null;
    const d = decide(text, reader.exists);
    if (!d.close) return null;
    const result = { mode: m, close: true, files: d.files, base: reader.base, reason: `no change needed: ${d.files.join(', ')} ${d.files.length === 1 ? 'is' : 'are'} already on ${reader.base}` };
    try {
      const file = ledgerPath(env);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${JSON.stringify({ at: now().toISOString(), taskId: task.id || null, mode: m, action: m === 'on' ? 'parked' : 'would-park', files: d.files, base: reader.base, reason: result.reason })}\n`);
    } catch (_) { /* the ledger is best-effort */ }
    return result;
  } catch (err) {
    // Only git failures are recorded here, so a skipped check can be found afterwards in the ledger. Every other failure still returns null silently.
    if (err && err.gitError && task) {
      try {
        const file = ledgerPath(env);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, `${JSON.stringify({ at: now().toISOString(), taskId: task.id || null, mode: m, action: 'skipped-git-error', reason: err.message })}\n`);
      } catch (_) { /* the ledger is best-effort */ }
    }
    return null;
  }
}

// Pure. Returns a close payload for a given record identifier.
function closeRecord(recordId) {
  return { status: 'closed', recordId };
}

module.exports = { checkTask, decide, targetsOf, baseReader, mode, ledgerPath, LEDGER, closeRecord };
