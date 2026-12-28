'use strict';

// Deterministic, scoped test-execution gate (2026-09-23, Grimmethy: "the review is adding
// 3-4 minutes to every single change we make -- that has to come down").
//
// This repo already has a real test suite (3,490 JS tests across 179 co-located
// *.test.js files, 442 Python tests) that NOTHING ever runs automatically -- no CI, no
// pre-merge hook, nothing. Confirmed live: change-review-86b45ff caught a diff that added
// a field to a return object but never updated its own test's exact-shape assertion --
// `node --test` would have failed instantly, deterministically, for free. The 3-4 minute
// LLM change_review call is reasoning ABOUT THE DIFF; it never actually runs anything, so
// it's neither faster nor more reliable than the test suite at catching "this diff breaks
// an existing test" -- it's strictly worse (slower, and only probabilistically likely to
// notice).
//
// Running the FULL suite as a gate is the wrong shape though -- measured live, 3,490 JS
// tests take 4m35s wall-clock, LONGER than the LLM call this exists to avoid. This module
// stays SCOPED: for a given set of changed files, it finds and runs only the test files
// that actually cover them (co-located <name>.test.js / test_<name>.py, the convention
// ~94% of this repo's own source files already follow, plus a bounded reverse-dependency
// search for a shared file's own dependents) so a typical small change checks in single-
// digit seconds, not minutes.
//
// What this can and cannot replace: it can fully replace the model for "does this diff
// break an EXISTING test" -- that's a fact, not a judgment call, and running the test IS
// the ground truth. It cannot replace semantic correctness review for a regression with
// NO existing test coverage (the change_review finding on 14e18c1, a crash on
// malformed-but-valid JSON, had no covering test anywhere -- no test suite, however
// complete, can fail a test that was never written). Callers should treat a `passed:
// true` result as "no test-detectable regression," never as "no regression."

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { boxed, isolationError, BOXED_SPAWN } = require('./test-box.js');

// Caps keep this "scoped" in fact, not just in name -- a hot shared utility (imported
// from dozens of files) could otherwise balloon the reverse-dependency search back
// toward full-suite time, exactly the thing this module exists to avoid.
const MAX_REVERSE_DEP_FILES = 8;
const MAX_TEST_FILES = 12;
const RUN_TIMEOUT_MS = 45000; // must stay well under the ~3-4min LLM call this replaces

function isTestFile(file) {
  return /\.test\.[jt]sx?$/i.test(file) || /(?:^|\/)test_[^/]+\.py$/i.test(file);
}

// The co-located test for a changed source file, if one actually exists on disk --
// <name>.test.js next to <name>.js (JS/TS), test_<name>.py next to <name>.py (Python).
function coLocatedTestFor(repoRoot, file) {
  if (/\.py$/i.test(file)) {
    const dir = path.dirname(file);
    const name = path.basename(file, '.py');
    if (name.startsWith('test_')) return null; // it IS a test file, not something with one
    const candidate = path.join(dir, `test_${name}.py`).replace(/\\/g, '/');
    return fs.existsSync(path.join(repoRoot, candidate)) ? candidate : null;
  }
  if (!/\.[jt]sx?$/i.test(file)) return null;
  const ext = path.extname(file);
  const base = file.slice(0, -ext.length);
  const candidate = `${base}.test${ext}`;
  return fs.existsSync(path.join(repoRoot, candidate)) ? candidate : null;
}

