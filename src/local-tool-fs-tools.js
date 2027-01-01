'use strict';

// local-tool-fs-tools.js -- extracted from src/local-tool-client.js ([[hub-task-integration]] node-module decompose).

const path = require('path');
const os = require('os');
const fs = require('fs');
const { execFileSync, spawnSync } = require('child_process');
const { getConfig } = require('./config.js');
const { wrapWithSandbox } = require('./sandbox.js');
const { isSecretLookingPath } = require('./accessible-roots.js');
const { listProjects } = require('./chat-projects.js');
const { STUCK, ENDED_STATUS } = require('./command-supervise.js');
const { readPluginsManifest, enabledRegisterPaths } = require('./plugins-manifest.js');

const MAX_READ_FILE_CHARS = 8000;

const READ_FILE_DEFAULT_LINES = 400;

const READ_FILE_MAX_LINES = 800;

// The chat's fixed limit per run_bash command.
const CHAT_BASH_TIMEOUT_MS = 30_000;

// A drafting or escalation command has NO time limit: it is ended only when it is stuck (src/command-supervise.js: no output and no I/O across one window).
// AGENT_MANAGER_DRAFT_COMMAND_STALL_MS sets the window; unset, it is the number that used to be the fixed limit, now only how often the question is asked.
const COMMAND_SUPERVISE = path.join(__dirname, 'command-supervise.js');

function draftCommandStallMs(env = process.env) {
  const n = Number.parseInt(env.AGENT_MANAGER_DRAFT_COMMAND_STALL_MS, 10);
  return Number.isFinite(n) && n > 0 ? n : CHAT_BASH_TIMEOUT_MS;
}

const MAX_BASH_OUTPUT_CHARS = 8000;

// list_directory returns at most this many entries per call (2026-10-25: one call on a 3876-entry archive folder returned ~457k characters and overflowed the
// model's context window); the result says how to page (offset) or narrow (prefix).
const LIST_DIR_MAX_ENTRIES = 200;

const APPLY_LOCK_PATH = path.join(os.homedir(), '.local', 'state', 'agent-manager', 'locks', 'apply-task.lock');

// The apply lock file to take now. AGENT_MANAGER_LOCK_DIR overrides the folder (tests use it so they never hold the machine's real merge
// lock), read on every call; an empty value counts as unset. Same rule as _acquire_apply_lock in python/dashboard/app_source_plugin_helpers.py.
function applyLockPath(env = process.env) {
  const dir = env.AGENT_MANAGER_LOCK_DIR;
  return typeof dir === 'string' && dir !== '' ? path.join(dir, 'apply-task.lock') : APPLY_LOCK_PATH;
}

const APPLY_LOCK_CHILD_FD = 3;

const RISKY_GIT_COMMAND_RE = /\bgit\s+(merge\b|push\b)/;

function resolveInsideRepo(repoRoot, relPath) {
  const rootResolved = path.resolve(repoRoot);
  const full = path.resolve(repoRoot, relPath || '');
  if (full !== rootResolved && !full.startsWith(rootResolved + path.sep)) return null;
  return full;
}

// The containment check is on the REAL path: a draft can make a link inside its own checkout, and these tools run on the host, outside its sandbox.
// Returns the path inside a root after following every link in the deepest part that exists, or null when it lands outside every root or cannot be followed.
function realInsideRoots(roots, full) {
  let existing = full;
  for (;;) {
    try { fs.lstatSync(existing); break; } catch { /* not there yet */ }
    if (path.dirname(existing) === existing) return null;
    existing = path.dirname(existing);
  }
  let real;
  try { real = path.join(fs.realpathSync(existing), path.relative(existing, full)); } catch { return null; }   // a dangling link
  for (const r of roots) {
    let realRoot;
    try { realRoot = fs.realpathSync(r); } catch { realRoot = r; }
    if (real === realRoot || real.startsWith(realRoot + path.sep)) return path.relative(realRoot, real);
  }
  return null;
}

function resolveInsideRoots(allowedRoots, p) {
  const roots = allowedRoots.map((r) => path.resolve(r));
  let full;
  let root;
  if (p && path.isAbsolute(p)) {
    full = path.resolve(p);
    root = roots.find((r) => full === r || full.startsWith(r + path.sep));
    if (!root) return null;
  } else {
    root = roots[0];
    full = path.resolve(root, p || '');
    if (full !== root && !full.startsWith(root + path.sep)) return null;
  }
  const realRelative = realInsideRoots(roots, full);
  if (realRelative === null) return null;
  return { full, root, inGitFolder: realRelative.split(path.sep).includes('.git') };
}

function rootsAndArgs(a, b) {
  return Array.isArray(a)
    ? { roots: a, args: b || {} }
    : { roots: [getConfig().repoRoot], args: a || {} };
}

