'use strict';

// Executed verification for the review step (2026-09-30, Grimmethy: "I don't see why this step can't be
// local using the tools we already have in place").
//
// Why: the reviewer (review-task.js) is a pure prompt->verdict call with no tools. It is handed the
// draft's own NARRATED "Acceptance:" results and votes on whether they sound right -- it never
// reproduces any of them. Every false rejection seen hand-processing tasks through it was the model
// misreading narrated evidence (a not-yet-applied diff read as "fabricated", a test count miscounted).
// This module turns that into fact: apply the diff in a private scratch worktree, run the tests that
// cover the changed files, and re-run the acceptance commands the draft claims PASS on.
//
// This file is only the engine. It is NOT wired into runReview yet (that is the next slice), so it changes no
// behavior on its own.
//
// Outcomes (never throws):
//   status 'failed'       -- a covering test fails, or a command the draft claimed PASS on really exits non-zero.
//   status 'passed'       -- the diff applied, something was actually executed, and everything executed confirmed.
//   status 'inconclusive' -- the diff would not apply (often a slice that depends on an unmerged earlier one), the
//                            sandbox is unavailable, something timed out, or nothing runnable was found. The caller
//                            must NOT treat this as a failure (same rule as PR #454: a timeout is not a regression).
//
// Safety: the commands come from a MODEL-written Acceptance block and run repo code from a not-yet-reviewed diff, so
// (1) only a tight allowlist of commands whose PASS means "exit 0" is ever executed (node --test / --check,
// python -m unittest / py_compile; no shell metacharacters, repo-relative paths only) -- notably NOT grep, where
// "PASS" often means "no matches" (exit 1); (2) everything runs inside the bwrap sandbox (sandbox.js) with a scrubbed
// environment, and if bwrap is missing the result is inconclusive rather than an unsandboxed run.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { prepareAdhocWorktree, applyPartialDiff, cleanupAdhocWorktree, runGit } = require('./agentic-draft-common.js');
const { findAffectedTestFiles, parseNodeTestFailures, parsePyTestFailures } = require('./scoped-test-runner.js');
const { wrapWithSandbox, isolationFailure } = require('./sandbox.js');
const { externalDependencyLinks, codeBindPaths, copyPackageNodeModules } = require('./lib/draft-sandbox.js');
const { partitionJsTests, vitestArgs, parseVitestFailures } = require('./lib/js-test-runner.js');
const { checkerFor, isModuleFormatAmbiguity, summarizeSyntaxError, resolvePython, checkTypeScript } = require('./lib/syntax-check.js');
const { unwrapMessageField } = require('./lib/verification-failure-text.js');

const COMMAND_TIMEOUT_MS = 120000;
// 2026-10-07: a single `node --test` call over the covering files must be able to fit the slowest
// covering suite (src/local-draft.test.js alone needs ~3 min), or every change that pulls it in is
// inconclusive and the voters reject it. 90s could never finish; override with
// AGENT_MANAGER_REVIEW_TEST_TIMEOUT_MS.
const DEFAULT_TEST_TIMEOUT_MS = 210000;
function resolveTestTimeoutMs(env = process.env) {
  const v = parseInt(env.AGENT_MANAGER_REVIEW_TEST_TIMEOUT_MS, 10);
  return v > 0 ? v : DEFAULT_TEST_TIMEOUT_MS;
}
const TEST_TIMEOUT_MS = resolveTestTimeoutMs();
const TOTAL_BUDGET_MS = 300000;
const MAX_COMMANDS = 8;
const MAX_OUTPUT_CHARS = 4000;
const SYNTAX_TIMEOUT_MS = 20000;
const REPLAY_MIN_REMAINING_MS = 8000;
const REPLAY_TIMEOUT_MS = 90000;