// Bounded reverse-dependency search: which OTHER test files, sitting in the changed
// file's own directory or its parent, require()/import it by relative path? Deliberately
// NOT a repo-wide grep -- a common basename (e.g. "config") would match unrelated modules
// everywhere and defeat the whole point of staying scoped. A dependent outside these two
// directories is out of scope for this gate; the LLM review (or a human) still sees it.
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function reverseDependents(repoRoot, file, alreadyIncluded) {
  if (!/\.[jt]sx?$/i.test(file) || isTestFile(file)) return [];
  const dir = path.dirname(file);
  const base = path.basename(file, path.extname(file));
  const searchDirs = [...new Set([dir, path.dirname(dir)])];
  // Matches require('./util') / require('./util.js') / import ... from "../util" -- same
  // quote char on both ends, base immediately followed by either the closing quote or a
  // JS/TS extension then the closing quote, never a longer name that merely starts with
  // base (e.g. "./utility" must NOT match a search for "util").
  // 2026-11-01: directory segments between the leading ./ or ../ and the base are allowed (require('./sdk/candidate-fulfillment.js') from a test one
  // directory above src/sdk). The old pattern needed the base right after ./, so a test that reached the module through a sub-directory was never
  // found: src/context-trim-sweep.test.js broke on a branch changing src/sdk/candidate-fulfillment.js and nothing ran it.
  const re = new RegExp(`(['"])\\.\\.?/(?:[^'"/\\n]+/)*${escapeRegExp(base)}(?:\\.[jt]sx?)?\\1`);
  const hits = [];
  for (const d of searchDirs) {
    let entries;
    try { entries = fs.readdirSync(path.join(repoRoot, d)); } catch { continue; }
    for (const name of entries) {
      if (!/\.test\.[jt]sx?$/i.test(name)) continue;
      const rel = path.join(d, name).replace(/\\/g, '/');
      if (alreadyIncluded.has(rel)) continue;
      let content;
      try { content = fs.readFileSync(path.join(repoRoot, rel), 'utf8'); } catch { continue; }
      if (re.test(content)) {
        hits.push(rel);
        if (hits.length >= MAX_REVERSE_DEP_FILES) return hits;
      }
    }
  }
  return hits;
}

// Python twin of reverseDependents: test files in the changed module's directory or its parent that `import <module>` or `from <module> import ...`
// (also a dotted prefix such as `from dashboard.chat_sessions import`). Same two-directory bound and cap as the JS finder; 2026-11-01: before this a changed
// .py file only ever got its test_<name>.py, so test_chat_turn_timings.py (it imports chat_sessions) broke on a chat_sessions.py change and was never run.
function reverseDependentsPy(repoRoot, file, alreadyIncluded) {
  if (!/\.py$/i.test(file) || isTestFile(file)) return [];
  const dir = path.dirname(file);
  const base = path.basename(file, '.py');
  if (!/^[A-Za-z_][\w]*$/.test(base)) return [];
  const searchDirs = [...new Set([dir, path.dirname(dir)])];
  const re = new RegExp(`^\\s*(?:from\\s+(?:[\\w.]+\\.)?${escapeRegExp(base)}\\s+import\\b|import\\s+(?:[\\w.]+\\.)?${escapeRegExp(base)}\\b)`, 'm');
  const hits = [];
  for (const d of searchDirs) {
    let entries;
    try { entries = fs.readdirSync(path.join(repoRoot, d)); } catch { continue; }
    for (const name of entries) {
      if (!/^test_[^/]+\.py$/i.test(name)) continue;
      const rel = path.join(d, name).replace(/\\/g, '/');
      if (alreadyIncluded.has(rel)) continue;
      let content;
      try { content = fs.readFileSync(path.join(repoRoot, rel), 'utf8'); } catch { continue; }
      if (re.test(content)) {
        hits.push(rel);
        if (hits.length >= MAX_REVERSE_DEP_FILES) return hits;
      }
    }
  }
  return hits;
}

// { js: [...], py: [...] } -- repo-relative paths of every test file this gate will run
// for the given changed files. Never throws; an unreadable directory just yields fewer
// hits, same "a gap here degrades to less coverage, not a crash" discipline the rest of
// this pipeline's advisory checks already follow.
function findAffectedTestFiles(repoRoot, changedFiles) {
  const js = new Set();
  const py = new Set();
  for (const file of changedFiles || []) {
    if (isTestFile(file)) {
      // The change touched a test file directly -- run that file itself.
      if (fs.existsSync(path.join(repoRoot, file))) (/\.py$/i.test(file) ? py : js).add(file);
      continue;
    }
    const co = coLocatedTestFor(repoRoot, file);
    if (co) (/\.py$/i.test(co) ? py : js).add(co);
  }
  for (const file of changedFiles || []) {
    for (const dep of reverseDependents(repoRoot, file, js)) {
      js.add(dep);
      if (js.size >= MAX_TEST_FILES) break;
    }
  }
  for (const file of changedFiles || []) {
    for (const dep of reverseDependentsPy(repoRoot, file, py)) {
      py.add(dep);
      if (py.size >= MAX_TEST_FILES) break;
    }
  }
  return { js: [...js].slice(0, MAX_TEST_FILES), py: [...py].slice(0, MAX_TEST_FILES) };
}