function boundWindow(lines, off, endLine) {
  const whole = lines.slice(off - 1, endLine).join('\n');
  if (whole.length <= MAX_READ_FILE_CHARS) return { slice: whole, truncated: false, returnedThrough: endLine };
  let used = 0;
  let kept = 0;
  for (let i = off - 1; i < endLine; i += 1) {
    const add = lines[i].length + (kept ? 1 : 0);
    if (used + add > MAX_READ_FILE_CHARS) break;
    used += add;
    kept += 1;
  }
  if (kept === 0) {
    return {
      slice: `${lines[off - 1].slice(0, MAX_READ_FILE_CHARS)}\n...[truncated: slice exceeded ${MAX_READ_FILE_CHARS} chars, narrow the line window]`,
      truncated: true,
      returnedThrough: off,
    };
  }
  const returnedThrough = off + kept - 1;
  return {
    slice: `${lines.slice(off - 1, returnedThrough).join('\n')}\n...[truncated: slice exceeded ${MAX_READ_FILE_CHARS} chars after line ${returnedThrough}; continue with offset=${returnedThrough + 1}]`,
    truncated: true,
    returnedThrough,
  };
}

// The sibling-credential rule is asked of the path as written AND of the real path behind it, so no name for a file leads around it.
function siblingSecret(readOnlyRoots, full) {
  if (!Array.isArray(readOnlyRoots) || !readOnlyRoots.length) return false;
  const real = realOrResolved(full);
  return [full, real].some((p) => inReadOnlyRoot([...readOnlyRoots, ...readOnlyRoots.map(realOrResolved)], p) && isSecretLookingPath(p));
}

// readOnlyRoots (the implement pass's sibling repos): the optional list of roots in `allowedRoots` that are read-only. Absent for every other caller.
function inReadOnlyRoot(readOnlyRoots, full) {
  if (!Array.isArray(readOnlyRoots) || !readOnlyRoots.length) return false;
  return readOnlyRoots.some((r) => { const root = path.resolve(r); return full === root || full.startsWith(root + path.sep); });
}

function readFileTool(a, b) {
  const { roots: allowedRoots, args } = rootsAndArgs(a, b);
  const relPath = args.path;
  if (typeof relPath !== 'string' || !relPath.trim()) {
    return { error: 'read_file requires a non-empty "path" argument' };
  }
  const resolved = resolveInsideRoots(allowedRoots, relPath);
  if (!resolved) {
    return { error: `path is not inside any accessible repo, refusing to read: ${relPath}` };
  }
  const { full } = resolved;
  if (siblingSecret(args.readOnlyRoots, full)) {
    return { error: `refusing to read a credential-looking file in a read-only sibling repo: ${relPath}` };
  }
  let raw;
  try {
    raw = fs.readFileSync(full, 'utf8');
  } catch (e) {
    return { error: `could not read ${relPath}: ${e.message}` };
  }

  const lines = raw.split('\n');
  const totalLines = lines.length;
  const windowGiven = args.offset != null || args.limit != null;

  let offset = Number.isFinite(args.offset) ? Math.floor(args.offset) : 1;
  if (offset < 1) offset = 1;
  let limit = Number.isFinite(args.limit) ? Math.floor(args.limit) : READ_FILE_DEFAULT_LINES;
  if (limit < 1) limit = 1;
  if (limit > READ_FILE_MAX_LINES) limit = READ_FILE_MAX_LINES;

  // offset past EOF -> empty content, but still report totalLines so the model can retry.
  if (offset > totalLines) {
    return { path: relPath, content: '', offset, limit, totalLines, nextOffset: null, truncated: false };
  }

  const endLine = Math.min(totalLines, offset - 1 + limit);
  // Hard char ceiling still applies to the slice itself (a file with pathological line
  // lengths must not blow the payload). If it bites, only whole lines that fit are returned.
  const { slice, truncated, returnedThrough } = boundWindow(lines, offset, endLine);
  const nextOffset = returnedThrough < totalLines ? returnedThrough + 1 : null;

  const out = { path: relPath, content: slice, offset, limit, totalLines, nextOffset, truncated };
  if (!windowGiven && nextOffset != null) {
    out.notice = `file has ${totalLines} lines; showing 1-${returnedThrough}. Re-call read_file with offset=${nextOffset} to page further (and limit=N, up to ${READ_FILE_MAX_LINES}).`;
  } else if (nextOffset != null) {
    out.notice = `showing lines ${offset}-${returnedThrough} of ${totalLines}. Re-call with offset=${nextOffset} for the next window.`;
  }
  return out;
}

