'use strict';

const fs = require('fs');
const path = require('path');
const { dropGitWriteCriteria } = require('./lib/git-ownership.js');
const { replaceWholeSuiteCriteria } = require('./lib/whole-suite-criteria.js');
const { taskAsksWholeSuite } = require('./scoped-test-runner.js');
const { frameworkAvailability } = require('./lib/test-framework.js');

// Per-task acceptance criteria for adhoc tasks (2026-09-04) -- component 2 of the "plan
// mode" port. A task can carry an explicit "definition of done"; when it doesn't, the plan
// pass is asked to STATE one. Downstream: tier 3 must report a real check per criterion in
// an "Acceptance:" block, review holds the diff to every criterion, and (opt-in) an
// acceptanceCommand is run against the applied branch before commit.
//
// Nothing here calls a model. reviewGuidance / reviewCompletenessQuestion are already
// per-task dynamic (resolveDynamicReviewField), so the review side needs no plumbing --
// task-sources.js's adhocReviewCompletenessQuestion just folds task.acceptanceCriteria in.

const MAX_CRITERIA = 8;
const MAX_CRITERION_CHARS = 240;

// Splits one acceptance line longer than MAX_CRITERION_CHARS into complete lines: at sentence
// ends first, then at clause ends (';' or ','), re-packing pieces while they still fit. A line
// with no break point comes back whole.
function splitLongLine(s) {
  const text = String(s).trim();
  if (text.length <= MAX_CRITERION_CHARS) return [text];
  const units = [];
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    if (sentence.length <= MAX_CRITERION_CHARS) { units.push(sentence); continue; }
    units.push(...sentence.split(/(?<=[;,])\s+/));
  }
  const lines = [];
  for (const u of units) {
    const last = lines.length - 1;
    if (last >= 0 && lines[last].length + 1 + u.length <= MAX_CRITERION_CHARS) lines[last] += ' ' + u;
    else lines.push(u);
  }
  return lines;
}

function normalizeList(value) {
  let items = [];
  if (Array.isArray(value)) {
    items = value.map((v) => String(v || '').trim());
  } else if (typeof value === 'string') {
    items = value.split('\n').map((l) => l.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim());
  }
  return items.filter(Boolean).flatMap(splitLongLine);
}

// Plan-time invented-identifier guard (HUB0749). A backticked identifier in a plan's
// CRITERIA: bullet must be named in the request, in the plan's own steps, or exist in the
// repo. If it is in none of them, the plan invented it: the bullet is tagged 'invented
// identifier' (that name's backticks removed). A bullet is never dropped here, and its
// original text comes back in `invented` for the caller's advisory. Lookups are read-only
// git (grep / ls-files) through execFileSync with no shell and a time limit.
const { execFileSync } = require('child_process');
const { exactPatchOf, exactPatchCriteria } = require('./lib/exact-patch.js');
const INVENTED_TAG = 'invented identifier';
const INVENTED_HINT = 'not in the request, the plan steps or the repo; meet the intent with the real name';
const INVENTED_LOOKUP_TIMEOUT_MS = 5000;
const CHECKABLE_TOKEN_RE = /^[A-Za-z0-9_$./@-]+$/;
const BARE_LITERAL_RE = /^(?:true|false|null|undefined|NaN|-?[0-9]+(?:[.][0-9]+)?)$/;

function isWordChar(ch) { return /[A-Za-z0-9_$]/.test(ch); }

// True when token occurs in text as a whole identifier (no word character touching either side).
function mentionedIn(text, token) {
  if (!text || !token) return false;
  if (token.includes('/')) return text.includes(token);
  let from = 0;
  for (;;) {
    const i = text.indexOf(token, from);
    if (i < 0) return false;
    if (!isWordChar(text.charAt(i - 1)) && !isWordChar(text.charAt(i + token.length))) return true;
    from = i + 1;
  }
}