function parseNodeTestFailures(output) {
  const out = [];
  const re = /^not ok \d+ - (.+)$/gm;
  let m;
  while ((m = re.exec(output))) out.push(m[1].trim());
  return out;
}

function parsePyTestFailures(output) {
  const out = [];
  const re = /^(?:FAIL|ERROR): (.+)$/gm;
  let m;
  while ((m = re.exec(output))) out.push(m[1].trim());
  return out;
}

// Node's own test runner sets NODE_TEST_CONTEXT on itself (confirmed live: present on
// process.env at read time despite not showing up in Object.keys(process.env) -- it is
// not a normal env var). A CHILD `node --test` that inherits it believes it is a worker
// reporting results back to a parent test runner over IPC rather than running standalone,
// and exits 0 regardless of whether its own tests actually passed -- confirmed live, the
// exact way this module's own test suite silently produced false "passed: true" results
// for a fixture that fails every time run directly. Strips it (and anything else in the
// same family, defensively) so this gate's own verdict never depends on whether ITS
// caller happens to be running under a test runner.
//
// 2026-09-23 (change_review backlog incident): it must ALSO never hand the child the live
// pipeline's write targets. This runs inside the live pipeline process, so process.env carries
// AGENT_MANAGER_APPLY_REPO_ROOT (the real agent-manager-apply clone) and the plugin registration
// path; config.js derives every Docs/*_CANDIDATES.md path from applyRepoRoot, so a covering test
// that reaches for getConfig() (hygiene's change-review.test.js does -- 177 fixture lines appended
// to CHANGE_REVIEW_CANDIDATES.md in one reproduced run) writes its fixtures into the REAL apply
// clone. A dirty apply clone aborts every `git checkout`/`git rebase` in the triage batch, which
// blocked ~266 change_review tasks. Tests pin the roots they need themselves; anything they don't
// pin must fall back to a default, never to the live path.
const LIVE_PATH_ENV = [
  'AGENT_MANAGER_APPLY_REPO_ROOT',
  'AGENT_MANAGER_REPO_ROOT',
  'AGENT_MANAGER_CORE_REPO_ROOT',
  'AGENT_MANAGER_REGISTER_PATH',
  'AGENT_MANAGER_DOMAINS_PATH',
];
// `sandboxRoot` (a throwaway dir the caller owns) stands in for the two roots getConfig() requires
// at load time, so a test that pins nothing still gets a valid, harmless location.
function childEnv(sandboxRoot) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('NODE_TEST_')) continue;
    if (LIVE_PATH_ENV.includes(k) || /^AGENT_MANAGER_.*_(CANDIDATES|COVERAGE|CURSOR)_PATH$/.test(k)) continue;
    env[k] = v;
  }
  env.OLLAMA_URL = 'http://127.0.0.1:9';   // nothing listens: a test without its stub fails instead of using the card
  if (sandboxRoot) {
    env.AGENT_MANAGER_REPO_ROOT = sandboxRoot;
    env.AGENT_MANAGER_APPLY_REPO_ROOT = sandboxRoot;
  }
  return env;
}

function withSandbox(fn) {
  const sandbox = fs.mkdtempSync(path.join(require('os').tmpdir(), 'scoped-test-sandbox-'));
  try { return fn(sandbox); } finally { try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* best-effort */ } }
}

// Every suite here runs code a draft wrote, so it runs boxed (src/test-box.js). A missing program is then the box shell's exit 127.
function execBoxed(bin, args, opts) {
  const at = boxed(bin, args);
  return execFileSync(at.cmd, at.args, { ...opts, ...BOXED_SPAWN });
}
const couldNotStart = (e) => e.code === 'ENOENT' || e.status === 127;