function listDirectoryTool(a, b) {
  const { roots: allowedRoots, args } = rootsAndArgs(a, b);
  const relPath = args.path;
  const target = typeof relPath === 'string' && relPath.trim() ? relPath : '.';
  const resolved = resolveInsideRoots(allowedRoots, target);
  if (!resolved) {
    return { error: `path is not inside any accessible repo, refusing to list: ${target}` };
  }
  const { full } = resolved;
  const siblingRead = inReadOnlyRoot([...(args.readOnlyRoots || []), ...(args.readOnlyRoots || []).map(realOrResolved)], realOrResolved(full));
  if (siblingSecret(args.readOnlyRoots, full)) {
    return { error: `refusing to list a credential-looking path in a read-only sibling repo: ${target}` };
  }
  let entries;
  try {
    entries = fs.readdirSync(full, { withFileTypes: true });
  } catch (e) {
    return { error: `could not list ${target}: ${e.message}` };
  }
  if (siblingRead) entries = entries.filter((e) => !isSecretLookingPath(e.name));
  // Names and kind only -- deliberately not a recursive full-tree dump (see this file's
  // own header: keep this simple, list_directory is one shallow level per call).
  // Sorted by name (code-unit order) so the page order is stable; an optional `prefix` keeps only names that start with it; one page is at most
  // LIST_DIR_MAX_ENTRIES entries from `offset`, and `truncated` / `nextOffset` / `note` say how to get the rest.
  const prefix = typeof args.prefix === 'string' ? args.prefix : '';
  const offset = Number.isFinite(Number(args.offset)) && Number(args.offset) > 0 ? Math.trunc(Number(args.offset)) : 0;
  const all = entries
    .filter((e) => !prefix || e.name.startsWith(prefix))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const page = all.slice(offset, offset + LIST_DIR_MAX_ENTRIES);
  const truncated = all.length > offset + page.length;
  const result = {
    path: target,
    entries: page.map((e) => ({ name: e.name, type: e.isDirectory() ? 'directory' : 'file' })),
    totalEntries: all.length,
    truncated,
    nextOffset: truncated ? offset + page.length : null,
  };
  if (truncated) {
    result.note = `Listing capped at ${LIST_DIR_MAX_ENTRIES} entries (${all.length} match). Pass offset=${offset + page.length} to read the next page, prefix=<start of a name> to narrow it, `
      + 'or use grep_codebase or a more specific path.';
  }
  return result;
}

function listRootsTool(a, readOnlyRoots = []) {
  const roots = Array.isArray(a) ? a : [getConfig().repoRoot];
  // Look up project labels for each root so the model can tell which repo it is --
  // without this, a task for feature-forge would show /tmp/agent-manager-adhoc-worktree-*
  // and misread the path as the wrong repo. Falls back to the basename when no project
  // is registered (shouldn't happen for real roots, but defensive).
  const projects = listProjects({});
  const primary = roots[0];
  return {
    primary,
    roots: roots.map((r, i) => {
      const isReadOnly = readOnlyRoots.includes(r);
      // Find the project label for this root (match by realpath to handle path aliases)
      const rReal = require('fs').realpathSync(r);
      const project = projects.find((p) => require('fs').realpathSync(p.repoRoot) === rReal);
      const projectLabel = project?.label || path.basename(r);
      return {
        path: r,
        name: path.basename(r),
        primary: !isReadOnly && i === 0,
        readOnly: isReadOnly,
        projectLabel,
        description: isReadOnly ? `Read-only sibling: ${projectLabel}` : (i === 0 ? `Primary root for ${projectLabel}` : `Secondary root: ${projectLabel}`),
      };
    }),
  };
}

function capBashOutput(text) {
  const s = (text || '').toString();
  if (s.length <= MAX_BASH_OUTPUT_CHARS) return { text: s, truncated: false };
  return {
    text: `${s.slice(0, MAX_BASH_OUTPUT_CHARS)}\n...[truncated: output exceeded ${MAX_BASH_OUTPUT_CHARS} chars, narrow the command (e.g. pipe through head/tail/grep) and retry]`,
    truncated: true,
  };
}

function readOnlySiblingHit(readOnlyRoots, relPath) {
  return path.isAbsolute(relPath) && inReadOnlyRoot(readOnlyRoots, path.resolve(relPath));
}

function writeFileTool(a, b) {
  const { roots: allowedRoots, args } = rootsAndArgs(a, b);
  const { path: relPath, content } = args;
  if (typeof relPath !== 'string' || !relPath.trim()) {
    return { error: 'write_file requires a non-empty "path" argument' };
  }
  const resolved = resolveInsideRoots(allowedRoots, relPath);
  if (!resolved) {
    if (readOnlySiblingHit(args.readOnlyRoots, relPath)) return { error: `${relPath} is in a read-only sibling repo, refusing to write it. Writes are limited to this task's own checkout.` };
    return { error: `path is not inside any accessible repo, refusing to write: ${relPath}` };
  }
  if (resolved.inGitFolder) return { error: `${relPath} is git's own data, refusing to write it` };
  const { full } = resolved;
  try {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof content === 'string' ? content : '');
  } catch (e) {
    console.error(`[local-tool-client] write failed ${full}: ${e.message}`, e.stack);
    return { error: `could not write ${relPath}: ${e.message}` };
  }
  return { path: relPath, written: true };
}