// Default lookup for a repo root: the token must occur in the tracked files (git grep -F:
// literal, no regex), or, when it holds a slash, be a tracked path (git ls-files). A slash
// does not make it a path: `application/json` and `origin/master` are found by the grep.
// git grep exits 1 for no match; any other failure throws to the caller.
function defaultIsInRepo(repoRoot) {
  const execOpts = { encoding: 'utf8', timeout: INVENTED_LOOKUP_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] };
  return (token) => {
    try {
      execFileSync('git', ['-C', repoRoot, 'grep', '-q', '-F', '-e', token], execOpts);
      return true;
    } catch (e) {
      if (!e || e.status !== 1) throw e;
    }
    // ls-files refuses a path outside the repo (exit 128), so such a token is not looked up.
    if (!token.includes('/') || token.split('/').includes('..')) return false;
    const rel = token.replace(/^\.\//, '');
    if (execFileSync('git', ['-C', repoRoot, 'ls-files', '--', rel], execOpts).trim().length > 0) return true;
    // A path not tracked where it was written is found by its file name (./x/y.js -> src/y.js).
    const base = path.posix.basename(rel);
    return execFileSync('git', ['-C', repoRoot, 'ls-files'], execOpts).split('\n').some((f) => path.posix.basename(f) === base);
  };
}

function inventedLookup(o) {
  if (typeof o.isInRepo === 'function') return o.isInRepo;
  if (typeof o.repoRoot === 'string' && o.repoRoot) return defaultIsInRepo(o.repoRoot);
  return null;
}

// A token is known when the request names it or the lookup finds it. A dotted name
// (obj.fn) is also known when its last segment is.
function isKnownToken(token, requestText, lookup) {
  if (mentionedIn(requestText, token) || lookup(token)) return true;
  if (token.includes('/') || !token.includes('.')) return false;
  const last = token.split('.').pop();
  return Boolean(last) && (mentionedIn(requestText, last) || lookup(last));
}

// A name the criterion says must not appear (no, not, never, without) in its clause is not
// invented. A quoted sample value (an example, input, argument or role given in quote marks)
// is not invented either. Both are read from the criterion text, not the whole plan.
const NOT_CLAUSE_RE = /\b(?:no|not|never|without)\b/i;
const SAMPLE_CUE_RE = /\b(?:example|e\.g\.|for instance|such as|sample|given|input|argument|role)/i;
const QUOTE_CLASS = "['\"\\u2018\\u2019\\u201c\\u201d]";

// The clause (text between sentence ends, ';' or ',') that holds index i.
function clauseAt(text, i) {
  for (const m of text.matchAll(/[^.;,!?]+/g)) {
    if (i >= m.index && i < m.index + m[0].length) return m[0];
  }
  return text;
}

// True when token t is quoted in the criterion text and the text gives it as an example.
function quotedSample(text, t) {
  if (!SAMPLE_CUE_RE.test(text)) return false;
  const esc = t.replace(/[.*+?^${}()|[\]\\\/-]/g, '\\$&');
  return new RegExp(QUOTE_CLASS + '\\s*`?' + esc + '`?\\s*' + QUOTE_CLASS).test(text);
}

// A literal tag in a plan bullet is removed before the guard runs, so only the harness sets it.
const INVENTED_TAG_RE = /\[invented identifier: [^\]]*\]\s*/g;
function stripInventedTags(text) { return String(text).replace(INVENTED_TAG_RE, '').trim(); }