// A timeout is NOT a failure -- confirmed live: src/local-draft.test.js's own header
// documents it can legitimately wait on a real `flock` for up to 600s under GPU-lane
// contention with the live pipeline (the exact condition this gate always runs under,
// since it executes DURING live pipeline processing). Conflating "didn't finish in
// RUN_TIMEOUT_MS" with "asserted something false" would auto-file a false "confirmed
// regression" on every commit touching a lock-contending file. `passed: null` marks this
// inconclusive -- same "stay silent, let the LLM decide" treatment as no-coverage-exists,
// never folded into a hard pass or fail.
function runNodeTests(repoRoot, files) {
  if (!files.length) return null;
  try {
    withSandbox((sandbox) => execBoxed('node', ['--test', ...files], {
      cwd: repoRoot, timeout: RUN_TIMEOUT_MS, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: childEnv(sandbox),
    }));
    return { ran: files, passed: true, failures: [] };
  } catch (e) {
    const timedOut = e.signal === 'SIGTERM' || e.code === 'ETIMEDOUT';
    const out = `${e.stdout || ''}${e.stderr || ''}`;
    return { ran: files, passed: timedOut || couldNotStart(e) ? null : false, failures: parseNodeTestFailures(out), raw: out.slice(0, 4000), timedOut };
  }
}

// vitest, for a package that declares it (lib/js-test-runner.js): started through node on its own entry point from the package dir. A package whose node_modules is
// not installed is INCONCLUSIVE (passed: null), never a regression.
function runVitestTests(repoRoot, pkgRel, files) {
  const pkgDir = path.join(repoRoot, pkgRel || '.');
  const { vitestArgs } = require('./lib/js-test-runner.js');
  const args = vitestArgs(pkgRel, files);
  if (!fs.existsSync(path.join(pkgDir, args[0]))) {
    return { ran: files, passed: null, failures: [], raw: `vitest is not installed for ${pkgRel || 'the repo root'} (run npm ci there)`, timedOut: false };
  }
  try {
    withSandbox((sandbox) => execBoxed('node', args, { cwd: pkgDir, timeout: RUN_TIMEOUT_MS, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: childEnv(sandbox) }));
    return { ran: files, passed: true, failures: [] };
  } catch (e) {
    const timedOut = e.signal === 'SIGTERM' || e.code === 'ETIMEDOUT';
    const out = `${e.stdout || ''}${e.stderr || ''}`;
    return { ran: files, passed: timedOut || couldNotStart(e) ? null : false, failures: require('./lib/js-test-runner.js').parseVitestFailures(out), raw: out.slice(0, 4000), timedOut };
  }
}

// JS test files run through the runner their own package uses: node:test, or vitest for a package that declares it. 2026-10-08: every file used to go to `node --test`,
// which cannot execute a .tsx, so a commit touching a component with a vitest test would have auto-filed a false "confirmed regression" (change_review). Files with no
// usable runner are simply not run: they are no evidence either way. Verdicts combine like runScopedTests does: any false wins, else any null, else true.
function runJsTests(repoRoot, files) {
  if (!files.length) return null;
  const { partitionJsTests } = require('./lib/js-test-runner.js');
  const plan = partitionJsTests(repoRoot, files);
  const parts = [];
  if (plan.nodeTest.length) parts.push(runNodeTests(repoRoot, plan.nodeTest));
  for (const [pkgRel, group] of plan.vitest) parts.push(runVitestTests(repoRoot, pkgRel, group));
  const real = parts.filter(Boolean);
  if (!real.length) return null;
  if (real.length === 1) return real[0];
  const verdicts = real.map((x) => x.passed);
  return {
    ran: real.flatMap((x) => x.ran),
    passed: verdicts.includes(false) ? false : verdicts.includes(null) ? null : true,
    failures: real.flatMap((x) => x.failures || []),
    raw: real.map((x) => x.raw).filter(Boolean).join('\n').slice(0, 4000),
    timedOut: real.some((x) => x.timedOut),
  };
}

// Defaults to the repo's own .venv when the caller doesn't name an interpreter -- plain
// `python3` is whatever's on PATH, which on this machine is the bare system interpreter
// with no project dependencies installed (confirmed live: every test that imports app.py
// failed with "ModuleNotFoundError: No module named 'flask'", a false regression signal
// for 100% of Python-touching commits, not a real one -- Flask lives only in
// <repoRoot>/.venv, same venv the dashboard itself is actually launched with).
function defaultPythonBin(repoRoot) {
  const venvPy = path.join(repoRoot, '.venv', 'bin', 'python');
  return fs.existsSync(venvPy) ? venvPy : 'python3';
}