// Tiered edit_file matching (2026-10-18, brain-dump 1890, harness-derived): when the exact `find` misses,
// try the fallback tiers the competition harness uses (adk_eval_core/editing/edit.py) -- a line-window match
// that ignores trailing whitespace, then indentation (the replacement is re-indented to the file's own
// indentation), then the same on JSON-unescaped text (models that send `\n` / `\"` literally). The harness's
// regex tier is not ported. Every tier keeps the uniqueness rule: more than one hit is not applied.
//
// Applying a fallback is ON by default since 2026-11-10; AGENT_MANAGER_EDIT_FILE_TIERS=off (or 0/false) disables it. Off, an exact miss still
// runs the tiers as a SHADOW PROBE: the would-be strategy is attached to the error result as a non-enumerable
// `matchProbe`, which the tool-loop audit records but JSON.stringify (what the model sees) leaves out. Measured
// when this was written (tool-loop audit, 2026-10-18): 3 of 54 edit_file calls missed, cause unknown -- the probe
// counts are what should decide switching the tiers on.
function editTiersEnabled() {
  const v = String(process.env.AGENT_MANAGER_EDIT_FILE_TIERS || '').trim().toLowerCase();
  return !(v === 'off' || v === '0' || v === 'false');
}

// Closest-match hint for a miss no tier rescued (2026-11-10, ornith turn analysis: 7.7% of edit_file calls missed and
// the model re-read the whole file after 59% of them, one wasted turn each; the tiers above rescue only ~14%). Ranks
// the file's lines by bigram Dice similarity to the first non-blank line of `find` and returns up to HINT_LINES lines
// around the best one, numbered, within HINT_MAX_CHARS. Returns '' when no line is similar enough (an unrelated edit
// gets no hint). Pure text, no dependencies. AGENT_MANAGER_EDIT_FILE_TIERS=off also turns the hint off.
const HINT_MIN_SIMILARITY = 0.6;
const HINT_LINES = 6;
const HINT_MAX_CHARS = 600;
const HINT_LINE_CHARS = 160;

function bigrams(text) {
  const t = text.replace(/\s+/g, ' ').trim().slice(0, 400);
  const out = new Map();
  for (let i = 0; i < t.length - 1; i += 1) {
    const g = t.slice(i, i + 2);
    out.set(g, (out.get(g) || 0) + 1);
  }
  return { grams: out, size: Math.max(0, t.length - 1) };
}

function diceSimilarity(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const [g, n] of a.grams) shared += Math.min(n, b.grams.get(g) || 0);
  return (2 * shared) / (a.size + b.size);
}

function closestMatchHint(content, find) {
  const target = find.split(/\r?\n/).find((l) => l.trim());
  if (!target || target.trim().length < 6) return '';
  const want = bigrams(target);
  const lines = content.split(/\r?\n/);
  let best = -1;
  let bestScore = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    const score = diceSimilarity(want, bigrams(lines[i]));
    if (score > bestScore) { bestScore = score; best = i; }
  }
  if (best < 0 || bestScore < HINT_MIN_SIMILARITY) return '';
  const from = Math.max(0, best - 1);
  const to = Math.min(lines.length, from + HINT_LINES);
  let out = '';
  for (let i = from; i < to; i += 1) {
    const row = `${i + 1}| ${lines[i].slice(0, HINT_LINE_CHARS)}\n`;
    if (out.length + row.length > HINT_MAX_CHARS) break;
    out += row;
  }
  return out ? `\nClosest text in the file (line ${best + 1} is the best match; copy from here, do not re-read the whole file):\n${out.trimEnd()}` : '';
}

function splitKeepEnds(text) {
  const out = [];
  const re = /[^\n]*\n|[^\n]+$/g;
  let m;
  while ((m = re.exec(text)) !== null) { if (m[0] === '') break; out.push(m[0]); }
  return out;
}

const stripEol = (l) => l.replace(/\r?\n$/, '');
const leadingWs = (l) => /^[ \t]*/.exec(l)[0];
const minIndent = (lines) => {
  const ns = lines.filter((l) => l.trim());
  return ns.length ? Math.min(...ns.map((l) => leadingWs(l).length)) : 0;
};