// criteria: string[] (plan bullets). opts: { requestText, isInRepo, repoRoot }.
// Returns { criteria, invented }: as many criteria as came in, and in invented the ORIGINAL
// text of every one that was tagged. With no lookup (no isInRepo, no repoRoot) the list comes back
// untouched. A throwing lookup also leaves it untouched and sets `skipped` to the message.
function tagInventedIdentifiers(criteria, opts) {
  const o = opts || {};
  const list = Array.isArray(criteria) ? criteria : [];
  const lookup = inventedLookup(o);
  if (!lookup) return { criteria: list, invented: [] };
  const requestText = typeof o.requestText === 'string' ? o.requestText : '';
  const cache = new Map();
  const cached = (t) => {
    if (!cache.has(t)) cache.set(t, lookup(t) === true);
    return cache.get(t);
  };
  try {
    const out = [];
    const invented = [];
    for (const c of list) {
      const unknown = [];
      for (const m of String(c).matchAll(/`([^`]+)`/g)) {
        const t = m[1].trim();
        if (!CHECKABLE_TOKEN_RE.test(t) || t.startsWith('-') || t.startsWith('/') || BARE_LITERAL_RE.test(t)) continue;
        const text = String(c);
        if (NOT_CLAUSE_RE.test(clauseAt(text, m.index)) || quotedSample(text, t)) continue;
        if (!unknown.includes(t) && !isKnownToken(t, requestText, cached)) unknown.push(t);
      }
      if (!unknown.length) { out.push(c); continue; }
      invented.push(c);
      let plain = String(c);
      for (const t of unknown) plain = plain.split('`' + t + '`').join(t);
      out.push('[' + INVENTED_TAG + ': ' + unknown.join(', ') + ' (' + INVENTED_HINT + ')] ' + plain);
    }
    return { criteria: out, invented };
  } catch (e) {
    return { criteria: list, invented: [], skipped: String((e && e.message) || e) };
  }
}

// Trailing "CRITERIA:" block in the plan text -> the bullets under it (until a blank line
// or EOF). Tolerates `- `, `* `, `1. `, `1) ` bullets.
function parseCriteriaBullets(planText) {
  const text = String(planText || '');
  const m = text.match(/^\s*CRITERIA:\s*$/im);
  if (!m) return [];
  const rest = text.slice(m.index + m[0].length).split('\n');
  const out = [];
  for (const line of rest) {
    if (!line.trim()) { if (out.length) break; else continue; }
    // AFTER MERGE: lines are kept in the plan text for the human reviewer but are
    // NOT criteria -- the draft sandbox cannot run them (no browser, no live service,
    // no network). Mirrors the same contract as GIT_OWNERSHIP_RULE in lib/git-ownership.js.
    // Handles both bare "AFTER MERGE: ..." and bullet-formatted "- AFTER MERGE: ..." / "1. AFTER MERGE: ...".
    if (/^(?:[-*]|\d+[.)])?\s*AFTER MERGE:/.test(line.trim())) continue;
    const b = line.match(/^\s*(?:[-*]|\d+[.)])\s+(.+?)\s*$/);
    if (!b) { if (out.length) break; else continue; }
    out.push(b[1].trim());
  }
  return normalizeList(out);
}

// Lines starting with AFTER MERGE: (optionally bulleted or numbered) -> the text after the prefix, trimmed, empty entries dropped. These are checks for after the branch merges, not criteria.
function parseAfterMergeChecks(planText) {
  const re = /^(?:[-*]|\d+[.)])?\s*AFTER MERGE:/;
  return String(planText || '').split('\n').map((l) => l.trim()).filter((l) => re.test(l)).map((l) => l.replace(re, '').trim()).filter(Boolean);
}

// Plan CRITERIA: bullets -> strings. Without opts this is the plain parse; with opts the
// invented-identifier guard (tagInventedIdentifiers) runs on the result.
function parseCriteriaBlock(planText, opts) {
  const bullets = parseCriteriaBullets(planText);
  return opts ? tagInventedIdentifiers(bullets, opts).criteria : bullets;
}

// The plan text without the bullets of its CRITERIA: block. The block ends where parseCriteriaBullets ends it: at the first blank or non-bullet line after a bullet.
function planTextOutsideCriteria(planText) {
  const m = planText.match(/^\s*CRITERIA:\s*$/im);
  if (!m) return planText;
  const rest = planText.slice(m.index + m[0].length).split('\n');
  let seen = false;
  let end = rest.length;
  for (let i = 0; i < rest.length; i++) {
    if (/^\s*(?:[-*]|\d+[.)])\s+\S/.test(rest[i])) { seen = true; continue; }
    if (seen) { end = i; break; }
  }
  return planText.slice(0, m.index) + '\n' + rest.slice(end).join('\n');
}

// True when that text holds more than a Principles section ('## Principles' and its 'P-n: answer' lines).
function hasPlanSteps(text) {
  return text.split('\n').some((l) => l.trim() && !/^\s*(?:#+\s*Principles\b|[-*]?\s*P-\d+\s*:)/i.test(l));
}

// File-path-shaped tokens found anywhere in a task's own edit-instruction prose (not
// just a structured "Files:" line, which most adhoc tasks don't have) -- deliberately
// broader-recall than adhoc-diff-sanity.js's extractDeclaredTargets, which only scans
// the TITLE for this purpose. Sentence-scoped and restriction-aware for the same reason:
// a file named only inside a "do not touch X" clause is not a declared edit target.
const FILE_TOKEN_RE = /\b(?:src|python|scripts|lib|tests?|docs)\/[\w./@-]*[\w]|\b[\w-]+\.(?:js|jsx|ts|tsx|py|sh|go|rb|rs|java|html|css|json|ya?ml)\b/gi;
const RESTRICTION_SENTENCE_RE = /\b(?:do ?n(?:'?o?)?t|don['’]t|never|must not|no other|nothing (?:else |but )?(?:in|under)|not (?:touch|modif|chang|edit))\b.*?\b(?:touch\w*|modif\w+|chang\w+|edit\w+|alter\w+|updat\w+|delet\w+|writ\w+ (?:to|into))\b|\b(?:never|does ?n(?:'?o)?t) (?:touch\w*|modif\w+)\b/i;

function declaredEditFiles(rawText) {
  const out = new Set();
  for (const sentence of String(rawText || '').split(/(?<=[.!?:;])\s+|\n+/)) {
    if (RESTRICTION_SENTENCE_RE.test(sentence)) continue;
    for (const m of sentence.matchAll(FILE_TOKEN_RE)) out.add(m[0].replace(/^\.\//, ''));
  }
  return [...out];
}

// dropSingleFileScopeContradictions (2026-09-15) -- the plan pass writes its own
// CRITERIA: bullets (prompts.js's "definition of done" instruction) with no visibility
// into whether the SAME task also names a second file elsewhere in its own prose. Root-
// caused live on adhoc-add-getsecondbraindir-and-requiresecondbraindir-helpers-to-
// config-js-with-tests: the task's rawText explicitly says "In src/config.test.js ...
// add tests", but the plan model still wrote a criterion asserting the diff touches only
// src/config.js -- burning 6 draft attempts across 3 needs-clarification-triage retries
// before a human caught the contradiction, because every fresh plan re-derived the same
// self-defeating criterion. A criterion cannot legitimately restrict the diff to fewer
// files than the task's OWN prose already commits it to touching -- so when the task
// names >= 2 distinct edit-target files, any criterion that reads as a single-file-only
// scope restriction is dropped before implement/review ever see it, rather than letting
// the contradiction get rediscovered the expensive way on every retry.
const SINGLE_FILE_SCOPE_RE = /\bonly\b[^.]*\b(?:file|modif|touch|chang)|\bno other (?:files?|paths?|lines?)\b|\bexclusively\b[^.]*\b(?:file|modif|touch|chang)|\bmust not (?:be modified|appear|change)\b|\b(?:does not|doesn't|should not|shouldn't|never)\s+appear\b/i;

function dropSingleFileScopeContradictions(task, criteria) {
  const rawText = (task && task.promptContext && task.promptContext.rawText) || (task && task.title) || '';
  const files = declaredEditFiles(rawText);
  if (files.length < 2) return criteria; // no multi-file scope to contradict
  return criteria.filter((c) => !SINGLE_FILE_SCOPE_RE.test(c));
}

// rewritePythonTestCriteria -- the plan model writes `python -m pytest <file>` by habit, but most repos here have no pytest (frameworkAvailability's
// rule: declared or used). Such a criterion can never be met, so a backticked pytest command on a single .py file is rewritten to the same file under
// unittest, run with the repo's .venv python when it has one, else python3. A plain `python(3) -m unittest` becomes `.venv/bin/python -m unittest` when
// the repo has a .venv. Only text inside backticks is touched. Any doubt (no/unreadable repo root, flags, selectors, read failure) keeps the criterion.
const PYTEST_CMD_RE = /^(?:python3?\s+-m\s+pytest|pytest)\s+([^\s:=-][^\s:=]*\.py)$/;
const UNITTEST_CMD_RE = /^python3?\s+-m\s+unittest(\s.*)?$/;

function rewritePythonTestCriteria(criteria, repoRoot) {
  const list = Array.isArray(criteria) ? criteria : [];
  try {
    if (!repoRoot || typeof repoRoot !== 'string' || !fs.statSync(repoRoot).isDirectory()) return list;
    const hasVenv = fs.existsSync(path.join(repoRoot, '.venv', 'bin', 'python'));
    const interp = hasVenv ? '.venv/bin/python' : 'python3';
    return list.map((c) => {
      try {
        return String(c).replace(/`([^`]+)`/g, (whole, cmd) => {
          const t = cmd.trim();
          const pm = PYTEST_CMD_RE.exec(t);
          if (pm) {
            const a = frameworkAvailability(repoRoot, pm[1], 'pytest');
            return a && a.ok === false ? `\`${interp} -m unittest ${pm[1]}\`` : whole;
          }
          const um = UNITTEST_CMD_RE.exec(t);
          if (um && hasVenv) return `\`.venv/bin/python -m unittest${um[1] || ''}\``;
          return whole;
        });
      } catch { return c; }
    });
  } catch { return list; }
}