// Names of the node:test cases the diff ADDS to `file` (test( / it( / describe( opened on a `+` line). Used to run just those first in a covering file that is
// too slow to run whole (src/local-draft.test.js is ~9 minutes, past the review's per-run cap). Empty when the diff adds none there.
function addedTestNames(rawDiff, file) {
  const names = [];
  let inFile = false;
  for (const line of String(rawDiff || '').split('\n')) {
    const h = line.match(/^diff --git a\/(\S+) b\/(\S+)$/);
    if (h) { inFile = h[2] === file; continue; }
    if (!inFile) continue;
    const m = line.match(/^\+\s*(?:test|it|describe)(?:\.\w+)?\(\s*(['"`])((?:\\.|(?!\1).)+)\1/);
    if (m) names.push(m[2].replace(/\\(['"`])/g, '$1'));
  }
  return [...new Set(names)];
}
const escapeRegex = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function extractChangedFiles(diff) {
  const files = [];
  const re = /^diff --git a\/(\S+) b\/(\S+)/gm;
  let m;
  while ((m = re.exec(String(diff || '')))) if (!files.includes(m[2])) files.push(m[2]);
  return files;
}

// Shell-free tokenizer: splits on whitespace, honours '...' and "..." quotes, and returns null if it sees any shell
// metacharacter outside quotes (pipes, &&, ;, redirects, $, backticks, subshells) or an unterminated quote.
function tokenize(cmd) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let started = false;
  for (const ch of String(cmd)) {
    if (quote) {
      if (ch === quote) quote = null; else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue; }
    if (/[|&;<>$`()\n\\]/.test(ch)) return null;
    if (/\s/.test(ch)) { if (started || cur) { tokens.push(cur); cur = ''; started = false; } continue; }
    cur += ch; started = true;
  }
  if (quote) return null;
  if (started || cur) tokens.push(cur);
  return tokens;
}

function isSafeRelPath(p) {
  return typeof p === 'string' && p && !path.isAbsolute(p) && !p.split('/').includes('..') && !p.startsWith('-') && /^[\w./@+-]+$/.test(p);
}

// One backticked command -> { bin: 'node'|'python', args } if it is on the allowlist, else null.
function classifyCommand(tokens) {
  if (!tokens || !tokens.length) return null;
  const [bin, ...rest] = tokens;
  if (bin === 'node') {
    const [flag, ...files] = rest;
    if ((flag === '--test' || flag === '--check') && files.length && files.every(isSafeRelPath) && files.every((f) => /\.(?:c|m)?[jt]s$/.test(f))) {
      return { bin: 'node', args: [flag, ...files] };
    }
    return null;
  }
  if (bin === 'python' || bin === 'python3') {
    if (rest[0] !== '-m') return null;
    const [mod, ...args] = rest.slice(1);
    if (mod === 'py_compile') {
      return args.length && args.every((f) => isSafeRelPath(f) && f.endsWith('.py')) ? { bin: 'python', args: ['-m', 'py_compile', ...args] } : null;
    }
    if (mod === 'unittest') {
      const out = [];
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i];
        if (a === '-v') out.push(a);
        else if (a === 'discover') {
          out.push(a);
          // only `discover -s <relpath> -p <glob>` is understood
          for (let j = i + 1; j < args.length; j += 2) {
            if (!(args[j] === '-s' && isSafeRelPath(args[j + 1])) && !(args[j] === '-p' && /^[\w*.?-]+$/.test(args[j + 1] || ''))) return null;
            out.push(args[j], args[j + 1]);
          }
          i = args.length;
        } else if (/^[A-Za-z_][\w.]*$/.test(a)) out.push(a);
        else return null;
      }
      return out.length ? { bin: 'python', args: ['-m', 'unittest', ...out] } : null;
    }
  }
  return null;
}

// Every backticked segment of an Acceptance line's "check" text that is on the allowlist, in order.
function extractRunnableCommands(checkText) {
  const cmds = [];
  const re = /`([^`]+)`/g;
  let m;
  while ((m = re.exec(String(checkText || ''))) && cmds.length < 3) {
    const c = classifyCommand(tokenize(m[1]));
    if (c) cmds.push({ ...c, text: m[1].trim() });
  }
  return cmds;
}

function sandboxEnv(tmpDir, sandboxRoot) {
  return {
    PATH: `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
    TMPDIR: tmpDir,
    LANG: 'C.UTF-8',
    // Same reason as scoped-test-runner.childEnv: tests must never see the live pipeline's write targets.
    AGENT_MANAGER_REPO_ROOT: sandboxRoot,
    AGENT_MANAGER_APPLY_REPO_ROOT: sandboxRoot,
    // The differential check reverses the diff in this same worktree and re-runs. Python's .pyc cache is keyed on source mtime (whole seconds) and size, so a
    // file rewritten within the same second to a same-size variant would keep serving the DIFF's bytecode on the "base" run and blame the base for the diff's failure.
    PYTHONDONTWRITEBYTECODE: '1',
    // This sandbox shares the network: without this a test that forgot its stub reaches the real model with no lock. Nothing listens here.
    OLLAMA_URL: 'http://127.0.0.1:9',
  };
}

// Runs one allowlisted command in the bwrap sandbox. { ran, exitCode, timedOut, output } or { ran: false, reason }.
function runSandboxed({ worktreeDir, bin, args, timeoutMs, pythonBin, mainRepoRoot, cwd }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-verify-tmp-'));
  try {
    const realBin = bin === 'python' ? pythonBin : process.execPath;
    if (!realBin) return { ran: false, reason: 'no python interpreter available' };
    const readOnlyBinds = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/opt', path.dirname(path.dirname(process.execPath))];
    if (mainRepoRoot) readOnlyBinds.push(path.join(mainRepoRoot, '.venv'));
    try { readOnlyBinds.push(path.dirname(path.dirname(fs.realpathSync(realBin)))); } catch { /* keep going */ }
    // A dependency that is a link to a sibling checkout (agent-manager-hygiene -> ../agent-manager): bind its CODE only, read-only. Never the whole target.
    if (mainRepoRoot) for (const link of externalDependencyLinks(mainRepoRoot)) readOnlyBinds.push(...codeBindPaths(link.target));
    const wrapped = wrapWithSandbox(realBin, args, {
      workDir: cwd ? path.join(worktreeDir, cwd) : worktreeDir,   // cwd: a package dir inside the worktree (vitest runs from its own package)
      readOnlyBinds,
      writableBinds: [worktreeDir, tmpDir],
      env: sandboxEnv(tmpDir, tmpDir),
    });
    if (!wrapped.available) return { ran: false, reason: 'bwrap sandbox unavailable' };
    const r = spawnSync(wrapped.command, wrapped.args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    const unboxed = isolationFailure(r);
    if (unboxed) return { ran: false, reason: unboxed };
    const timedOut = (r.error && r.error.code === 'ETIMEDOUT') || r.signal === 'SIGTERM';
    const fullOutput = `${r.stdout || ''}${r.stderr || ''}`;
    // Read from the FULL output: the 4000-char tail can cut the one line that names the missing module.
    // Python: `No module named 'pkg.sub'` names the top-level package the sandbox lacks. Same list; the Python branch reads it (pythonSandboxUnresolvedDependency).
    const missingModules = [...new Set([
      ...[...fullOutput.matchAll(/Cannot find (?:module|package) '([^']+)'/g)].map((m) => m[1]),
      ...[...fullOutput.matchAll(/No module named '([^']+)'/g)].map((m) => m[1].split('.')[0]),
    ])];
    return { ran: true, exitCode: timedOut ? null : (typeof r.status === 'number' ? r.status : 1), timedOut: !!timedOut, output: fullOutput.slice(-MAX_OUTPUT_CHARS), fullOutput, missingModules };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

// Detects a run in which no test actually executed. Returns { noTestRan: true, reason } on detection, or null otherwise.
// A pytest-style run whose interpreter has no pytest answers with only the interpreter's own 'No module named pytest' line (anchored, so a real FAILED run that mentions it is not misread).
// Exit 5 counts as no test ran only on the runner's own summary line ('NO TESTS RAN', 'no tests ran in 0.01s') and never beside a listed failure or error:
// unittest also exits 5 when setUpClass fails, and the code under test can print the same words.
function classifyNoTestRan(r, args) {
  if (!r || typeof r.exitCode !== 'number') return null;
  const raw = String(r.fullOutput || r.output || '').replace(/\x1b\[[0-9;]*m/g, '').replace(/\r/g, '\n');   // colours and carriage returns must not hide a listed failure
  const mod = args && args.includes('-m') ? args[args.indexOf('-m') + 1] : null;
  if (mod === 'pytest' && r.exitCode !== 0 && /^(?:\S*python\S*:\s*|ModuleNotFoundError:\s*)no module named ['"]?pytest['"]?\s*$/i.test(raw.trim())) return { noTestRan: true, reason: 'pytest is not installed for this python' };
  if (r.exitCode !== 5) return null;
  if (/^[ \t]*(?:FAILED|ERROR|FAIL)\b/m.test(raw) || /\b[1-9]\d* (?:failed|errors?)\b/.test(raw)) return null;
  if (!(mod === 'pytest' ? /^[= ]*no tests ran(?: in \d.*)?[= ]*$/m : /^NO TESTS RAN\b/m).test(raw)) return null;
  return { noTestRan: true, reason: `no tests ran (${mod || 'python'})` };
}

// The worktree's node_modules is a PRIVATE COPY (copyNodeModules), so a relative link to a sibling checkout dangles there. Point each such link at its real
// target (absolute). Only symlinks inside the worktree copy are touched -- never the host's node_modules -- and the copy is skipped unless it really lives
// inside the worktree. Advisory: any error leaves verification exactly as it was. Returns the names relinked.
function relinkExternalDependencies(repoRoot, worktreeDir) {
  const relinked = [];
  try {
    const copyRoot = path.join(worktreeDir, 'node_modules');
    const realCopy = fs.realpathSync(copyRoot);
    const realWorktree = fs.realpathSync(worktreeDir);
    if (!realCopy.startsWith(realWorktree + path.sep)) return relinked; // node_modules is itself a link out of the worktree: never touch it
    for (const { name, target } of externalDependencyLinks(repoRoot)) {
      const copy = path.join(copyRoot, name);
      let st;
      try { st = fs.lstatSync(copy); } catch { continue; }
      if (!st.isSymbolicLink()) continue;
      fs.unlinkSync(copy);
      fs.symlinkSync(target, copy, 'dir');
      relinked.push(name);
    }
  } catch { /* advisory */ }
  return relinked;
}

// A failing suite that died on `Cannot find module '<spec>'` is the SANDBOX's doing, not the diff's, when <spec> is a bare specifier that RESOLVES on the
// host (from the repo root) -- the module exists, the sandbox just cannot see it. A relative path, a node: builtin, or a specifier that does not resolve on
// the host either is the diff's own mistake and stays a failure. Returns the first such specifier, or null.
function sandboxUnresolvedDependency(missingModules, repoRoot) {
  let resolveFromRepo;
  try { resolveFromRepo = require('module').createRequire(path.join(repoRoot, 'package.json')); } catch { return null; }
  for (const spec of missingModules || []) {
    if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:')) continue;
    try { resolveFromRepo.resolve(spec); return spec; } catch { /* missing on the host too: the diff's fault */ }
  }
  return null;
}

// The Python twin of sandboxUnresolvedDependency. `No module named '<name>'` is the SANDBOX's doing when the host's Python can import <name> and <name> is not
// one of the repo's own modules (<repoRoot>/<name>.py or <repoRoot>/<name>/). A repo module, or one missing on the host too, stays a failure. `probe(name)` says
// whether the host imports it and is injected for tests. Returns the first such name, or null.
function pythonSandboxUnresolvedDependency(missingModules, repoRoot, probe) {
  for (const raw of missingModules || []) {
    const name = String(raw || '').split('.')[0];
    if (!/^[A-Za-z_]\w*$/.test(name)) continue;
    if (fs.existsSync(path.join(repoRoot, `${name}.py`)) || fs.existsSync(path.join(repoRoot, name))) continue;
    if (probe(name)) return name;
  }
  return null;
}

// Host-side probe: `find_spec` on a TOP-LEVEL name imports nothing, so no package code runs. -I keeps the repo out of sys.path. Any error answers false (fail-safe: stays failed).
function hostPythonProbe(pythonBin, repoRoot) {
  return (name) => {
    if (!pythonBin) return false;
    try {
      const r = spawnSync(pythonBin, ['-I', '-c', 'import importlib.util,sys; sys.exit(0 if importlib.util.find_spec(sys.argv[1]) else 1)', name], { cwd: repoRoot, timeout: 10000, stdio: 'ignore' });
      return r.status === 0;
    } catch { return false; }
  };
}

// Per-failure cap for deterministic gate outputs: keep every failing test name, cap each failure's
// message individually (first failure's message stays intact), and append a marker to each capped
// message stating how many characters were dropped. The caller parses the FULL output before any
// MAX_OUTPUT_CHARS cap and then runs this on the parsed failures so no test name is lost to truncation.
// The one cut for stored text: keep the first maxChars characters and append a marker saying how many were dropped.
// Non-strings and text within the limit come back unchanged. capFailureMessages (reason text) and the test-name writes both use it.
function cutText(text, maxChars) {
  if (typeof text !== 'string' || text.length <= maxChars) return text;
  const dropped = text.length - maxChars;
  return text.slice(0, maxChars) + `\n[Gate output truncated: ${dropped} characters dropped]`;
}

function capFailureMessages(failures, maxChars) {
  if (!Array.isArray(failures) || failures.length === 0) return failures;
  const result = [];
  for (let i = 0; i < failures.length; i += 1) {
    const raw = failures[i];
    // An object message must reach the record as its text, never as [object Object]: unwrap it here, before capping.
    const f = raw && typeof raw === 'object' && raw.message !== null && typeof raw.message === 'object' ? { ...raw, message: unwrapMessageField(raw.message) } : raw;
    if (typeof f === 'string') result.push(f);   // a test NAME from a suite parser stays the same string: verifyDiff compares names with the base run's names
    else if (i === 0) {
      result.push({ ...f, message: f.message });   // first failure: message kept intact
    } else {
      const msg = f.message || '';
      result.push({ ...f, message: cutText(msg, maxChars) });
    }
  }
  return result;
}

function worktreePaths(taskId) {
  const safe = String(taskId).replace(/[^\w.-]/g, '_');
  // Deliberately NOT agenticWorktreePaths(): a draft may be using that name for the same task id.
  return { worktreeDir: path.join(os.tmpdir(), `agent-manager-review-worktree-${safe}`), branchName: `throwaway/review-${safe}` };
}

// --- covering tests by changed symbol -------------------------------------------------------------------
// scoped-test-runner finds covering tests by file NAME (foo.js -> foo.test.js, foo.py -> test_foo.py). That convention holds for
// ~94% of src/*.js but not for python/dashboard/, where app.py and routes/*.py are covered by tests named for the feature
// (test_git_discard_branch.py, test_hub_data_route.py), so most dashboard diffs came back with "no covering tests". Fallback: find
// the test files in the changed file's own directory (or its parent) that mention a function/class the diff adds or changes.
const SYMBOL_STOPLIST = new Set(['main', 'test', 'setUp', 'tearDown', 'run', 'get', 'set', 'init', 'constructor', 'render', 'handler', 'wrapper', 'helper', 'callback']);
const MAX_SYMBOLS = 20;
const MAX_SYMBOL_TEST_FILES = 12;

function extractChangedSymbols(diff) {
  const found = [];
  const add = (name) => {
    if (name && name.length >= 5 && !SYMBOL_STOPLIST.has(name) && !found.includes(name)) found.push(name);
  };
  const declRe = /^(?:async\s+)?(?:function\*?\s+|def\s+|class\s+)([A-Za-z_$][\w$]*)|^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/;
  const constRes = [/^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/, /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=(?!.*=>)/]; // module-level constants: matched on the UNTRIMMED line, so indented assignments never match
  for (const line of String(diff || '').split('\n')) {
    let body = null;
    if (line.startsWith('@@')) body = (line.match(/^@@[^@]*@@\s*(.*)$/) || [])[1];      // hunk header: the function the hunk sits in
    else if ((line[0] === '+' || line[0] === '-' || line[0] === ' ') && !/^(?:\+\+\+|---)/.test(line)) body = line.slice(1).trimStart();   // changed OR context: an edit inside a function shows its def as context
    if ((line[0] === '+' || line[0] === '-') && !/^(?:\+\+\+|---)/.test(line)) for (const re of constRes) { const c = line.slice(1).match(re); if (c) add(c[1]); }
    if (!body) continue;
    const m = body.match(declRe);
    if (m) add(m[1] || m[2]);
    if (found.length >= MAX_SYMBOLS) break;
  }
  return found;
}

function symbolTestCandidates(repoRoot, changedFiles) {
  const dirs = new Set();
  for (const f of changedFiles || []) {
    if (!/\.(?:py|[jt]sx?)$/i.test(f)) continue;
    const dir = path.dirname(f);
    dirs.add(dir);
    dirs.add(path.dirname(dir));
  }
  const out = [];
  for (const d of dirs) {
    let names;
    try { names = fs.readdirSync(path.join(repoRoot, d)); } catch { continue; }
    for (const n of names) {
      if (/^test_[^/]+\.py$/i.test(n) || /\.test\.[jt]sx?$/i.test(n)) out.push(path.join(d, n).replace(/\\/g, '/'));
    }
  }
  return out;
}

// { js: [...], py: [...] } like findAffectedTestFiles, ranked by how many distinct changed symbols each test file mentions.
function findSymbolCoveringTests(repoRoot, changedFiles, symbols) {
  const res = { js: [], py: [] };
  if (!symbols || !symbols.length) return res;
  const escaped = symbols.map((sy) => sy.replace(/[.*+?^${}()|[\]\\$]/g, '\\$&'));
  const scored = [];
  for (const rel of symbolTestCandidates(repoRoot, changedFiles)) {
    if ((changedFiles || []).includes(rel)) continue; // a test file the diff itself changes is handled by the primary finder
    let text;
    try { text = fs.readFileSync(path.join(repoRoot, rel), 'utf8'); } catch { continue; }
    let hits = 0;
    for (const sy of escaped) if (new RegExp(`(?<![\\w$])${sy}(?![\\w$])`).test(text)) hits += 1;
    if (hits) scored.push({ rel, hits });
  }
  scored.sort((a, b) => b.hits - a.hits || a.rel.localeCompare(b.rel));
  for (const { rel } of scored.slice(0, MAX_SYMBOL_TEST_FILES)) (/\.py$/i.test(rel) ? res.py : res.js).push(rel);
  return res;
}

// 2026-11-01: the UNION of the file-name/importer finder and the tests that merely mention the changed symbols. It used to be primary-or-fallback: a good diff
// adds or edits the test of its own file, so the primary finder always found something and the symbol finder never ran, which hid regressions in other
// files' tests (src/context-trim-sweep.test.js 14/14 -> 14/17 and test_chat_turn_timings, both missed, both approved by the voters). The extras land in the
// DEPENDENTS tier (splitCoveringTiers: they are not the changed file's own tests), so a slow one is only unverified, never a reason to discard the primary
// result, and a failing one still counts. Capped by AGENT_MANAGER_REVIEW_EXTRA_COVERING_MAX (default 6, 0 turns the extras off).
function extraCoveringMax(env = process.env) {
  const v = parseInt(env.AGENT_MANAGER_REVIEW_EXTRA_COVERING_MAX, 10);
  return Number.isInteger(v) && v >= 0 ? v : 6;
}

function selectCoveringTests(repoRoot, changedFiles, diff) {
  const primary = findAffectedTestFiles(repoRoot, changedFiles);
  const max = extraCoveringMax();
  if (max === 0) return primary.js.length || primary.py.length ? primary : findSymbolCoveringTests(repoRoot, changedFiles, extractChangedSymbols(diff));
  const symbol = findSymbolCoveringTests(repoRoot, changedFiles, extractChangedSymbols(diff));
  const merge = (have, extra) => {
    const out = [...have];
    let added = 0;
    for (const f of extra) {
      if (out.includes(f)) continue;
      if (have.length && added >= max) break;          // with no primary tests at all the symbol finder keeps its own cap, as before
      out.push(f);
      added += 1;
    }
    return out;
  };
  return { js: merge(primary.js, symbol.js), py: merge(primary.py, symbol.py) };
}

// The repo files a classified command targets (node --test/--check paths, python -m py_compile paths, python -m unittest module names), so the
// differential check can tell "fails on the base too" from "cannot be run on the base at all" (the target only exists in the diff).
function commandTargets(c) {
  const out = [];
  const args = c.args || [];
  if (c.bin === 'node') return args.filter((a) => !a.startsWith('-'));
  const mod = args[1];
  if (mod === 'py_compile') return args.slice(2).filter((a) => !a.startsWith('-'));
  if (mod === 'unittest') {
    for (let i = 2; i < args.length; i += 1) {
      const a = args[i];
      if (a === 'discover') break;
      if (/^[A-Za-z_][\w.]*$/.test(a)) out.push(`${a.replace(/\./g, '/')}.py`);
    }
  }
  return out;
}

// Reverses applyPartialDiff in the same throwaway worktree (the diff was applied as uncommitted changes), returning the tree to the exact base state.
// Never throws: { applied: true } on success, { applied: false, reason } otherwise.
function unapplyPartialDiff(worktreeDir, diff) {
  const text = typeof diff === 'string' ? diff : '';
  if (!text.trim()) return { applied: false, reason: 'empty' };
  const file = path.join(os.tmpdir(), `agent-manager-unapply-${process.pid}-${Date.now()}.patch`);
  try {
    fs.writeFileSync(file, text.endsWith('\n') ? text : `${text}\n`);
    runGit(['apply', '-R', '--binary', '--whitespace=nowarn', file], worktreeDir);
    return { applied: true };
  } catch (e) {
    return { applied: false, reason: String((e && e.message) || e).slice(0, 300) };
  } finally {
    try { fs.unlinkSync(file); } catch { /* best-effort */ }
  }
}

// --- unpinned changes (brain dump #1664) -----------------------------------------------------------------
// Passing covering tests prove the tests pass, not that they test the change: a diff can add a gate or a branch that no test fails without
// (2026-09-30: a confidence gate shipped with 4 tests that all still passed with the gate disabled). After the covering tests pass, each non-trivial
// hunk of a modified SOURCE file is reverted on its own in the scratch worktree and the covering tests re-run; a hunk whose revert leaves every test
// green is "unpinned". Advisory only: an equivalent mutant (a refactor that changes no behavior) looks the same, so this never changes the status.
const MAX_UNPINNED_HUNKS = 6;
const UNPINNED_MIN_REMAINING_MS = 20000;

function isTestFile(file) {
  return /(^|\/)test_[^/]*\.py$|_test\.py$|\.(?:test|spec)\.[cm]?js$|(^|\/)(?:tests?|__tests__)\//.test(String(file || ''));
}

// Hunks of files the diff only MODIFIES (not new, deleted, renamed or binary) in a checkable language, as standalone patches.
// [{ file, patch, start, end, changed: ['+line', '-line', ...] }], start/end being the new-file lines the hunk touches.
function parseModifiedHunks(diff) {
  const out = [];
  for (const chunk of String(diff || '').split(/^(?=diff --git )/m)) {
    const head = chunk.match(/^diff --git a\/(\S+) b\/(\S+)/);
    if (!head || head[1] !== head[2]) continue;
    const file = head[2];
    if (!/\.(?:[cm]?js|py)$/.test(file) || isTestFile(file)) continue;
    const firstHunk = chunk.search(/^@@ /m);
    if (firstHunk < 0) continue;
    const header = chunk.slice(0, firstHunk);
    if (/^(?:new file mode|deleted file mode|rename from|rename to|old mode|Binary files|GIT binary patch)/m.test(header)) continue;
    for (const hunk of chunk.slice(firstHunk).split(/^(?=@@ )/m)) {
      const hh = hunk.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (!hh) continue;
      let n = Number(hh[1]);
      const changed = [];
      const touched = [];
      for (const line of hunk.split('\n').slice(1)) {
        if (line.startsWith('\\')) continue;
        if (line.startsWith('+')) { changed.push(line); touched.push(n); n += 1; }
        else if (line.startsWith('-')) { changed.push(line); touched.push(n); }
        else if (line.startsWith(' ')) n += 1;
      }
      if (!changed.length) continue;
      out.push({ file, patch: `${header}${hunk.endsWith('\n') ? hunk : `${hunk}\n`}`, start: Math.min(...touched), end: Math.max(...touched), changed });
    }
  }
  return out;
}

// Classifies a Python test file's text: 'pytest' when it imports pytest, or when it has module-level test_ functions and no unittest.TestCase class;
// otherwise 'unittest'. Pure: no file or process access.
function classifyPyTestFile(text) {
  const src = String(text || '');
  if (/^\s*class\s+\w+\s*\([^)]*\bTestCase\b/m.test(src)) return 'unittest';
  if (/^\s*(?:import\s+pytest\b|from\s+pytest\b)/m.test(src)) return 'pytest';
  if (/^def\s+test_\w*\s*\(/m.test(src)) return 'pytest';
  return 'unittest';
}

// Failing test names from a pytest run (-rfE prints FAILED or ERROR <path>::<name> lines). Also reads the unittest FAIL:/ERROR: lines via
// parsePyTestFailures. A run where pytest itself is missing names that, so the blocked reason says why instead of listing no test.
function parsePythonFailures(output) {
  const text = String(output || '');
  const out = [];
  const re = /^(?:FAILED|ERROR|SUBFAILED\b.*?) ([^\s:]+(?:::\S+|\.py(?=\s|$)))/gm;
  let m;
  while ((m = re.exec(text))) out.push(m[1]);
  if (!out.length && /No module named pytest\b/.test(text)) return ['pytest is not installed for this python'];
  return out.concat(parsePyTestFailures(text));
}

// The `python -m unittest` arguments for the covering Python test files. A file is named by its dotted module path (python/dashboard/test_x.py ->
// python.dashboard.test_x), EXCEPT under a top-level `test/` directory: Python's own standard-library package `test` shadows it, so `test.test_x`
// fails with ModuleNotFoundError and a correct change is blocked with zero model calls spent (JournalForge, SparForge, CutForge, VoiceForge, VideoForge
// and CharacterForge all keep their tests there). Such a file runs by discovery from its own directory instead. The suites run one file per process,
// so discovery is used only for a single-file list; a longer list keeps the dotted form.
function pythonTestArgs(files, readText) {
  const list = files || [];
  // A single pytest-style file (no TestCase class, module-level test_ functions or an import of pytest) runs under pytest so its tests are found.
  if (list.length === 1 && typeof readText === 'function' && classifyPyTestFile(readText(list[0])) === 'pytest') return ['-m', 'pytest', '-q', '-rfE', list[0]];
  if (list.length === 1 && /^test\//.test(list[0])) {
    return ['-m', 'unittest', 'discover', '-s', path.posix.dirname(list[0]), '-p', path.posix.basename(list[0])];
  }
  return ['-m', 'unittest', ...list.map((f) => f.replace(/\.py$/, '').replace(/\//g, '.'))];
}

// The interpreter a draft's own Python test command names: the worktree's .venv when resolvePython picks it, else python3 (also when root is undefined).
function draftPython(root) {
  if (root && resolvePython({ repoRoot: root }) === path.join(root, '.venv', 'bin', 'python')) return '.venv/bin/python';
  return 'python3';
}

// The paragraph the write draft gets about its own Python test check. Its commands are built by pythonTestArgs (the reviewer's own rule), never copied.
function pythonTestCommandNote(root) {
  const py = draftPython(root);
  const cmd = (files, readText) => `${py} ${pythonTestArgs(files, readText).join(' ')}`;
  const unit = cmd(['<folder>/<test_file>.py'], () => '');
  const discover = cmd(['test/<test_file>.py'], () => '');
  const pytestForm = cmd(['<folder>/<test_file>.py'], () => 'import pytest\n');
  return [
    'If you add or change a Python test, your last check of it is the exact command below, run from the repo root, with no cd and no PYTHONPATH. If that command cannot import a module, fix it inside the test file (put the folder on sys.path there), never by changing the command. Report this command and its output.',
    unit,
    discover,
    pytestForm,
  ].join('\n');
}

// A hunk whose changed lines are all blank, comments, imports/requires or module.exports lines cannot change behavior a test could observe.
function isTrivialHunk(changed) {
  return (changed || []).every((line) => {
    const t = String(line).slice(1).trim();
    return t === '' || /^(?:\/\/|\/\*|\*|#)/.test(t) || /^(?:const|let|var)\b[^=]*=\s*require\(/.test(t)
      || /^import\b/.test(t) || /^from\s+\S+\s+import\b/.test(t) || /^module\.exports\b/.test(t);
  });
}

// Reverts up to MAX_UNPINNED_HUNKS non-trivial hunks one at a time, re-running the covering suites each time, and puts every hunk back.
// Returns { total, checked, skipped, hunks: [{ file, start, end }] } (hunks = the unpinned ones), or null if the worktree could not be restored
// (nothing may be concluded from a tree in an unknown state). Never throws.
function checkUnpinnedHunks({ worktreeDir, rawDiff, suites, run, d, deadline, py, repoRoot }) {
  const candidates = parseModifiedHunks(rawDiff).filter((h) => !isTrivialHunk(h.changed));
  const res = { total: candidates.length, checked: 0, skipped: 0, hunks: [] };
  const exec = (bin, args, timeoutMs) => run({ worktreeDir, bin, args, timeoutMs: Math.min(timeoutMs, deadline - Date.now()), pythonBin: py, mainRepoRoot: repoRoot });
  for (const h of candidates.slice(0, MAX_UNPINNED_HUNKS)) {
    if (deadline - Date.now() < UNPINNED_MIN_REMAINING_MS) break;
    const reverted = d.unapplyDiff(worktreeDir, h.patch);
    if (!reverted || !reverted.applied) { res.skipped += 1; continue; }
    let verdict = 'skipped';
    try {
      // A revert that leaves the file unparseable fails every test trivially, which would read as "pinned".
      const syntax = h.file.endsWith('.py') ? exec('python', ['-m', 'py_compile', h.file], COMMAND_TIMEOUT_MS) : exec('node', ['--check', h.file], COMMAND_TIMEOUT_MS);
      if (syntax && syntax.ran && !syntax.timedOut && syntax.exitCode === 0) {
        verdict = 'unpinned';
        for (const s of suites) {
          const r = exec(s.bin, s.buildArgs(s.files), TEST_TIMEOUT_MS);
          if (!r || !r.ran || r.timedOut) { verdict = 'skipped'; break; }
          if (r.exitCode !== 0) { verdict = 'pinned'; break; }
        }
      }
    } finally {
      const back = d.applyDiff(worktreeDir, h.patch);
      if (!back || !back.applied) return null;
    }
    if (verdict === 'skipped') { res.skipped += 1; continue; }
    res.checked += 1;
    if (verdict === 'unpinned') res.hunks.push({ file: h.file, start: h.start, end: h.end, lines: h.changed.length });
  }
  res.skipped += Math.max(0, candidates.length - MAX_UNPINNED_HUNKS);
  return res;
}

// Pure gate for the unpinned check. Blocks when the unpinned lines are at least 40% of the non-test lines changed, or when any single unpinned
// hunk is at least 15 lines. `exempt` is set by the caller for docs-only, test-only or identity-verified pure-move diffs (no classifier exists here,
// so the flag is accepted as given). AGENT_MANAGER_REVIEW_UNPINNED_BLOCK='false' disables the block; the hunks are still returned.
const UNPINNED_BLOCK_RATIO = 0.40;
const UNPINNED_BLOCK_HUNK_LINES = 15;
function unpinnedBlockDecision({ unpinned, changedNonTestLines, exempt, env } = {}) {
  const hunks = Array.isArray(unpinned) ? unpinned : [];
  const killed = (env || {}).AGENT_MANAGER_REVIEW_UNPINNED_BLOCK === 'false';
  if (killed || exempt || !hunks.length) return { block: false, hunks, reason: null };
  const lineCount = (h) => Number(h.lines) || 0;
  const unpinnedLines = hunks.reduce((sum, h) => sum + lineCount(h), 0);
  const ratio = changedNonTestLines > 0 ? unpinnedLines / changedNonTestLines : 0;
  const bigHunk = hunks.some((h) => lineCount(h) >= UNPINNED_BLOCK_HUNK_LINES);
  const block = ratio >= UNPINNED_BLOCK_RATIO || bigHunk;
  return { block, hunks, reason: block ? 'unpinned-core-change' : null };
}

// --- not reproduced (2026-10-24, discard analysis) ----------------------------------------------------------------------------------------------------
// Passing covering tests prove the tests pass, not that the defect exists: two 2026-10-24 brain-dump 'fixes' (a guard against an undefined use.type that classifyUse
// already prevented; a checkReady throw-vs-return change when the CLI already refused to start) were approved with their new tests green and their production hunks
// unpinned. The strongest evidence that a defect is real is that the tests the diff ADDS fail on the base without the production change. This reverts ALL the
// non-test hunks together (the unpinned check reverts one at a time), re-runs only the test files the diff touches, and reports { ran, failedOnBase }.
// Only meaningful for a change to EXISTING code: a diff that adds a new production file, adds no test, or has no production change reports { ran: false, reason }.
// A timeout, a run that could not start, or a reverted file that no longer parses is also ran:false -- 'not reproduced' is never concluded from a skipped run.
// Returns null when the production changes could not be put back (the caller must drop the result and anything run after it). Advisory data only.
const REPRO_MIN_REMAINING_MS = 20000;

function splitDiffFiles(diff) {
  const out = [];
  for (const chunk of String(diff || '').split(/^(?=diff --git )/m)) {
    const head = chunk.match(/^diff --git a\/(\S+) b\/(\S+)/);
    if (!head) continue;
    out.push({ file: head[2], text: chunk.endsWith('\n') ? chunk : `${chunk}\n`, isNew: /^new file mode/m.test(chunk), isDeleted: /^deleted file mode/m.test(chunk) });
  }
  return out;
}

function checkFailsOnBase({ worktreeDir, rawDiff, suites, run, d, deadline, py, repoRoot }) {
  const skip = (reason) => ({ ran: false, reason });
  const parts = splitDiffFiles(rawDiff);
  const testParts = parts.filter((p) => isTestFile(p.file));
  const prodParts = parts.filter((p) => !isTestFile(p.file));
  if (!testParts.length) return skip('the diff adds no test');
  if (!prodParts.length) return skip('the diff has no production change');
  if (prodParts.some((p) => p.isNew)) return skip('the diff adds a new production file, so a failure on the base is expected and says nothing');
  if (!testParts.some((p) => p.isNew || addedTestNames(rawDiff, p.file).length)) return skip('the diff adds no new test');
  const touched = new Set(testParts.map((p) => p.file));
  const runnable = (suites || []).map((s) => ({ s, files: s.files.filter((f) => touched.has(f)) })).filter((x) => x.files.length);
  if (!runnable.length) return skip('no runner for the tests the diff touches');
  if (deadline - Date.now() < REPRO_MIN_REMAINING_MS) return skip('not enough review budget left');
  const prodPatch = prodParts.map((p) => p.text).join('');
  const reverted = d.unapplyDiff(worktreeDir, prodPatch);
  if (!reverted || !reverted.applied) return skip(`could not revert the production changes (${String((reverted && reverted.reason) || 'unknown').slice(0, 120)})`);
  let result;
  try {
    const exec = (bin, args, timeoutMs, cwd) => run({ worktreeDir, bin, args, timeoutMs: Math.min(timeoutMs, deadline - Date.now()), pythonBin: py, mainRepoRoot: repoRoot, ...(cwd ? { cwd } : {}) });
    // A revert that leaves a file unparseable fails every test trivially, which would read as "reproduced".
    for (const p of prodParts) {
      if (p.isDeleted || !/\.(?:py|[cm]?js)$/.test(p.file)) continue;
      const syn = p.file.endsWith('.py') ? exec('python', ['-m', 'py_compile', p.file], COMMAND_TIMEOUT_MS) : exec('node', ['--check', p.file], COMMAND_TIMEOUT_MS);
      if (!syn || !syn.ran || syn.timedOut || syn.exitCode !== 0) { result = skip(`${p.file} does not parse with the production changes reverted`); break; }
    }
    if (!result) {
      const ranFiles = []; const failures = []; let failedOnBase = false;
      outer: for (const { s, files } of runnable) {
        for (const file of files) {
          const r = exec(s.bin, s.buildArgs([file]), TEST_TIMEOUT_MS, s.cwd);
          if (!r || !r.ran || r.timedOut) { result = skip('a test run on the reverted tree could not finish'); break outer; }
          ranFiles.push(file);
          if (r.exitCode !== 0) { failedOnBase = true; failures.push(...s.parse(r.output)); }
        }
      }
      if (!result) result = { ran: true, failedOnBase, tests: ranFiles.slice(0, 8), failures: failures.slice(0, 5).map((f) => String(f).slice(0, 160)) };
    }
  } finally {
    const back = d.applyDiff(worktreeDir, prodPatch);
    if (!back || !back.applied) return null;
  }
  return result;
}

// Tests pass on base: the diff's production change is not required for the tests to green. This is the inverse of checkFailsOnBase --
// instead of "do the tests FAIL on the base?" it asks "do the tests PASS on the base?". If they do, the tests are not pinned to the
// production change and could pass on the original code (or a refactor) without verifying the fix.
// Returns { blockedTests: [...], ran: true } when the diff is not a refactor and tests pass on base, { advisoryTests: [...], ran: true }
// when it is a refactor (informational only, never changes status), or { ran: false, reason } when the check cannot run.
// Uses parseModifiedHunks to extract hunks, unapplyDiff to revert production changes, and runs the suites on the reverted tree.
const TEST_PINNING_MIN_REMAINING_MS = 20000;

function checkTestPinning({ srcFiles, testFiles, testsPassedOnBase, testsFailedOnBase, rawDiff }) {
  // Check for refactor keywords in the rawDiff header (first 5 lines, case-insensitive)
  const header = String(rawDiff || '').split('\n').slice(0, 5).join('\n');
  if (/refactor/i.test(header)) {
    return 'header-with-keyword';
  }
  
  // If only test files changed (srcFiles is empty)
  if (!srcFiles || srcFiles.length === 0) {
    if (testsPassedOnBase) return 'tests-passing-on-base';
    if (testsFailedOnBase) return 'tests-failing-on-base';
    return 'unknown';
  }
  
  // If both src and test files present
  if (testsPassedOnBase) return 'tests-passing-on-base';
  if (testsFailedOnBase) return 'tests-failing-on-base';
  return 'unknown';
}

// Two evidence tiers for the covering tests. PRIMARY = the test files the diff itself changes plus the co-located test of each changed
// source file (foo.js -> foo.test.js, foo.py -> test_foo.py): they gate the verdict. DEPENDENTS = every other test that merely imports a
// changed module (scoped-test-runner's reverse dependents): a module many tests import has a large, legitimate covering set, and one slow
// importer (src/local-draft.test.js, minutes) must not make the whole result inconclusive. A dependent that FAILS still counts (against the
// base); one that times out or never gets budget is reported unverified. When a language has no primary file, all of it stays primary.
function splitCoveringTiers(changedFiles, affected) {
  const changedSet = new Set(changedFiles || []);
  const colocated = new Set();
  for (const f of changedFiles || []) {
    if (/\.py$/i.test(f)) {
      const name = path.basename(f, '.py');
      if (!name.startsWith('test_')) colocated.add(path.join(path.dirname(f), `test_${name}.py`).replace(/\\/g, '/'));
    } else if (/\.[jt]sx?$/i.test(f) && !isTestFile(f)) {
      const ext = path.extname(f);
      colocated.add(`${f.slice(0, -ext.length)}.test${ext}`);
    }
  }
  const split = (files) => {
    const primary = (files || []).filter((f) => changedSet.has(f) || colocated.has(f));
    if (!primary.length) return { primary: files || [], dependents: [] };
    return { primary, dependents: (files || []).filter((f) => !primary.includes(f)) };
  };
  const js = split(affected && affected.js);
  const py = split(affected && affected.py);
  return { primary: { js: js.primary, py: py.primary }, dependents: { js: js.dependents, py: py.dependents } };
}

// --- changed-file syntax gate ------------------------------------------------------------------------------------------------------
// Runs the language's own parser over every file the diff changed (lib/syntax-check.js), BEFORE any test: a file that does not parse makes
// every test below it meaningless, and the local reviewers have approved such edits (AC-271's split import, twice). A failure only counts
// against the diff if the same file parsed on the BASE: the diff is un-applied, the failing files re-checked, and the diff re-applied
// (restoreFailed reports a tree that could not be put back, which the caller treats as inconclusive). Files with no checker (TypeScript,
// markdown, ...), files the diff removed, python files with no interpreter and runs that cannot happen are SKIPPED with a reason; skipped
// files never fail the result.
function checkChangedFilesSyntax({ worktreeDir, files, rawDiff, run, py, repoRoot, d, deadline }) {
  const out = { checked: [], skipped: [], failed: [], preexisting: [], restoreFailed: false, unattributable: [] };
  const checkOne = (file) => {
    const checker = checkerFor(file);
    if (!checker) return { skip: 'no syntax checker for this file type' };
    const full = path.join(worktreeDir, file);
    let stat;
    try { stat = fs.statSync(full); } catch { return { skip: 'absent (removed or renamed by the diff)' }; }
    if (!stat.isFile()) return { skip: 'not a regular file' };
    if (checker.kind === 'json') {
      try { JSON.parse(fs.readFileSync(full, 'utf8')); return { ok: true }; } catch (e) { return { error: `${file} ${String((e && e.message) || e).slice(0, 200)}` }; }
    }
    if (checker.kind === 'ts') {
      // Parsed in-process (esbuild, or Node's own TypeScript stripper for .ts): no sandboxed command. Skipped with a reason when no parser is available.
      let tsText;
      try { tsText = fs.readFileSync(full, 'utf8'); } catch { return { skip: 'unreadable' }; }
      const r = checkTypeScript(file, tsText, { repoRoot });
      return r.ok ? { ok: true } : (r.skip ? { skip: r.skip } : { error: r.error });
    }
    if (checker.kind === 'python' && !py) return { skip: 'no python interpreter available' };
    const remaining = deadline - Date.now();
    if (remaining <= 1000) return { skip: 'review time budget exhausted' };
    const r = run({ worktreeDir, bin: checker.bin, args: checker.args, timeoutMs: Math.min(SYNTAX_TIMEOUT_MS, remaining), pythonBin: py, mainRepoRoot: repoRoot });
    if (!r || !r.ran) return { skip: (r && r.reason) || 'checker could not run' };
    if (r.timedOut) return { skip: 'syntax check timed out' };
    if (r.exitCode === 0) return { ok: true };
    if (isModuleFormatAmbiguity(r.output)) return { skip: 'module-format ambiguity (not a syntax error)' };
    return { error: summarizeSyntaxError(r.output, file) };
  };

  const withDiff = new Map();
  for (const file of files) {
    const res = checkOne(file);
    withDiff.set(file, res);
    if (res.ok) out.checked.push(file);
    else if (res.skip) out.skipped.push({ file, reason: res.skip });
  }
  const failing = files.filter((f) => withDiff.get(f).error);
  if (!failing.length) return out;

  const un = d.unapplyDiff(worktreeDir, rawDiff);
  if (!un || !un.applied) {
    out.unattributable = failing.map((f) => ({ file: f, error: withDiff.get(f).error }));
    return out;
  }
  try {
    for (const file of failing) {
      const onBase = fs.existsSync(path.join(worktreeDir, file));
      if (!onBase) { out.failed.push({ file, error: withDiff.get(file).error }); continue; }   // a NEW file cannot be "already broken"
      const base = checkOne(file);
      if (base.error) out.preexisting.push({ file, error: base.error });
      else out.failed.push({ file, error: withDiff.get(file).error });
    }
  } finally {
    const back = d.applyDiff(worktreeDir, rawDiff);
    if (!back || !back.applied) out.restoreFailed = true;
  }
  return out;
}

// The default collaborators verifyDiff uses. Exported so a test can reach the real findTests entry through the same object review uses.
const DEFAULT_VERIFY_DEPS = {
  prepare: prepareAdhocWorktree, applyDiff: applyPartialDiff, unapplyDiff: unapplyPartialDiff, cleanup: cleanupAdhocWorktree, run: runSandboxed,
  relink: relinkExternalDependencies, provision: copyPackageNodeModules, resolvePy: resolvePython, findTests: selectCoveringTests, pyProbe: hostPythonProbe, replay: (args) => require('./gate-replay.js').replayGates(args),
};

function verifyDiff({ taskId, rawDiff, acceptanceResults = [], repoRoot, mainBranch, pythonBin, budgetMs = TOTAL_BUDGET_MS, checkUnpinned = false, pipelineDir = null, checkReplay = false, checkRepro = false, deps = {} }) {
  const d = { ...DEFAULT_VERIFY_DEPS, ...deps };
  const result = { status: 'inconclusive', reasons: [], apply: null, tests: null, commands: [] };
  const inconclusive = (reason) => { result.reasons.push(reason); return result; };
  if (!String(rawDiff || '').trim()) return inconclusive('no diff to verify');
  const { worktreeDir, branchName } = worktreePaths(taskId);
  const deadline = Date.now() + budgetMs;
  const py = d.resolvePy({ explicit: pythonBin, repoRoot });
  let prepared = false;
  try {
    const prep = d.prepare(repoRoot, mainBranch, worktreeDir, branchName);
    prepared = true;
    if (!prep || !prep.ok) return inconclusive(`could not create a scratch worktree: ${(prep && prep.reason) || 'unknown'}`);
    d.relink(repoRoot, worktreeDir);
    // HUB1124 2/5: dry-run the patch before any apply or test. An empty or non-applying diff returns here with a kind verdict, and no test is run.
    const pre = require('./lib/verification-patch-precheck.js').precheckPatch({ diff: rawDiff, worktree: worktreeDir, deps: d.precheck || {} });
    if (pre.kind !== 'ok') {
      result.kind = pre.kind;
      result.apply = { applied: false, reason: pre.detail };
      return inconclusive(`${pre.kind}: ${pre.detail}`);
    }
    const applied = d.applyDiff(worktreeDir, rawDiff);
    result.apply = { applied: !!applied.applied, reason: applied.reason || null };
    if (!applied.applied) return inconclusive(`the diff does not apply to ${mainBranch} (often a slice that depends on an unmerged earlier one): ${applied.reason || 'unknown'}`);

    // 0. Do the changed files still parse? Decided before any test is spent on them.
    const syn = checkChangedFilesSyntax({ worktreeDir, files: extractChangedFiles(rawDiff), rawDiff, run: d.syntaxRun || d.run, py, repoRoot, d, deadline });
    result.syntax = { checked: syn.checked, skipped: syn.skipped, failed: syn.failed.map((f) => f.file), preexisting: syn.preexisting.map((f) => f.file) };
    if (syn.restoreFailed) return inconclusive('the diff could not be re-applied after the syntax base check, so nothing further was run');
    if (syn.unattributable.length) return inconclusive(`a changed file does not parse with the diff, but the diff could not be un-applied to tell whether the base already failed: ${syn.unattributable.map((f) => f.error).join('; ')}`);
    if (syn.failed.length) {
      result.status = 'failed';
      result.reasons.push(...syn.failed.map((f) => `syntax error in a file the diff changes -- ${f.error} (the base version parses; fix the syntax before anything else)`));
      return result;
    }

    let anyTimeout = false;
    let sandboxMissing = false;
    const notRunReasons = new Set();
    let anyExecuted = false;
    let flakyRetried = false;      // a failing file passed on a second run with the diff: the status is inconclusive, never failed or passed
    const failures = [];
    const failedSuites = [];       // suites that failed WITH the diff, pending attribution against the base
    const ranNoTest = [];   // the covering files that could not run: no test ran in them, or they could not start
    const contradictedCmds = [];   // claimed-PASS commands that exited non-zero WITH the diff, pending attribution
    const runOne = (bin, args, timeoutMs, { tolerateTimeout = false, cwd } = {}) => {
      const remaining = deadline - Date.now();
      if (remaining <= 1000) { if (!tolerateTimeout) anyTimeout = true; return { ran: true, timedOut: true, exitCode: null, output: '' }; }
      const r = d.run({ worktreeDir, bin, args, timeoutMs: Math.min(timeoutMs, remaining), pythonBin: py, mainRepoRoot: repoRoot, ...(cwd ? { cwd } : {}) });
      if (!r.ran) { sandboxMissing = true; notRunReasons.add(r.reason || 'bwrap sandbox unavailable'); return r; }
      anyExecuted = true;
      if (r.timedOut && !tolerateTimeout) anyTimeout = true;
      return r;
    };

    // 1. The tests that cover the changed files.
    const changed = extractChangedFiles(rawDiff);
    const found = d.findTests(worktreeDir, changed, rawDiff);
    const tiers = splitCoveringTiers(changed, found);
    const affected = tiers.primary;
    const suites = [];
    const depSuites = [];
    const jsArgs = (files) => ['--test', ...files];
    const pyArgs = (files) => pythonTestArgs(files, (f) => { try { return fs.readFileSync(path.join(worktreeDir, f), 'utf8'); } catch { return ''; } });
    // JS test files go to the runner their own package uses (lib/js-test-runner.js): node:test for plain .js, vitest for a package that declares it (.tsx!), and a
    // stated 'no runner' skip otherwise -- node cannot execute a .tsx, so running it anyway only ever produced a spurious failure.
    const jsPlan = partitionJsTests(worktreeDir, affected.js);
    const depJsPlan = partitionJsTests(worktreeDir, tiers.dependents.js);
    const vitestSuite = (pkgRel, files) => ({ label: 'vitest', bin: 'node', cwd: pkgRel || undefined, pkgRel, buildArgs: (fs2) => vitestArgs(pkgRel, fs2), files, parse: parseVitestFailures });
    const noRunner = [...jsPlan.none, ...depJsPlan.none];
    if (noRunner.length) { result.noRunner = noRunner.map((x) => ({ file: x.file, reason: x.reason })).slice(0, 12); }
    if (jsPlan.nodeTest.length) suites.push({ label: 'js', bin: 'node', buildArgs: jsArgs, files: jsPlan.nodeTest, parse: parseNodeTestFailures });
    for (const [pkgRel, files] of jsPlan.vitest) suites.push(vitestSuite(pkgRel, files));
    if (affected.py.length) suites.push({ label: 'py', bin: 'python', buildArgs: pyArgs, files: affected.py, parse: parsePythonFailures });
    if (depJsPlan.nodeTest.length) depSuites.push({ label: 'js', bin: 'node', buildArgs: jsArgs, files: depJsPlan.nodeTest, parse: parseNodeTestFailures });
    for (const [pkgRel, files] of depJsPlan.vitest) depSuites.push(vitestSuite(pkgRel, files));
    if (tiers.dependents.py.length) depSuites.push({ label: 'py', bin: 'python', buildArgs: pyArgs, files: tiers.dependents.py, parse: parsePythonFailures });
    // A vitest suite needs its package's node_modules inside the sandbox worktree (copied on demand, size-capped). If it cannot be provided the files are
    // reported as 'no runner' with the reason -- never as a failure of the diff.
    const provisioned = new Map();
    const ready = (s) => {
      if (s.label !== 'vitest') return true;
      if (!provisioned.has(s.pkgRel)) { let r; try { r = d.provision(repoRoot, worktreeDir, s.pkgRel); } catch (e) { r = { copied: false, reason: String((e && e.message) || e) }; } provisioned.set(s.pkgRel, r); }
      const r = provisioned.get(s.pkgRel);
      if (!r.copied) { result.noRunner = [...(result.noRunner || []), ...s.files.map((f) => ({ file: f, reason: `vitest cannot run: ${r.reason}` }))].slice(0, 12); return false; }
      return true;
    };
    for (let i = suites.length - 1; i >= 0; i -= 1) if (!ready(suites[i])) suites.splice(i, 1);
    for (let i = depSuites.length - 1; i >= 0; i -= 1) if (!ready(depSuites[i])) depSuites.splice(i, 1);
    if (suites.length) {
      result.tests = { ran: [], passed: true, failures: [], timedOut: false };
      // 2026-10-08: every covering file runs in its OWN process (cheapest first) instead of one `node --test a b c d`. TaxHarvest-style incident: the four
      // files covering the test-framework gate included src/local-draft.test.js, which alone takes ~9 minutes; in one process its timeout discarded the
      // three fast files' passes too, and the reviewers rejected on "unverified". Now a slow file leaves only ITSELF unverified. For a file the diff adds
      // named tests to, those tests run FIRST (seconds) and are recorded as partial evidence, so even a file that cannot finish whole says what ran.
      const sizeOf = (f) => { try { return fs.statSync(path.join(worktreeDir, f)).size; } catch { return 0; } };
      for (const s of suites) {
        for (const file of [...s.files].sort((a, b) => sizeOf(a) - sizeOf(b))) {
          const one = { ...s, files: [file] };
          const added = (s.label === 'js' || s.label === 'vitest') ? addedTestNames(rawDiff, file) : [];
          if (added.length) {
            const pattern = added.map(escapeRegex).join('|');
            // vitest: -t is its name filter; --passWithNoTests keeps the control run on the base (where the added tests do not exist) at exit 0, like node's.
            const narrowed = s.label === 'vitest'
              ? { ...s, files: [file], buildArgs: (files) => [...vitestArgs(s.pkgRel, files), '-t', pattern, '--passWithNoTests'] }
              : { ...s, files: [file], buildArgs: (files) => ['--test', `--test-name-pattern=${pattern}`, ...files] };
            const n = runOne(s.bin, narrowed.buildArgs([file]), TEST_TIMEOUT_MS, { tolerateTimeout: true, cwd: s.cwd });
            if (n.ran && !n.timedOut) {
              (result.tests.partial = result.tests.partial || []).push({ file, tests: added.slice(0, 12), count: added.length, passed: n.exitCode === 0 });
              if (n.exitCode !== 0) { result.tests.passed = false; failedSuites.push({ s: narrowed, names: capFailureMessages(s.parse(n.fullOutput), MAX_OUTPUT_CHARS), raw: n.fullOutput, missing: n.missingModules || [] }); }
            }
          }
          const r = runOne(s.bin, one.buildArgs(one.files), TEST_TIMEOUT_MS, { cwd: s.cwd });
          if (!r.ran) {
            // A covering file that could not start is no pass either, also beside a confirmed command. What the other files showed is kept, and they still run.
            ranNoTest.push({ file, runner: s.label, reason: r.reason });
            result.tests.couldNotRun = ranNoTest;
            if (result.tests.passed !== false) result.tests.passed = null;
            continue;
          }
          result.tests.ran.push(file);
          if (r.timedOut) { result.tests.timedOut = true; if (result.tests.passed !== false) result.tests.passed = null; (result.tests.timedOutFiles = result.tests.timedOutFiles || []).push(file); continue; }
          if (r.exitCode !== 0) {
            const noTestRan = classifyNoTestRan(r, one.buildArgs(one.files));
            if (noTestRan) {
              result.tests.ran = result.tests.ran.filter((f) => f !== file);   // a file that ran no test is not in `ran`
              ranNoTest.push({ file, runner: s.label, reason: noTestRan.reason });
              result.tests.couldNotRun = ranNoTest;
              if (result.tests.passed !== false) result.tests.passed = null;   // never a pass; a real failure of another file stays a failure
            } else {
              result.tests.passed = false;
              failedSuites.push({ s: one, names: capFailureMessages(s.parse(r.fullOutput), MAX_OUTPUT_CHARS), raw: r.fullOutput, missing: r.missingModules || [] });
            }
          }
        }
      }
      // Files that ran to completion and passed (the evidence the reviewers can lean on even when another file could not finish).
      if (result.tests) {
        const bad = new Set([...(result.tests.timedOutFiles || []), ...failedSuites.map((f) => f.s.files[0])]);
        result.tests.passedFiles = result.tests.ran.filter((f) => !bad.has(f));
      }
    }

    // 2. Re-run the commands the draft claims PASS on.
    for (const ar of (acceptanceResults || []).slice(0, MAX_COMMANDS)) {
      const cmds = extractRunnableCommands(ar.check);
      for (const c of cmds) {
        // A claimed command is re-run from the repo root. If its target does not exist there EVEN WITH the diff applied, the draft ran it from somewhere else
        // (e.g. `python3 -m unittest test_x` from python/dashboard/) and the exit code from here says nothing about the diff -- confirmed live 2026-09-30, HUB0068-02's
        // redraft. Skip it: neither a confirmation nor a contradiction.
        const missing = commandTargets(c).filter((t) => !fs.existsSync(path.join(worktreeDir, t)));
        if (missing.length) {
          result.commands.push({ criterion: ar.criterion, command: c.text, claimedPass: !!ar.pass, outcome: 'skipped', detail: `target not found from the repo root even with the diff applied (${missing.join(', ')}); the draft probably ran it from another directory` });
          continue;
        }
        const r = runOne(c.bin, c.args, COMMAND_TIMEOUT_MS);
        if (!r.ran) { result.commands.push({ criterion: ar.criterion, command: c.text, claimedPass: !!ar.pass, outcome: 'skipped', detail: r.reason }); continue; }
        let outcome;
        if (r.timedOut) outcome = 'inconclusive';
        else if (r.exitCode === 0) outcome = 'confirmed';
        else outcome = ar.pass ? 'contradicted' : 'confirmed-fail';
        const entry = { criterion: ar.criterion, command: c.text, claimedPass: !!ar.pass, outcome, exitCode: r.exitCode, detail: outcome === 'contradicted' ? r.output.slice(-800) : '' };
        result.commands.push(entry);
        if (outcome === 'contradicted') contradictedCmds.push({ entry, c });
      }
    }

    // 2a. Dependent tier: tests that only import a changed module. Run with whatever budget is left; a timeout or exhausted budget is
    // reported (result.tests.dependentsUnverified), never a reason for inconclusive. A real failure goes through the same base attribution.
    // 2026-11-01: ONE process per dependent file (cheapest first), like the primary tier. They used to run as one `node --test a b c` call, so a single
    // file that also fails on the base in this sandbox made the whole group unattributable and a REAL regression in a sibling file (src/context-trim-sweep.test.js,
    // 14/14 -> 14/17 on the red-test branch) was reported only as 'unverified'.
    if (result.tests && depSuites.length) {
      const depSizeOf = (f) => { try { return fs.statSync(path.join(worktreeDir, f)).size; } catch { return 0; } };
      for (const s of depSuites) {
        for (const file of [...s.files].sort((a, b) => depSizeOf(a) - depSizeOf(b))) {
          const one = { ...s, files: [file] };
          const r = runOne(s.bin, one.buildArgs(one.files), TEST_TIMEOUT_MS, { tolerateTimeout: true, cwd: s.cwd });
          if (!r.ran) continue;
          result.tests.dependents = [...(result.tests.dependents || []), file];
          if (r.timedOut) { result.tests.dependentsUnverified = [...(result.tests.dependentsUnverified || []), file]; continue; }
          if (r.exitCode !== 0) failedSuites.push({ s: one, dependent: true, names: capFailureMessages(s.parse(r.fullOutput), MAX_OUTPUT_CHARS), raw: r.fullOutput, missing: r.missingModules || [] });   // result.tests.passed is only touched once the failure is attributed to the diff
        }
      }
    }

    // 2b. Gate replay (src/gate-replay.js, brain dump 7/8): while the diff is still applied (step 3 reverses it), replay any gate/guard/detector the diff adds or changes
    // over tasks that already ran. Advisory data on the result; it never changes the status, and any failure here is swallowed.
    if (checkReplay && pipelineDir && deadline - Date.now() > REPLAY_MIN_REMAINING_MS) {
      try {
        result.replay = d.replay({
          rawDiff, worktreeDir, pipelineDir, mainBranch,
          run: (a) => d.run({ ...a, pythonBin: py, mainRepoRoot: repoRoot, timeoutMs: Math.min(a.timeoutMs || REPLAY_TIMEOUT_MS, Math.max(1000, deadline - Date.now())) }),
        });
      } catch { /* advisory */ }
    }

    // 3. Differential check: a failure only counts against the diff if the SAME check passes on the base. Tests that already fail on the base inside
    // this sandbox (a throwaway HOME with no ~/.local/state/..., no network, ...) say nothing about the diff -- confirmed live 2026-09-30, HUB0068-02: a
    // good draft was blocked because python/dashboard/test_start_pipeline_apply_root.py fails on the untouched base in the review sandbox. The diff is
    // reversed in this throwaway worktree and each failing check re-run; anything that also fails on the base is reported inconclusive, never a block.
    const unattributable = [];
    // A dependent-tier failure that cannot be pinned on the diff (it also fails on the base in this sandbox, cannot run, or cannot be re-checked)
    // is reported unverified; only a primary-tier one makes the whole result inconclusive.
    const unverifiedOrUnattributable = (f, msg) => {
      if (!f.dependent) { unattributable.push(msg); return; }
      const have = (result.tests && result.tests.dependentsUnverified) || [];
      result.tests.dependentsUnverified = [...have, ...f.s.files.filter((x) => !have.includes(x))];
    };
    if (failedSuites.length || contradictedCmds.length) {
      const back = d.unapplyDiff(worktreeDir, rawDiff);
      if (!back || !back.applied) {
        for (const f of failedSuites) unverifiedOrUnattributable(f, `covering ${f.s.label} tests failed, but the diff could not be reversed to check them against the base`);
        for (const x of contradictedCmds) { x.entry.outcome = 'inconclusive'; unattributable.push(`\`${x.c.text}\` failed, but the diff could not be reversed to check it against the base`); }
        if (result.tests && failedSuites.some((f) => !f.dependent)) result.tests.passed = null;
      } else {
        for (const f of failedSuites) {
          const unresolved = f.s.label === 'js' ? sandboxUnresolvedDependency(f.missing, repoRoot) : f.s.label === 'py' ? pythonSandboxUnresolvedDependency(f.missing, repoRoot, d.pyProbe(py, repoRoot)) : null;
          if (unresolved) {
            unverifiedOrUnattributable(f, `covering ${f.s.label} tests (${f.s.files.join(', ')}) could not run: sandbox cannot resolve ${unresolved} (present on the host, missing in the review sandbox), so the failure says nothing about the diff`);
            continue;
          }
          const baseFiles = f.s.files.filter((file) => fs.existsSync(path.join(worktreeDir, file)));
          let attributable = f.names;
          let baseTimedOut = false;
          let allPreexisting = false;
          let basePassed = false;        // the file passed on the base run: only then is a failure with the diff eligible for the one re-run
          let basePreexistingNames = [];  // the test names that also fail on the base run (an old failure in the same file)
          if (baseFiles.length) {
            const b = runOne(f.s.bin, f.s.buildArgs(baseFiles), TEST_TIMEOUT_MS, { tolerateTimeout: !!f.dependent, cwd: f.s.cwd });
            if (b.ran && b.timedOut) baseTimedOut = true;
            if (b.ran && !b.timedOut && b.exitCode === 0) basePassed = true;
            if (!b.ran || b.timedOut) attributable = null;                       // cannot tell -- do not block
            else if (b.exitCode !== 0) {
              const baseNames = f.s.parse(b.fullOutput || b.output);
              basePreexistingNames = baseNames;
              const fresh = f.names.filter((n) => !baseNames.includes(n));
              result.tests.preexisting = [...(result.tests.preexisting || []), ...f.names.filter((n) => baseNames.includes(n)).map((n) => cutText(n, MAX_OUTPUT_CHARS))];
              attributable = (baseNames.length && fresh.length) ? fresh : null;   // base fails with no nameable test = a whole-suite/env failure: not the diff's doing
              // Every test that fails WITH the diff is named and fails identically on the base: the diff introduced nothing. The rest of that file ran and passed,
              // so this is NOT unattributable -- it is a clean result with listed pre-existing failures (2026-10-08: agentic-draft-common.test.js has one test that
              // greps the live repo, fails in the sandbox's empty repo on base AND diff, and used to make the whole file "inconclusive").
              if (!attributable && f.names.length > 0 && baseNames.length > 0 && fresh.length === 0) allPreexisting = true;
            }
          }
          if (attributable && (attributable.length || !baseFiles.length)) {
            {
              // One re-run WITH the diff before a failure counts (a timing test under load), whatever the base did: a file that also fails on the base (an old
              // failure beside the flaky test), a test file the diff adds, and a file that passes on the base alike. A second run that clears every failure this
              // run named is inconclusive, never a pass and never a failure; a repeat of one of them still blocks.
              let again = null;
              const re = d.applyDiff(worktreeDir, rawDiff);
              if (re && re.applied) {
                try { again = runOne(f.s.bin, f.s.buildArgs(f.s.files), TEST_TIMEOUT_MS, { cwd: f.s.cwd }); }
                finally { d.unapplyDiff(worktreeDir, rawDiff); }
              }
              if (!again || !again.ran) {
                unverifiedOrUnattributable(f, `covering ${f.s.label} tests failed, and the second run could not start, so the failure is not decided here`);
                continue;
              }
              if (again.timedOut) {
                unverifiedOrUnattributable(f, `covering ${f.s.label} tests failed, and the second run timed out, so the failure is not decided here`);
                continue;
              }
              const againNames = again.exitCode === 0 ? [] : f.s.parse(again.fullOutput || again.output || '');
              const cleared = again.exitCode === 0 || (againNames.length > 0 && !attributable.some((n) => againNames.includes(n)) && againNames.every((n) => basePreexistingNames.includes(n)));
              if (cleared) {
                flakyRetried = true;
                result.reasons.push('failed once, passed on a second run');
                continue;
              }
            }
            result.tests.failures.push(...attributable.map((n) => cutText(n, MAX_OUTPUT_CHARS)));
            if (f.dependent) result.tests.passed = false;
            result.tests.raw = f.raw;
            failures.push(`covering ${f.s.label} tests failed`);
          } else {
            // Status stays inconclusive (the earlier, deliberately conservative contract), but a file whose ONLY failures also fail on the base is reported
            // as exactly that, so the reviewers see "the diff introduced nothing here" instead of an unexplained non-pass.
            if (allPreexisting) (result.tests.preexistingOnlyFiles = result.tests.preexistingOnlyFiles || []).push(...f.s.files);
            unverifiedOrUnattributable(f, baseTimedOut
              ? `covering ${f.s.label} tests (${f.s.files.join(', ')}) failed with the diff, but the same tests could not finish on ${mainBranch} either (timed out), so the failure could not be attributed to the diff`
              : `covering ${f.s.label} tests (${f.s.files.join(', ')}) already fail on ${mainBranch} in the review sandbox, so the failure is not caused by the diff`);
          }
        }
        for (const x of contradictedCmds) {
          // A command whose target does not exist on the base (a test file the diff itself adds) cannot fail there: the failure is the diff's.
          const targets = commandTargets(x.c);
          if (targets.some((t) => !fs.existsSync(path.join(worktreeDir, t)))) { failures.push(`\`${x.c.text}\` exited ${x.entry.exitCode} but the draft claimed PASS`); continue; }
          const b = runOne(x.c.bin, x.c.args, COMMAND_TIMEOUT_MS);
          if (b.ran && !b.timedOut && b.exitCode === 0) {
            // A claimed command that passes on the base but fails with the diff gets one re-run WITH the diff before it counts (a flaky command).
            let again = null;
            const re = d.applyDiff(worktreeDir, rawDiff);
            if (re && re.applied) {
              try { again = runOne(x.c.bin, x.c.args, COMMAND_TIMEOUT_MS); }
              finally { d.unapplyDiff(worktreeDir, rawDiff); }
            }
            if (!again || !again.ran || again.timedOut) { x.entry.outcome = 'inconclusive'; x.entry.detail = ''; unattributable.push(`\`${x.c.text}\` could not be re-run with the diff, so it says nothing about the diff`); continue; }
            if (again.exitCode === 0) { x.entry.outcome = 'inconclusive'; x.entry.detail = ''; flakyRetried = true; result.reasons.push('failed once, passed on a second run'); continue; }
          }
          if (b.ran && !b.timedOut && b.exitCode === 0) failures.push(`\`${x.c.text}\` exited ${x.entry.exitCode} but the draft claimed PASS`);
          else { x.entry.outcome = 'inconclusive'; x.entry.detail = ''; unattributable.push(`\`${x.c.text}\` also fails on ${mainBranch} in the review sandbox, so it says nothing about the diff`); }
        }
        if (result.tests && result.tests.passed === false && !result.tests.failures.length) result.tests.passed = null;   // every failing suite was already failing on the base
      }
    }
    if (failures.length) {
      // Explicit classification: this is a verification failure (deterministic gate failed after apply),
      // NOT a plan-degenerate or other upstream issue. Downstream consumers (context-outcomes.js) use
      // this to avoid misclassifying a real regression as a degenerate plan.
      result.status = 'failed';
      result.reasons.push(...failures);
      result.classification = 'verification-failure';
      result.outcome = 'tests-failed';
      result.failingOutput = failures.join('\n');
      result.evidence = null;
      return result;
    }
    // A covering file that could not run (no test ran, or pytest missing) is never a pass: the reviewers get the file, runner and reason, also beside a timeout or a file that already fails on the base.
    const couldNotRun = ranNoTest.map((c) => `covering ${c.runner} tests could not run on ${c.file}: ${c.reason}`);
    if (unattributable.length) return inconclusive([...couldNotRun, ...unattributable].join('; '));
    if (sandboxMissing && !anyExecuted) {
      const reasons = [...notRunReasons];
      const onlySandbox = !reasons.length || reasons.every((x) => x === 'bwrap sandbox unavailable');
      return inconclusive(onlySandbox ? 'the bwrap sandbox is unavailable, so nothing was executed' : `nothing was executed: ${reasons.join('; ')}`);
    }
    const unverified = (result.tests && result.tests.timedOutFiles) || [];
    if (anyTimeout || couldNotRun.length) {
      const late = unverified.length
        ? [`covering tests timed out after ${Math.round(TEST_TIMEOUT_MS / 1000)}s or the review budget (${unverified.length} file(s) unverified, not a failure: ${unverified.join(', ')})`]
        : anyTimeout ? ['a check timed out, which is not a failure'] : [];
      return inconclusive([...couldNotRun, ...late].join('; '));
    }
    const confirmed = (result.tests && result.tests.passed === true) || result.commands.some((c) => c.outcome === 'confirmed');
    if (!confirmed) return inconclusive('no covering tests and no runnable acceptance commands were found');
    result.status = 'passed';
    // Advisory, after the verdict is settled: never changes the status.
    // Test pinning check runs before unpinned hunk check -- it reverts production changes
    // and verifies tests fail on base, providing evidence the diff is needed.
    if (result.tests && result.tests.passed === true && suites.length) {
      try {
        const pinningResult = checkTestPinning({ worktreeDir, rawDiff, suites, run: d.run, d, deadline, py, repoRoot, isRefactor: false });
        if (pinningResult && pinningResult.ran) {
          if (pinningResult.blockedTests && pinningResult.blockedTests.length) result.blockedTests = pinningResult.blockedTests;
          if (pinningResult.advisoryTests && pinningResult.advisoryTests.length) result.advisoryTests = pinningResult.advisoryTests;
        }
      } catch { /* advisory: a failure here must never disturb the settled verdict */ }
    }
    if (checkUnpinned && result.tests && result.tests.passed === true && suites.length) {
      try {
        const unpinned = checkUnpinnedHunks({ worktreeDir, rawDiff, suites, run: d.run, d, deadline, py, repoRoot });
        if (unpinned && unpinned.total > 0) result.unpinned = unpinned;
      } catch { /* advisory: a failure here must never disturb the settled verdict */ }
    }
    // Last, because it reverts and restores the production hunks of the whole diff: nothing else runs on the tree after it.
    if (checkRepro && result.tests && result.tests.passed === true && suites.length) {
      try {
        const repro = checkFailsOnBase({ worktreeDir, rawDiff, suites, run: d.run, d, deadline, py, repoRoot });
        if (repro) result.repro = repro;
      } catch { /* advisory */ }
    }
    // A failure that passed on a second run keeps the status inconclusive, whatever else ran.
    if (flakyRetried) result.status = 'inconclusive';
    result.outcome = 'pass';
    result.failingOutput = null;
    result.evidence = null;
    return result;
  } catch (e) {
    const message = String((e && e.message) || e).slice(0, 200);
    inconclusive(`verification errored (${message})`);
    // The error came before the tests finished: the reviewers must not be told tests passed.
    result.tests = null;
    result.status = 'inconclusive';
    result.outcome = 'tool-error';
    result.failingOutput = null;
    result.evidence = message;
    return result;
  } finally {
    if (prepared) { try { d.cleanup(repoRoot, worktreeDir, branchName); } catch { /* best-effort */ } }
  }
}

// The verdict the prompt shows, from the verdictOf result in src/review-claim-verdict.js: 'passed' or 'failed' as is, and 'inconclusive' with the reason appended.
// Not yet wired into the verdict prompt; that is the next step.
function deriveVerdict(v) {
  if (!v || typeof v !== 'object') return 'inconclusive';
  if (v.verdict === 'passed' && (v.basis === 'tests' || v.basis === 'command')) return 'passed';
  if (v.verdict === 'failed') return 'failed';
  return v.reason ? `inconclusive:${v.reason}` : 'inconclusive';
}

module.exports = {
  deriveVerdict,
  unpinnedBlockDecision,
  extraCoveringMax,
  pythonTestArgs, pythonTestCommandNote, draftPython, checkChangedFilesSyntax, splitCoveringTiers, extractChangedSymbols, findSymbolCoveringTests, selectCoveringTests, DEFAULT_VERIFY_DEPS,
  verifyDiff, addedTestNames, relinkExternalDependencies, sandboxUnresolvedDependency, pythonSandboxUnresolvedDependency, unapplyPartialDiff, parseModifiedHunks, isTrivialHunk, isTestFile, checkUnpinnedHunks, MAX_UNPINNED_HUNKS, extractChangedFiles, extractRunnableCommands, classifyCommand, tokenize, runSandboxed, worktreePaths, capFailureMessages,
  COMMAND_TIMEOUT_MS, TEST_TIMEOUT_MS, TOTAL_BUDGET_MS, resolveTestTimeoutMs, DEFAULT_TEST_TIMEOUT_MS,
  checkFailsOnBase, splitDiffFiles, checkTestPinning,
};