// The unique line window `find` matches once whitespace is relaxed, or { count > 1 } / null.
function flexibleMatch(content, find) {
  const findLines = find.replace(/\r?\n$/, '').split(/\r?\n/);
  if (!findLines.some((l) => l.trim())) return null;
  const lines = splitKeepEnds(content);
  const n = findLines.length;
  for (const [strategy, norm] of [['flexible-rstrip', (l) => l.replace(/\s+$/, '')], ['flexible-strip', (l) => l.trim()]]) {
    const want = findLines.map(norm);
    const hits = [];
    for (let i = 0; i + n <= lines.length; i += 1) {
      let ok = true;
      for (let k = 0; k < n; k += 1) if (norm(stripEol(lines[i + k])) !== want[k]) { ok = false; break; }
      if (ok) { hits.push(i); i += n - 1; }
    }
    if (hits.length) return { strategy, count: hits.length, startLine: hits[0], lines, n, findLines };
  }
  return null;
}

// Replacement text for the matched window, re-indented to the window's own indentation (plus the replacement's
// indent relative to `find`), with the window's line ending and trailing newline.
function reindentReplacement(window, findLines, replace) {
  const eol = window.some((l) => l.endsWith('\r\n')) ? '\r\n' : '\n';
  const newLines = replace.replace(/\r?\n$/, '').split(/\r?\n/);
  if (replace === '') return '';
  const base = leadingWs(window.find((l) => l.trim() && leadingWs(l).length === minIndent(window.map(stripEol))) || window[0]);
  const delta = Math.max(0, minIndent(newLines) - minIndent(findLines));
  const ref = minIndent(newLines);
  const body = newLines.map((l) => (l.trim() ? base + ' '.repeat(delta) + l.slice(ref) : '')).join(eol);
  const last = window[window.length - 1];
  return last.endsWith('\n') ? body + eol : body;
}

function applyFlexible(content, find, replace) {
  const m = flexibleMatch(content, find);
  if (!m) return null;
  if (m.count > 1) return { ambiguous: m.count, strategy: m.strategy };
  const window = m.lines.slice(m.startLine, m.startLine + m.n);
  const before = m.lines.slice(0, m.startLine).join('');
  const after = m.lines.slice(m.startLine + m.n).join('');
  return { updated: before + reindentReplacement(window, m.findLines, replace) + after, strategy: m.strategy };
}

// `s` with one JSON string-escape layer removed, only when it carries literal escapes and no real newline.
function unescapeJsonText(s) {
  if (typeof s !== 'string' || s.includes('\n') || !/\\[nt"\\]/.test(s)) return null;
  try { return JSON.parse(`"${s.replace(/(^|[^\\])"/g, '$1\\"')}"`); } catch { return null; }
}

// The first fallback tier that hits: { updated, strategy } (unique), { ambiguous, strategy }, or null.
function tryFallbackTiers(content, find, replace) {
  const flex = applyFlexible(content, find, replace);
  if (flex) return flex;
  const uFind = unescapeJsonText(find);
  if (uFind === null) return null;
  const uReplace = unescapeJsonText(replace || '') ?? (replace || '');
  const exactHits = content.split(uFind).length - 1;
  if (exactHits === 1) return { updated: content.replace(uFind, () => uReplace), strategy: 'unescaped' };
  if (exactHits > 1) return { ambiguous: exactHits, strategy: 'unescaped' };
  const uFlex = applyFlexible(content, uFind, uReplace);
  return uFlex ? { ...uFlex, strategy: `unescaped+${uFlex.strategy}` } : null;
}

function editFileTool(a, b) {
  const { roots: allowedRoots, args } = rootsAndArgs(a, b);
  const { path: relPath, find, replace } = args;
  if (typeof relPath !== 'string' || !relPath.trim()) {
    return { error: 'edit_file requires a non-empty "path" argument' };
  }
  if (typeof find !== 'string' || find === '') {
    return { error: 'edit_file requires a non-empty "find" argument' };
  }
  const resolved = resolveInsideRoots(allowedRoots, relPath);
  if (!resolved) {
    if (readOnlySiblingHit(args.readOnlyRoots, relPath)) return { error: `${relPath} is in a read-only sibling repo, refusing to edit it. Writes are limited to this task's own checkout.` };
    return { error: `path is not inside any accessible repo, refusing to edit: ${relPath}` };
  }
  if (resolved.inGitFolder) return { error: `${relPath} is git's own data, refusing to edit it` };
  const { full } = resolved;
  let content;
  try {
    content = fs.readFileSync(full, 'utf8');
  } catch (e) {
    return { error: `could not read ${relPath}: ${e.message}` };
  }
  if (!content.includes(find)) {
    const fallback = tryFallbackTiers(content, find, replace);
    if (fallback && fallback.updated != null && editTiersEnabled()) {
      try {
        fs.writeFileSync(full, fallback.updated);
      } catch (e) {
        return { error: `could not write ${relPath}: ${e.message}` };
      }
      return { path: relPath, edited: true, matchStrategy: fallback.strategy };
    }
    const hint = editTiersEnabled() ? closestMatchHint(content, find) : '';
    const miss = { error: `"find" text not found verbatim in ${relPath} -- no change made. Re-read the file and match it exactly.${hint}` };
    // Shadow probe (see the tier block's header): audit-only, invisible to JSON.stringify and so to the model.
    if (fallback) Object.defineProperty(miss, 'matchProbe', { value: fallback.updated != null ? fallback.strategy : `${fallback.strategy}-ambiguous`, enumerable: false });
    return miss;
  }
  const occurrences = content.split(find).length - 1;
  if (occurrences > 1) {
    return { error: `"find" text matches ${occurrences} places in ${relPath} -- make it unique (include more surrounding context) before editing.` };
  }
  // Function replacer: a string replacement would interpret `$$`/`$&`/`` $` ``/`$'`/`$<n>`
  // in `replace` (e.g. a regex literal ending `(.+)$` inside a template string). Substitute
  // verbatim. Uniqueness already enforced just above.
  const replacement = replace || '';
  const updated = content.replace(find, () => replacement);
  try {
    fs.writeFileSync(full, updated);
  } catch (e) {
    return { error: `could not write ${relPath}: ${e.message}` };
  }
  return { path: relPath, edited: true };
}

function withApplyLock(fn, lockPath = applyLockPath()) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const fd = fs.openSync(lockPath, 'w');
  try {
    execFileSync('flock', [String(APPLY_LOCK_CHILD_FD)], { stdio: ['ignore', 'ignore', 'ignore', fd] });
    return fn();
  } finally {
    fs.closeSync(fd);
  }
}

// The projects registry file: AGENT_MANAGER_PROJECTS_REGISTRY_PATH, else projects.json at the package root. Read and named in the log line.
function projectsRegistryPath() {
  return process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH || path.join(__dirname, '..', 'projects.json');
}

// Set once the first time the registry is unreadable, so a process logs that once, not per command.
let registryWarned = false;
function noteRegistryUnreadable(err) {
  if (registryWarned) return;
  registryWarned = true;
  console.error(`[agent-manager] projects registry unreadable at ${projectsRegistryPath()}: ${err && err.message}. Shell commands will wait for each other on the machine-wide apply lock until it is fixed.`);
}
function resetForTests() {
  registryWarned = false;
}

// Every live checkout the pipeline knows: projects.json repoRoots, enabled plugin repos, and the package's own checkout. THROWS when the
// registry cannot be read or is not a list -- the caller then cannot tell a lane worktree from a live checkout and takes the lock.
function readRegisteredRoots() {
  const parsed = JSON.parse(fs.readFileSync(projectsRegistryPath(), 'utf8'));
  if (!Array.isArray(parsed)) throw new Error('projects registry is not a list');
  const roots = parsed.filter((e) => e && typeof e.repoRoot === 'string' && e.repoRoot).map((e) => e.repoRoot);
  for (const rp of enabledRegisterPaths(readPluginsManifest())) roots.push(path.dirname(rp));
  roots.push(path.join(__dirname, '..'));
  return roots;
}

function realOrResolved(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(String(p)); }
}