function runPyTests(repoRoot, files, pythonBin) {
  if (!files.length) return null;
  const modules = files.map((f) => f.replace(/\.py$/, '').replace(/\//g, '.'));
  try {
    withSandbox((sandbox) => execBoxed(pythonBin || defaultPythonBin(repoRoot), ['-m', 'unittest', ...modules], {
      cwd: repoRoot, timeout: RUN_TIMEOUT_MS, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: childEnv(sandbox),
    }));
    return { ran: files, passed: true, failures: [] };
  } catch (e) {
    const timedOut = e.signal === 'SIGTERM' || e.code === 'ETIMEDOUT';
    const out = `${e.stdout || ''}${e.stderr || ''}`;
    return { ran: files, passed: timedOut || couldNotStart(e) ? null : false, failures: parsePyTestFailures(out), raw: out.slice(0, 4000), timedOut };
  }
}

// The gate itself. Returns null when there is nothing to check (no covering test exists
// for any changed file -- the common, expected case for a repo with ~94% but not 100%
// co-location, and the ONLY case where this stays silent rather than reporting a real
// pass/fail). Otherwise { passed, ran, failures, jsRaw, pyRaw }. Never throws -- a runner-
// level problem (missing python3, a bad cwd) degrades to null exactly like "no covering
// test", never blocks the caller on this check's OWN failure.
function runScopedTests(repoRoot, changedFiles, opts = {}) {
  let affected;
  try {
    affected = findAffectedTestFiles(repoRoot, changedFiles);
  } catch {
    return null;
  }
  if (!affected.js.length && !affected.py.length) return null;
  const unboxable = isolationError(RUN_TIMEOUT_MS);
  if (unboxable) { console.error(`[scoped-test-runner] no covering test was run -- ${unboxable}`); return null; }
  let jsResult = null;
  let pyResult = null;
  try { jsResult = runJsTests(repoRoot, affected.js); } catch { /* degrade below */ }
  try { pyResult = runPyTests(repoRoot, affected.py, opts.pythonBin); } catch { /* degrade below */ }
  if (!jsResult && !pyResult) return null;
  // Combine per-suite verdicts: a real `false` (an actual assertion failed) always wins --
  // that's a genuine confirmed regression regardless of what the other suite did. Absent
  // that, a `null` (timed out -- inconclusive, not "passed") makes the combined result
  // inconclusive too, since claiming `passed: true` when one suite never actually finished
  // would be just as wrong as claiming `passed: false`. Only true+true (or a suite that
  // didn't run at all) combines to true.
  const verdicts = [jsResult ? jsResult.passed : undefined, pyResult ? pyResult.passed : undefined]
    .filter((v) => v !== undefined);
  const anyFalse = verdicts.includes(false);
  const anyNull = verdicts.includes(null);
  const passed = anyFalse ? false : anyNull ? null : true;
  if (passed === null) return null;
  return {
    passed,
    ran: [...(jsResult ? jsResult.ran : []), ...(pyResult ? pyResult.ran : [])],
    failures: [...((jsResult && jsResult.failures) || []), ...((pyResult && pyResult.failures) || [])],
    jsRaw: jsResult && jsResult.raw,
    pyRaw: pyResult && pyResult.raw,
  };
}

// Whole-suite detector for run_bash (the builder's own shell). A builder runs its covering test files by name; the whole suite
// (npm test, node --test with no file, unittest discover over a tree) belongs to review and the checker, and starting it holds
// the shared lock and load for 25-50 minutes. Splits on shell separators and substitution boundaries, so `cd x && npm test`,
// `$(npm test)` and `npm test | tail` are caught. A segment that names a test file is never whole-suite: `npm test -- src/x.test.js` runs.
const NAMED_TEST_FILE_RE = /\.test\.[cm]?[jt]sx?\b|(?:^|[\s\/"'])test_[^\s\/*]*\.py\b/;

// Splits a shell command into segments on && || ; | & newline ( ) $( and backtick, but only OUTSIDE single and double quotes.
// A & inside a redirection (2>&1, &>, >&) is not a separator. An unterminated quote makes the rest one segment.
function splitShellSegments(command) {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    const n = command[i + 1];
    if (quote) {
      if (quote === '"' && c === '\\' && n !== undefined) { cur += c + n; i++; continue; }
      if (c === quote) quote = null;
      cur += c;
      continue;
    }
    if (c === '\\' && n !== undefined) { cur += c + n; i++; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '$' && n === '(') { out.push(cur); cur = ''; i++; continue; }
    if (c === '&') {
      if (n === '>' || command[i - 1] === '>') { cur += c; continue; }
      out.push(cur); cur = '';
      if (n === '&') i++;
      continue;
    }
    if (c === '\n' || c === ';' || c === '|' || c === '(' || c === ')' || c === '`') { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}

// Wrapper prefixes stripped before a segment is judged. Each match consumes at least one character.
const WRAPPER_PREFIX_RES = [
  /^[({]\s*/,
  /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/,
  /^timeout\s+(?:(?:-s\s+\S+|-k\s+\S+|-[-\w]+(?:=\S+)?)\s+)*[\d.]+[smhd]?\s+/,
  /^nice\s+(?:-n\s*-?\d+\s+|-\d+\s+)?/,
  /^(?:nohup|time)\s+/,
  /^env\s+(?:-[-\w]+\s+)*/,
  /^command\s+(?:-[pvV]\s+)*/,
  /^(?:do|then|else)\s+/,
  /^xargs\s+(?:-[-\w]+(?:\s+\d+)?\s+)*/,
];

// Strips wrappers and assignments until the segment stops changing.
function stripWrappers(raw) {
  let seg = raw.trim();
  for (;;) {
    const before = seg;
    for (const re of WRAPPER_PREFIX_RES) seg = seg.replace(re, '');
    if (seg === before) return seg;
  }
}
const WHOLE_SUITE_SEGMENT_RES = [
  /^npm\s+(?:--prefix\s+\S+\s+)?(?:run\s+)?(?:test|t)(?![\w:-])/,
  /^yarn\s+(?:run\s+)?test(?![\w:-])/,
  /^node\s+--test(?=\s|$)/,
  /\bunittest\s+discover\b/,
  /-m\s+unittest\s*$/,
];

// A node --test or unittest argument that is a glob over every file in a directory (src/*.test.js), not a narrow one (src/node-intake*.test.js).
const WHOLE_GLOB_RE = /(?:^|[\s\/"'])\*[^\s\/"']*\.test\.[cm]?[jt]sx?(?=$|[\s"'])/;
// A for loop whose glob starts with * in its basename, over test files.
const FOR_OVER_TESTS_RE = /^for\s+\S+\s+in\s+(?:\S*\/)?\*[^\s\/]*test/;
// grep/rg and similar only search for text; a quoted whole-suite phrase is not a command.
const SEARCH_TOOL_RE = /^(?:grep|egrep|fgrep|rg|ag|ack|git\s+grep)\b/;

function isWholeSuiteSegment(raw) {
  const seg = stripWrappers(raw);
  if (!seg) return false;
  // sh/bash -c: the quoted body is judged as its own command.
  const shell = /^(?:bash|sh)\s+-c\s+(?:"([\s\S]*)"|'([\s\S]*)')\s*$/.exec(seg);
  if (shell) return isWholeSuiteCommand(shell[1] !== undefined ? shell[1] : shell[2]);
  if (SEARCH_TOOL_RE.test(seg)) return false;
  if (FOR_OVER_TESTS_RE.test(seg)) return true;
  if (!WHOLE_GLOB_RE.test(seg) && NAMED_TEST_FILE_RE.test(seg)) return false;
  if (/-m\s+pytest\b/.test(seg)) return !/\s\S+\.py\b/.test(seg.replace(/^.*?-m\s+pytest\b/, ''));
  // unittest discover with -s is the whole suite unless -p names one file with no *.
  if (/\bunittest\s+discover\b/.test(seg) && /(?:^|\s)-s(?:\s|=|$)/.test(seg)) {
    const p = /(?:^|\s)-p\s*=?\s*["']?([^"'\s]+)/.exec(seg);
    if (p && !p[1].includes('*')) return false;
  }
  // Quoted text (a grep pattern, a -p glob, a --test-name-pattern) is not part of the command's shape.
  const unquoted = seg.replace(/"[^"]*"|'[^']*'/g, '""');
  return WHOLE_SUITE_SEGMENT_RES.some((re) => re.test(unquoted));
}

// A heredoc body is file content, not a command: keep only its header line.
const HEREDOC_RE = /<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1[^\n]*\n[\s\S]*?\n\s*\2[ \t]*(?=\n|$)/g;
function dropHeredocBodies(command) {
  return command.replace(HEREDOC_RE, (m) => m.slice(0, m.indexOf('\n')));
}

function isWholeSuiteCommand(command) {
  if (typeof command !== 'string') return false;
  return splitShellSegments(dropHeredocBodies(command)).some((raw) => isWholeSuiteSegment(raw));
}

// The answer a builder gets back instead of a whole-suite run: the covering test files for the files changed so far, by name.
// Never throws; a failed selection still refuses the command and says so.
function wholeSuiteAnswer(repoRoot, changedFiles, command) {
  let affected = { js: [], py: [] };
  try { affected = findAffectedTestFiles(repoRoot, Array.isArray(changedFiles) ? changedFiles : []); } catch (e) {
    return `The whole test suite is not run from run_bash (it holds the shared lock and load for 25-50 minutes). Test selection failed (${e && e.message ? e.message : e}); name the test file you need explicitly, e.g. node --test src/<name>.test.js.`;
  }
  const files = [...affected.js, ...affected.py];
  if (!files.length) {
    return 'The whole test suite is not run from run_bash (it holds the shared lock and load for 25-50 minutes). No changed file has a covering test yet: name the test file explicitly, e.g. `node --test src/<name>.test.js` or `python3 -m unittest <dir>/test_<name>.py`. When the acceptance criterion says all tests pass or the full suite is green, name the covering test files you ran and write that the full run belongs to the merge checker.';
  }
  const parts = [];
  if (affected.js.length) parts.push(`node --test ${affected.js.join(' ')}`);
  if (affected.py.length) parts.push(affected.py.map((f) => `python3 -m unittest ${f}`).join(' && '));
  return `The whole test suite is not run from run_bash (it holds the shared lock and load for 25-50 minutes); review and the merge checker run it. Run the covering test files instead: ${parts.join(' ; ')}. To judge a failure against the base, run that same file on the base copy. When the acceptance criterion says all tests pass or the full suite is green, name the covering test files you ran and write that the full run belongs to the merge checker.`;
}

// Whether the task's own words (rawText or acceptance criteria) ask for the whole suite. A sentence that forbids it ('never the whole suite',
// 'not the whole suite') wins; otherwise a whole-suite command or a sentence that asks to run the whole or full test suite makes it true.
const FORBIDS_WHOLE_SUITE_RE = /\b(?:never|not|don'?t)\s+(?:run\s+|execute\s+)?(?:the\s+)?(?:whole|full)\s+(?:test\s+)?suite\b/i;
// A bare `node --test` (nothing after it) is not a request for the whole suite.
const BARE_NODE_TEST_RE = /\bnode\s+--test(?=\s*(?:$|[`'".,;:)]))/g;
const ASKS_WHOLE_SUITE_RE = /\b(?:run|runs|running|execute)\b[^.\n]*\b(?:whole|full)\s+(?:test\s+)?suite\b/i;

function taskAsksWholeSuite(task) {
  const pc = task && task.promptContext;
  if (!pc || typeof pc !== 'object') return false;
  const ac = pc.acceptanceCriteria;
  const texts = [typeof pc.rawText === 'string' ? pc.rawText : '', ...(Array.isArray(ac) ? ac.map(String) : [typeof ac === 'string' ? ac : ''])];
  // Sentences and lines only: splitting on bare dots would cut `npm test -- src/x.test.js` apart.
  const sentences = texts.flatMap((t) => t.split(/\n+|\.\s+/)).map((s) => s.trim()).filter(Boolean);
  if (sentences.some((s) => FORBIDS_WHOLE_SUITE_RE.test(s))) return false;
  return sentences.some((s) => ASKS_WHOLE_SUITE_RE.test(s) || isWholeSuiteCommand(s.replace(BARE_NODE_TEST_RE, ' ')));
}

module.exports = {
  childEnv,
  taskAsksWholeSuite,
  isWholeSuiteCommand,
  wholeSuiteAnswer,
  findAffectedTestFiles,
  reverseDependentsPy,
  runScopedTests,
  runJsTests,
  runPyTests,
  parseNodeTestFailures,
  parsePyTestFailures,
  MAX_REVERSE_DEP_FILES,
  MAX_TEST_FILES,
  RUN_TIMEOUT_MS,
};