// Plan-criteria scope drops (task text ruling out files). Only plan-derived criteria pass through here.
// Rule 1: the task says "Change nothing else" or "no new file" and names a closed file list.
// Rule 2: the task gives `git show <ref> | git apply`; a criterion's file must be in that ref's diff.
const CHANGE_NOTHING_ELSE_RE = /\bchange nothing else\b|\bno new files?\b/i;
const GIT_SHOW_APPLY_RE = /git show\s+([^\s|`]+)\s*\|\s*git apply/;
const TEST_CMD_RE = /`((?:node --test|npm test|python3? -m unittest|pytest)[^`\n]*)`/;

function taskRawText(task) {
  return String((task && task.promptContext && task.promptContext.rawText) || (task && task.title) || '');
}

function namedFiles(text) {
  return [...String(text).matchAll(FILE_TOKEN_RE)].map((m) => m[0].replace(/^\.\//, ''));
}

function fileAllowed(name, allowed) {
  return allowed.some((f) => f === name || f.endsWith('/' + name));
}

function defaultRefFiles(repoRoot) {
  const execOpts = { encoding: 'utf8', timeout: INVENTED_LOOKUP_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] };
  return (ref) => execFileSync('git', ['-C', repoRoot, 'diff-tree', '--no-commit-id', '--name-only', '-r', '--root', ref], execOpts)
    .split('\n').map((s) => s.trim()).filter(Boolean);
}

function taskTestCommand(task) {
  const m = TEST_CMD_RE.exec(taskRawText(task));
  return m ? m[1].trim() : null;
}

// Returns { criteria, dropped: [{ criterion, rule }], skipped? }. A criterion naming a file that a rule rules out is dropped and recorded.
function dropPlanScopeContradictions(task, criteria, opts) {
  const list = Array.isArray(criteria) ? criteria : [];
  const rawText = taskRawText(task);
  const rules = [];
  let skipped;
  if (CHANGE_NOTHING_ELSE_RE.test(rawText)) {
    const closed = declaredEditFiles(rawText);
    if (closed.length) rules.push({ name: 'closed file list (task text)', allowed: closed });
  }
  const m = GIT_SHOW_APPLY_RE.exec(rawText);
  if (m && !m[1].startsWith('-')) {
    const lookup = opts && typeof opts.refFiles === 'function' ? opts.refFiles : (opts && opts.repoRoot ? defaultRefFiles(opts.repoRoot) : null);
    if (lookup) {
      try {
        const diffFiles = lookup(m[1]);
        // A file named in the task text itself is allowed even when absent from the ref diff:
        // the user's own instruction is the source of truth for what the change should touch.
        // (2026-12-26, task 1798244486930: a plan line running a test file mentioned only in
        // the task text was being dropped by Rule 2 because the file was not in the ref's diff.)
        const taskFiles = declaredEditFiles(rawText);
        rules.push({ name: 'diff of ' + m[1], allowed: [...new Set([...diffFiles, ...taskFiles])] });
      } catch (e) { skipped = 'ref diff lookup failed: ' + String((e && e.message) || e); }
    } else {
      skipped = 'no repo root to read the ref diff from';
    }
  }
  if (!rules.length) return { criteria: list, dropped: [], skipped };
  const kept = [];
  const dropped = [];
  for (const c of list) {
    const files = namedFiles(c);
    const rule = rules.find((r) => files.some((f) => !fileAllowed(f, r.allowed)));
    if (rule) dropped.push({ criterion: c, rule: rule.name }); else kept.push(c);
  }
  return { criteria: kept, dropped, skipped };
}

// Whole-suite filter for the criteria path: a whole-suite criterion is swapped for the covering-tests criterion unless the task's own text asks for the whole suite.
// promptContext: the task's promptContext object. Returns { criteria, replaced } (replaced lists { old, new } for each swap).
function applyWholeSuiteFilter(criteria, promptContext) {
  const asksWholeSuite = taskAsksWholeSuite({ promptContext: promptContext || {} });
  return replaceWholeSuiteCriteria(criteria, asksWholeSuite);
}

// task -> { criteria: string[], source: 'promptContext' | 'exact-patch' | 'plan-derived' | null, invented?: string[], inventedSkipped?: string }.
// opts.repoRoot (optional) enables the Python test-command rewrite and the invented-identifier
// check (read-only git); opts.isInRepo (optional) replaces that git lookup. invented lists the
// original text of each plan criterion that was tagged. The older filters (fix) run on the
// original text, before the tag: a name moved into the tag must not make them drop a criterion.
function resolveAcceptanceCriteria(task, opts = {}) {
  const r = resolveAcceptanceCriteriaCore(task, opts);
  const planText = String((task && (task.planResponse || task.lastGoodPlan)) || '');
  return { ...r, afterMergeChecks: parseAfterMergeChecks(planText) };
}

function resolveAcceptanceCriteriaCore(task, opts = {}) {
  const repoRoot = opts && opts.repoRoot;
  let replaced = [];
  const fix = (criteria) => {
    const { criteria: filtered, replaced: r } = applyWholeSuiteFilter(dropGitWriteCriteria(dropSingleFileScopeContradictions(task, criteria)), (task && task.promptContext) || {});
    replaced = r;
    return rewritePythonTestCriteria(filtered, repoRoot);
  };
  const pc = (task && task.promptContext) || {};
  if (pc.acceptanceCriteria != null) {
    const criteria = normalizeList(pc.acceptanceCriteria);
    if (criteria.length) {
      const out = { criteria: fix(criteria), source: 'promptContext' };
      if (replaced.length) out.replaced = replaced;
      return out;
    }
  }
  const patch = exactPatchOf(task, repoRoot);
  if (patch) return { criteria: fix(exactPatchCriteria(patch)), source: 'exact-patch' };
  const planText = String((task && (task.planResponse || task.lastGoodPlan)) || '');
  const fromPlan = parseCriteriaBullets(planText).map(stripInventedTags).filter(Boolean);
  if (!fromPlan.length) return { criteria: [], source: null };
  // opts.filterPlanCriteria (the draft step's sandbox filter) reads the criterion as the plan wrote it, before a tag changes the text.
  const fixed = fix(fromPlan);
  const scoped = dropPlanScopeContradictions(task, fixed, opts);
  const scopeExtra = {};
  if (scoped.dropped.length) scopeExtra.scopeDropped = scoped.dropped;
  if (scoped.skipped) scopeExtra.scopeSkipped = scoped.skipped;
  if (scoped.dropped.length && !scoped.criteria.length) {
    const cmd = taskTestCommand(task);
    if (!cmd) return { criteria: [], source: null, ...scopeExtra };
    return { criteria: ['`' + cmd + '` passes'], source: 'plan-derived', ...scopeExtra };
  }
  const criteria = opts && opts.filterPlanCriteria ? opts.filterPlanCriteria(scoped.criteria) : scoped.criteria;
  const planOther = planTextOutsideCriteria(planText);
  // A plan without steps (the named-change plan skip writes its CRITERIA block alone, with the
  // principles) has nothing to check a name against: a name an earlier plan introduced would look invented.
  if (!hasPlanSteps(planOther)) {
    const out = { criteria, source: 'plan-derived', ...scopeExtra };
    if (replaced.length) out.replaced = replaced;
    return out;
  }
  const requestText = [(task && task.title) || '', pc.rawText || '', planOther].map(String).join('\n');
  const guard = tagInventedIdentifiers(criteria, { requestText, isInRepo: opts && opts.isInRepo, repoRoot });
  const out = { criteria: guard.criteria, source: 'plan-derived', ...scopeExtra };
  if (guard.invented.length) out.invented = guard.invented;
  if (guard.skipped) out.inventedSkipped = guard.skipped;
  if (replaced.length) out.replaced = replaced;
  return out;
}

// Parse tier 3's "Acceptance:" block out of its final summary.
//   Acceptance:
//   1. <criterion> -- <check you ran> -- <PASS/FAIL + output>
// -> [{ criterion, check, result, pass }]
// A "0 fail"/"# fail 0"-shaped substring reports ZERO failures -- i.e. not a failure at
// all -- but the plain \bFAIL\b search below has no way to tell that from a real failure
// count. Masked out of a COPY of the result before the FAIL check runs, so a genuine
// non-zero count ("2 fail", "# fail 3") or a bare "FAIL" with no count is untouched and
// still correctly registers. Two directions, both seen in real production data: prose
// phrasing puts the count first ("0 fail", "no failures", "zero fail" -- the originally
// reported incident); Node's own test-runner TAP summary line puts it after ("# fail 0",
// the dominant real shape, confirmed via a live queue/done/ record that was already
// mis-marked pass:false despite reporting 0 failures).
const ZERO_FAIL_RE = /\b(?:(?:0|no|zero)\s+fail\w*|fail\w*\s*[:=]?\s*0\b)/gi;

function parseAcceptanceBlock(summary) {
  const text = String(summary || '');
  const m = text.match(/^\s*Acceptance:\s*$/im);
  if (!m) return [];
  const rest = text.slice(m.index + m[0].length).split('\n');
  const out = [];
  for (const line of rest) {
    if (!line.trim()) { if (out.length) break; else continue; }
    const b = line.match(/^\s*(?:[-*]|\d+[.)])\s+(.+)$/);
    if (!b) { if (out.length) break; else continue; }
    const segs = b[1].split(/\s+--\s+/);
    if (segs.length < 2) { out.push({ criterion: b[1].trim(), check: '', result: '', pass: false }); continue; }
    const criterion = segs[0].trim();
    const check = (segs[1] || '').trim();
    const result = segs.slice(2).join(' -- ').trim() || (segs[1] || '').trim();
    const resultForFailCheck = result.replace(ZERO_FAIL_RE, '');
    const pass = /\bPASS(?:ED|ES)?\b/i.test(result) && !/\bFAIL(?:ED|S)?\b/i.test(resultForFailCheck);
    out.push({ criterion, check, result, pass });
  }
  return out;
}

// detectContradictoryLiteralAcceptance (2026-09-15, filed as brain-dump bd-1789433484492,
// "pipeline hardening 5/5") -- a task's own rawText can be unsatisfiable BY CONSTRUCTION:
// it mandates inserting an exact multi-line literal block of quoted text AND separately
// demands that some exact phrase appear as a single contiguous string (a grep/"Verify the
// string X appears" check), but that phrase's own characters straddle a line boundary
// inside the mandated literal as specified -- no implementation can satisfy both at once.
// Root-caused live: system-report.js's LESSONS-LEARNED comment task specified the six-line
// comment text as a sequence of separately-quoted lines wrapping "...Do NOT create a" /
// "parallel store..." across two of them, while also requiring
// `grep -c 'Do NOT create a parallel store'` to return >= 1 -- burned 3 real automated
// attempts before a human caught it. This runs BEFORE any draft attempt (mirrors
// detectExternalDependency's own "bail before spending a single turn" contract in
// local-agentic-write-draft.js) rather than letting the pipeline discover the
// contradiction the expensive way.
//
// Heuristic, not a general contradiction solver: only catches this one recurring shape
// (a cluster of >= 3 consecutive single-quoted literal segments, read as the lines of a
// file to write verbatim, plus a "verify/grep ... 'PHRASE'" clause elsewhere in the same
// text) -- deliberately narrow so it can never false-positive on a task that merely
// mentions a quoted string once or twice.
const LITERAL_LINE_CLUSTER_MIN = 3;
const REQUIRED_PHRASE_RE = /(?:verify|grep(?:\s+-\w+)*)\b[^.]*?['"]([^'"]{8,})['"]/i;

function detectContradictoryLiteralAcceptance(task) {
  const rawText = String((task && task.promptContext && task.promptContext.rawText) || '');
  if (!rawText) return null;

  // A run of >= LITERAL_LINE_CLUSTER_MIN single-quoted segments, each separated by only
  // whitespace/nothing (the "'line one' 'line two' 'line three' ..." shape a mandated
  // multi-line literal block gets flattened into as prose) -- collected as the ordered
  // lines of the literal text the task wants written verbatim.
  const clusterRe = /(?:'[^']*'\s*){3,}/;
  const clusterMatch = rawText.match(clusterRe);
  if (!clusterMatch) return null;
  const lines = [...clusterMatch[0].matchAll(/'([^']*)'/g)].map((m) => m[1]);
  if (lines.length < LITERAL_LINE_CLUSTER_MIN) return null;

  const requiredMatch = rawText.match(REQUIRED_PHRASE_RE);
  if (!requiredMatch) return null;
  const requiredPhrase = requiredMatch[1];

  // The phrase the task actually wants written literally, one line per array entry.
  const asWritten = lines.join('\n');
  if (asWritten.includes(requiredPhrase)) return null; // already satisfiable, nothing wrong

  // Collapsing line breaks to spaces -- stripping each line's own leading comment
  // marker/indentation first (// , #, *, etc.), since those decorate each WRITTEN line
  // individually and are never part of the prose content a human pictures reading
  // continuously -- is what the task AUTHOR was almost certainly picturing when they
  // wrote the requirement. If the phrase appears there but not in the real, as-written
  // (newline-preserving, marker-preserving) text, that's the exact contradiction: the
  // literal instructions wrap the required phrase across a line boundary a plain-text
  // grep can never cross.
  // \s+ collapsed to a single space throughout -- both the per-line indentation after a
  // stripped marker (e.g. the 3 spaces in '//   text') and the required phrase itself are
  // normalized the same way, so neither side's incidental whitespace produces a false
  // negative.
  const norm = (s) => s.replace(/\s+/g, ' ').trim();
  const collapsed = norm(lines.map((l) => l.replace(/^\s*(?:\/\/|#|\*|--)\s*/, '')).join(' '));
  if (!collapsed.includes(norm(requiredPhrase))) return null; // not this specific shape -- some other mismatch, not ours to diagnose

  return {
    contradictory: true,
    requiredPhrase,
    lines,
    reason: `The task's own literal text (read line-by-line, as it would actually be written) never contains "${requiredPhrase}" as one contiguous string -- it is split across a line boundary in the mandated text. No implementation can satisfy both "write these exact lines" and "grep for this exact unwrapped phrase" at once.`,
  };
}

module.exports = { tagInventedIdentifiers, resolveAcceptanceCriteria, parseAfterMergeChecks, parseAcceptanceBlock, parseCriteriaBlock, normalizeList, MAX_CRITERIA, detectContradictoryLiteralAcceptance, declaredEditFiles, dropSingleFileScopeContradictions, rewritePythonTestCriteria, ZERO_FAIL_RE, applyWholeSuiteFilter };