// True ONLY when `root` is positively a linked git worktree (its `.git` is a file pointing into <repo>/.git/worktrees/<name>) AND is not a
// registered live checkout. A sandboxed draft can write only to its own worktree, so such a command needs no machine-wide apply lock.
// Returns false for: a main checkout, no `.git`, a registered root (even a linked worktree), a root that does not exist, and an unreadable or
// malformed registry (which also logs once via noteRegistryUnreadable) -- i.e. take the lock. I/O errors reading the root or its `.git` THROW
// to the caller. `registeredRoots` is a list or a function returning one (may throw).
function writeRootIsWorktree(root, registeredRoots = readRegisteredRoots) {
  // Only the registry read is guarded: an unreadable or non-list registry takes the lock (false) and is logged once.
  let list;
  try {
    list = typeof registeredRoots === 'function' ? registeredRoots() : registeredRoots;
  } catch (e) {
    noteRegistryUnreadable(e);
    return false;
  }
  if (!Array.isArray(list)) {
    noteRegistryUnreadable(new Error('projects registry is not a list'));
    return false;
  }
  if (!fs.existsSync(root)) return false;
  const real = fs.realpathSync(root);
  if (list.some((r) => typeof r === 'string' && realOrResolved(r) === real)) return false;
  const dotGit = path.join(real, '.git');
  if (!fs.existsSync(dotGit)) return false;
  if (!fs.lstatSync(dotGit).isFile()) return false;
  const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
  if (!m) return false;
  const gitdir = path.resolve(real, m[1].trim());
  return path.basename(path.dirname(gitdir)) === 'worktrees';
}

function runWithWriteLock(root, fn, opts = {}) {
  if (writeRootIsWorktree(root, opts.registeredRoots)) return fn();
  return withApplyLock(fn, opts.lockPath);
}

// Debian and Ubuntu put the plain `cargo`/`rustc` only in /usr/lib/rust-X.Y/bin (/usr/bin has just the versioned names). The newest
// complete toolchain there, or null. /usr is already bound read-only, so this binds nothing new.
function rustToolchainBin(libDir = '/usr/lib') {
  let names;
  try { names = fs.readdirSync(libDir); } catch { return null; }
  return names
    .map((name) => /^rust-(\d+)\.(\d+)$/.exec(name))
    .filter(Boolean)
    .sort((a, b) => (b[1] - a[1]) || (b[2] - a[2]))
    .map((m) => path.join(libDir, m[0], 'bin'))
    .find((bin) => ['cargo', 'rustc'].every((tool) => fs.existsSync(path.join(bin, tool)))) || null;
}

// The host's Cargo registry cache, $HOME/.cargo/registry, when it exists as a directory; null otherwise (absent, a regular file, or not readable).
// `home` is a test seam; the default follows $HOME via os.homedir().
function findCargoRegistryPath(home = os.homedir()) {
  const dir = path.join(home, '.cargo', 'registry');
  try {
    return fs.statSync(dir).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

// The host's Cargo registry cache, bound read-only at /cargo/registry, when one exists; null otherwise. Only the registry folder is exposed —
// the parent .cargo folder (and any credentials.toml beside it) is never mounted.
function cargoRegistryBind() {
  const src = findCargoRegistryPath();
  if (!src) return null;
  return { src, dest: '/cargo/registry', readOnly: true };
}

// The sandboxed shell's whole environment. Explicit because --clearenv wipes it, and bash does not export its default PATH, so without
// this every child (node, touch, ...) saw no PATH.
function sandboxShellEnv(libDir) {
  // OLLAMA_URL: this shell shares the network, and code without an address falls back to the real model server. Nothing listens here.
  const env = { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', OLLAMA_URL: 'http://127.0.0.1:9' };
  const rustBin = rustToolchainBin(libDir);
  if (rustBin) {
    env.PATH += `:${rustBin}`;
    // rustc links with `cc`, a link into /etc/alternatives, which the sandbox does not have. Name gcc, which lives under /usr.
    const arch = { x64: 'X86_64', arm64: 'AARCH64' }[process.arch];
    if (arch) env[`CARGO_TARGET_${arch}_UNKNOWN_LINUX_GNU_LINKER`] = 'gcc';
  }
  // A host Cargo registry exists: point CARGO_HOME at a fresh empty temp dir (no host credentials copied) and keep Cargo offline.
  if (findCargoRegistryPath()) {
    const cargoHome = path.join(os.tmpdir(), `cargo-home-${Date.now()}`);
    fs.mkdirSync(path.join(cargoHome, 'registry'), { recursive: true });
    env.CARGO_HOME = cargoHome;
    env.CARGO_NET_OFFLINE = 'true';
  }
  return env;
}

function runBashTool(a, b) {
  const { roots: allowedRoots, args } = rootsAndArgs(a, b);
  const { command, readOnly } = args;
  const siblingRoots = readOnly ? [] : (Array.isArray(args.readOnlyRoots) ? args.readOnlyRoots : []).map((r) => { try { return fs.realpathSync(r); } catch { return null; } }).filter(Boolean);
  if (typeof command !== 'string' || !command.trim()) {
    return { error: 'run_bash requires a non-empty "command" argument' };
  }
  if (RISKY_GIT_COMMAND_RE.test(command)) {
    return {
      error: 'git merge/push is not available via run_bash. The pipeline does not perform git '
        + 'operations either: it commits and pushes an unmerged branch itself after a draft passes '
        + 'review, and a human merges it from the dashboard\'s Unmerged Branches tab (which checks '
        + 'for conflicts first). Investigate and recommend; do not queue a task to merge, push or commit.',
    };
  }
  // A builder's whole-suite run is refused here, before anything starts: the answer names the covering test files instead (costs no sandbox run).
  // A task whose own text asks for the whole suite passes allowWholeSuite and runs as before. Chat (readOnly) is not a builder and is never refused.
  if (!readOnly && args.allowWholeSuite !== true) {
    const { isWholeSuiteCommand, wholeSuiteAnswer } = require('./scoped-test-runner.js');
    if (isWholeSuiteCommand(command)) {
      let repoForSelection = allowedRoots[0];
      try { repoForSelection = fs.realpathSync(allowedRoots[0]); } catch { /* keep the raw root */ }
      return { error: wholeSuiteAnswer(repoForSelection, args.changedFiles, command) };
    }
  }
  const realRoots = allowedRoots.map((r) => fs.realpathSync(r));
  // args.sandboxWrap / args.lockPath / args.registeredRoots are test seams (the tool handlers never set them).
  const wrap = typeof args.sandboxWrap === 'function' ? args.sandboxWrap : wrapWithSandbox;
  const wrapped = wrap('bash', ['-c', command], {
    workDir: realRoots[0],
    // Every accessible repo is still BOUND (must be, or --chdir into it fails and every
    // command errors, read or write) -- just read-only instead of writable when this is
    // Chat's own restricted handler (readOnly:true, see buildChatToolHandlers). 2026-09-15
    // (Grimmethy: "I'd like to see the local chat stick to the task system when making
    // these fixes... build it in such a way that it honors the task log system and
    // pushes the fix to unmerged branches for review"): Chat no longer gets write_file/
    // edit_file at all (see CHAT_TOOLS below) and this read-only mount is the same
    // guarantee applied to its remaining run_bash access -- a real filesystem-level
    // block, not a string-matched command-shape guess the way RISKY_GIT_COMMAND_RE above
    // necessarily is (that check stays too, for a clear error message instead of an
    // opaque permission-denied one). Every accessible repo stays writable for every
    // OTHER allowWrite caller (the real agentic-draft implement pass,
    // local-agentic-write-draft.js) -- unaffected, readOnly is never set there.
    readOnlyBinds: readOnly
      ? ['/usr', '/bin', '/lib', '/lib64', '/etc/resolv.conf', '/etc/ssl', ...realRoots]
      : ['/usr', '/bin', '/lib', '/lib64', '/etc/resolv.conf', '/etc/ssl', ...siblingRoots],
    writableBinds: readOnly ? [] : realRoots,
    env: sandboxShellEnv(),
  });
  if (!wrapped.available) {
    // Fails CLOSED here, not open -- unlike the Claude adhoc path (a hardening layer on
    // top of an already-trusted actor), an unsandboxed local-model Bash call is new,
    // meaningfully riskier territory this codebase has never granted before. No bwrap,
    // no local-model shell access, full stop.
    return { error: 'sandbox (bwrap) is not available on this host -- run_bash is disabled without it' };
  }
  // readOnly is the chat (buildChatToolHandlers). Every other caller is a drafting or escalation pass.
  const run = readOnly
    ? { command: wrapped.command, args: wrapped.args, limit: { timeout: CHAT_BASH_TIMEOUT_MS } }
    : { command: process.execPath, args: [COMMAND_SUPERVISE, String(draftCommandStallMs()), '--', wrapped.command, ...wrapped.args], limit: {} };
  try {
    // A command whose writable root is a lane's own linked worktree does not take the machine-wide apply lock; anything else does.
    const done = runWithWriteLock(realRoots[0], () => spawnSync(run.command, run.args, {
      encoding: 'utf8', maxBuffer: 1024 * 1024, ...run.limit,
    }), { lockPath: args.lockPath, registeredRoots: args.registeredRoots });
    if (done.error || done.status !== 0) {
      // The same failure shape execFileSync threw; the catch below reads stdout, stderr, status and signal from it.
      const failure = done.error || new Error(`Command failed: ${run.command}`);
      throw Object.assign(failure, { stdout: done.stdout, stderr: done.stderr, status: done.status, signal: done.signal, killed: done.signal != null });
    }
    const { text: stdout, truncated } = capBashOutput(done.stdout);
    // A successful command's stderr (e.g. a test runner's summary) is returned too, capped like the failure path.
    const stderr = (done.stderr || '').toString();
    return { command, stdout, exitCode: 0, truncated, ...(stderr ? { stderr: stderr.slice(0, 2000) } : {}) };
  } catch (e) {
    const { text: stdout, truncated } = capBashOutput(e.stdout);
    const stderr = (e.stderr || e.message || '').toString();
    const stuck = !readOnly && e.status === ENDED_STATUS && stderr.includes(STUCK);
    return {
      command,
      stdout,
      stderr: stderr.slice(0, 2000),
      exitCode: e.status != null ? e.status : null,
      timedOut: stuck || (e.signal === 'SIGTERM' && e.killed === true),
      ...(stuck ? { stoppedBecause: STUCK } : {}),
      truncated,
    };
  }
}

module.exports = { resolveInsideRepo, resolveInsideRoots, rootsAndArgs, boundWindow, readFileTool, listDirectoryTool, listRootsTool, capBashOutput, writeFileTool, editFileTool, editTiersEnabled, closestMatchHint, tryFallbackTiers, unescapeJsonText, withApplyLock, applyLockPath, writeRootIsWorktree, resetForTests, runWithWriteLock, readRegisteredRoots, runBashTool, rustToolchainBin, findCargoRegistryPath, cargoRegistryBind, sandboxShellEnv, LIST_DIR_MAX_ENTRIES, MAX_READ_FILE_CHARS, READ_FILE_DEFAULT_LINES, READ_FILE_MAX_LINES, APPLY_LOCK_PATH, APPLY_LOCK_CHILD_FD, RISKY_GIT_COMMAND_RE, CHAT_BASH_TIMEOUT_MS, MAX_BASH_OUTPUT_CHARS, draftCommandStallMs };
