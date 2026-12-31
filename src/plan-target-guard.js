'use strict';

// Hard PRE-implementation guard (2026-09-17, needs-clarification bd-1788967312693,
// "pre-implementation timing ambiguity" -- user-selected resolution: run before
// runImplementPass, using the plan's own declared targets).
//
// draft-file-guard.js's missingFileCheck already blocks a fabricated file citation --
// but only AFTER runImplementPass runs, scoped to candidateFulfillment sources whose
// implement response is a structured Group-B diff. That guard saves the critique/
// revision turn, but still spends the full implement pass on a plan that names a file
// that was never real to begin with.
//
// adhoc's plan pass already declares its own edit targets in plain prose
// (adhoc-diff-sanity.js's extractDeclaredTargets -- the same primitive reject-retry-
// check.js's forbidden-path-false-positive rescue already trusts). Checking those
// BEFORE the implement pass is called catches the identical fabrication one stage
// earlier, saving the implement turn too, not just critique.
//
// Scoped to adhoc only, mirroring missingFileCheck's own scoping reasoning: a
// generator-stage source's plan legitimately proposes a not-yet-real target
// (deep_dive/arch_discovery/product_spec_outline) or an external repo's own path, so
// checking declared targets against THIS repoRoot would false-positive there. adhoc
// tasks always target THIS repo's own files.
//
// Pure wrapper -- no draft-pipeline imports -- unit-testable in isolation, same shape
// as draft-file-guard.js.

const { extractDeclaredTargets } = require('./adhoc-diff-sanity.js');
const { checkFilePaths } = require('./fact-checker.js');
const fs = require('fs');
const path = require('path');

// Plain-prose create-mode signal: extractDeclaredTargets has no structured mode:"create"
// marker to read (unlike a Group-B JSON diff), so a declared target that doesn't exist
// yet is only exempt when a creation verb appears in the ~80 chars immediately before
// its mention in the plan text -- narrow/local on purpose, same reasoning as candidate-
// path-grounding.js's own CREATE_MODE_VERBS: a creation verb elsewhere in an unrelated
// sentence must not blanket-exempt every declared target in the plan.
const CREATE_FILE_VERBS_RE = /\b(?:create|creates|creating|add(?:s|ing)?\s+a\s+new\s+file|new\s+file\s+(?:at|named)?)\b[^\n]{0,80}$/i;
// 2026-10-15: design-doc tasks say "write ONE file, Docs/x.md" / "write the single file", not "create", and were blocked as missing-file targets (tuning-loops
// design and rotation-findings tasks). The phrase must contain the word "file" between the verb and the path: a bare "write to src/x.js" or "write src/x.js back" stays
// an ordinary edit, not a create signal.
// The phrase must sit directly against the path (only punctuation/quotes between): "write ONE file, Docs/x.md" yes; "write the file list ... then edit src/x.js" no.
const WRITE_FILE_PHRASE_RE = /\bwrite\s+(?:(?:the|a|an|one|single|new)\s+)+file[\s,:;(`'"*_-]*$/i;
// 2026-11-01 (questforge hub HUB0029-08, docs piece, blocked 'plan cites missing-file target(s): Docs/SERVICE.md' with a thin plan): the task title mentioned the
// path first, inside parentheses ("... the service (Docs/SERVICE.md) and the backlog line"), and the broad create-verb window below only looks at the FIRST mention of
// a path in the task text, so the later, explicit "WHAT: create Docs/SERVICE.md, edit Docs/BACKLOG.md ..." was never examined. Like WRITE_FILE_PHRASE_RE this
// phrase is strict enough to check at EVERY mention: the create verb must sit DIRECTLY against the path (only articles, "file" and punctuation or quotes between),
// so "Create a summary of the problem, then edit src/x.js" and "create X, edit Y" (Y) stay ordinary edit targets.
// 2026-11-02 (HUB0259-01, "Add src/tool-loop-guard.test.js with tests" parked as a missing-file target): "add" directly against a path is a create signal in the same strict form;
// it only matters for a path that does not exist, so "Add a summary of the problem, then edit src/x.js" still leaves src/x.js an ordinary target.
const DIRECT_CREATE_RE = /\b(?:create|creates|creating|add|adds|adding)\s+(?:(?:the|a|an|one|single|new)\s+)*(?:file\s+)?[\s`'"*_(]*$/i;
const ONCE_IT_EXISTS_AFTER_RE = /^[\s`'"*_)(,.;:-]{0,6}once[\s*_]+it[\s*_]+(?:exists|is[\s*_]+(?:created|written))\b/i;
// 2026-12-30 (Cletus handler FF-29, blocked on every try): a task whose Files line says "src/x.js (new)" has said that the file is created. Only the mark directly behind
// the path in the TASK text counts; the same mark in a plan does not, so a plan cannot excuse a path it made up.
const NEW_MARK_AFTER_RE = /^[`'"*_]*\s*\(new(?:\s+file)?\)/i;
// 2026-11-18 (this task: plan cites main.ts/main.tsx and instances/code-bad-sha.json as missing, both clearly create intents): broader create-signal patterns that
// catch "make X", "generate X", "produce X", "output X", "introduce X", "build X" phrasings the tighter regexes above miss. Checked at every mention, same strict form as
// DIRECT_CREATE_RE: the verb must sit DIRECTLY against the path (only articles, "file" and punctuation or quotes between), so "Make a summary, then edit src/x.js" still
// leaves src/x.js an ordinary target.
const BROAD_CREATE_DIRECT_RE = /\b(?:make|makes|making|generate|generates|generating|produce|produces|producing|output|outputs|outputting|introduce|introduces|introducing|build|builds|building)\s+(?:(?:the|a|an|one|single|new)\s+)*(?:file\s+)?[\s`'\"*_)(]*$/i;
// 2026-11-18: "the new file <path>" / "a new <path>" / "this new <path>" -- noun-phrase framing where the path IS the thing being introduced.
const NEW_FILE_NOUN_PHRASE_RE = /\b(?:the|a|an|this|that|our|my|its)\s+new\s+file[\s,:;(`'\"*_-]*$/i;
const isCreateVerbBefore = (before) => CREATE_FILE_VERBS_RE.test(before) || WRITE_FILE_PHRASE_RE.test(before) || BROAD_CREATE_DIRECT_RE.test(before) || NEW_FILE_NOUN_PHRASE_RE.test(before);

// Explicit create marking: a plan can say "create <path>" or "mark <path> as create" to
// declare that a non-existent target is intended to be created, not edited. This is the
// structured form of the same signal that isCreateVerbBefore / isExistenceAck provide as
// heuristics: the author is telling the guard directly. Recognized at every mention so a
// plan like "create src/a.js, create src/b.js" exempts both, and a plan like "mark
// src/x.md as create" exempts just x.md. The path is extracted by stripping surrounding
// punctuation/backticks/quotes and normalizing whitespace -- same shape as extractDeclaredTargets'
// path extraction, not a new convention.
//
// 2026-12-09 (this task: prior-art-writer.js blocked as missing-file despite plan saying
// "create prior-art-writer.js"): the guard must consult this set before the existence
// check so a legitimately new file is not rejected as a missing-file error.
const EXPLICIT_CREATE_RE = /\b(?:create|mark)\s+[`'"\*_-]*([a-zA-Z0-9_./][a-zA-Z0-9_./\-]*)[`'"\*_-]*\s*(?:as\s+create)?/gi;
const EXPLICIT_CREATE_AS_CREATE_RE = /\bmark\s+[`'"\*_-]*([a-zA-Z0-9_./][a-zA-Z0-9_./\-]*)[`'"\*_-]*\s+as\s+create/i;

function extractExplicitCreates(planText) {
  const creates = new Set();
  if (!planText) return creates;
  // First pass: "mark <path> as create" -- full phrase match
  let m;
  const asCreateRe = new RegExp(EXPLICIT_CREATE_AS_CREATE_RE.source, 'gi');
  while ((m = asCreateRe.exec(planText)) !== null) {
    creates.add(m[1]);
  }
  // Second pass: "create <path>" -- broader, catches "create src/x.js", "create `src/x.js`",
  // "create src/x.js as create" (idempotent with the first pass). We exclude matches that
  // already landed via the "mark ... as create" pass to avoid double-counting, but since
  // this is a Set that is harmless either way.
  const createRe = new RegExp(EXPLICIT_CREATE_RE.source, 'gi');
  while ((m = createRe.exec(planText)) !== null) {
    // Skip if this match is part of a "mark X as create" phrase (the "mark" word precedes)
    const before = planText.slice(Math.max(0, m.index - 10), m.index);
    if (/\bmark\b/.test(before)) continue;
    creates.add(m[1]);
  }
  return creates;
}

// every occurrence of needle in text, as start indexes (the guard used to look at the first only: 2026-10-15, a plan that quoted the task's "write ONE file" first and said
// "one file to create" later was blocked because only the first mention was examined)
function mentionIndexes(text, needle) {
  const out = [];
  if (!needle) return out;
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + needle.length)) out.push(i);
  return out;
}

// Existence-acknowledgment signal (2026-09-18, pipeline hardening -- confirmed live: a
// task literally titled "Create src/review-parity.test.js" burned 16 real drafting
// attempts because its own plan said, verbatim, "`src/review-parity.test.js` does
// **not** exist yet (confirmed by the orientation report)" -- a model that has just
// verified a target doesn't exist and says so has, in effect, declared it a create
// target, even without using one of CREATE_FILE_VERBS_RE's specific verbs anywhere
// nearby. Unlike the creation-verb check above, this phrasing lands AFTER the path
// mention far more often than before it ("`X` does not exist yet, so this plan will
// create it"), so both directions are checked, not just backward.
// `[\s*_]+` (not plain `\s+`) between words: a model routinely bolds "not" for emphasis
// ("does **not** exist yet") -- confirmed live, this is the EXACT real phrasing that
// caused the incident above, and a literal whitespace-only gap would miss it.
// 2026-11-18: the "does not exist" form now requires "yet" ("does not exist yet" or "does not yet exist"). A bare "does not exist on the main branch" or "does not exist in this checkout" describes a file that exists on another branch or checkout, so it is not a create signal.
// 2026-10-08: also "is absent" / "not present" / "not found" / "no such file" (HUB0011-02: the plan said `<path>` "is absent" for a task titled "Create <file>" and was blocked).
const EXISTENCE_ACK_RE = /\b(?:does|do)[\s*_]+not[\s*_]+(?:yet[\s*_]+exist|exist[\s*_]+yet)\b|\bdoesn'?t[\s*_]+(?:yet[\s*_]+)?exist\b|\bnot[\s*_]+yet[\s*_]+(?:present|created)\b|\b(?:is|are|was)[\s*_]+(?:currently[\s*_]+)?absent\b|\b(?:is|are)[\s*_]+not[\s*_]+(?:present|found)\b|\bno[\s*_]+such[\s*_]+file\b|\bonce[\s*_]+it[\s*_]+(?:exists|is[\s*_]+(?:created|written))\b/i;

// taskText (optional, 2026-10-08): the TASK's own title + body. A task that itself says "Create <file>" has declared the file a create target no matter how the
// plan words it; the plan-only signals above missed that when the plan named the file by its full path and called it "absent".
function isDeclaredCreateTarget(planText, targetPath, taskText = '') {
  const text = String(planText || '');
  for (const idx of mentionIndexes(text, targetPath)) {
    const before = text.slice(Math.max(0, idx - 80), idx);
    if (isCreateVerbBefore(before)) return true;
    const after = text.slice(idx + targetPath.length, idx + targetPath.length + 80);
    if (EXISTENCE_ACK_RE.test(before) || EXISTENCE_ACK_RE.test(after)) return true;
  }
  // Task text: the broad create-verb window still looks at the FIRST mention only (an unrelated "Create a summary ..., then edit src/x.js" later in the body must not
  // exempt a fabricated path -- the existing "create verb about a different file" test); the strict write-file phrase is checked at every mention.
  const task = String(taskText || '');
  const tIdxs = mentionIndexes(task, targetPath);
  const win = (i) => task.slice(Math.max(0, i - 80), i);
  // 2026-11-02 (HUB0273-01: "... and src/chat-tool-gate.test.js once it exists"): the task text itself says the file is not there yet. Strict like the write-file phrase: the
  // words must follow the path directly (a few characters of punctuation at most), so an unrelated "once it exists" elsewhere exempts nothing.
  const afterWin = (i) => task.slice(i + targetPath.length, i + targetPath.length + 24);
  // 2026-11-09 (pf-lessons hub pieces): a task titled "Create unit c1-u07 01-read.md on what a deal is" with `Files: content/chapter-1/c1-u07/01-read.md`
  // was blocked because the plan text had no create verb near the path and the task text only listed the path in a "Files:" line. If the task text has a
  // "Files:" line that EXACTLY lists the target path AND the task title (first line) contains a create-intent verb near its start, treat the path as a create
  // target. The guard only reaches this branch for missing files, so no new exemption is added for existing files.
  if (hasFilesLineListing(task, targetPath) && hasCreateVerbInTitle(task)) return true;
  return tIdxs.length > 0 && (CREATE_FILE_VERBS_RE.test(win(tIdxs[0])) || tIdxs.some((i) => WRITE_FILE_PHRASE_RE.test(win(i)) || DIRECT_CREATE_RE.test(win(i)) || ONCE_IT_EXISTS_AFTER_RE.test(afterWin(i)) || NEW_MARK_AFTER_RE.test(afterWin(i))));
}

// 2026-11-09 (pf-lessons hub pieces): does the task text have a "Files:" line that
// EXACTLY lists the target path as one of its comma-separated entries?
function hasFilesLineListing(taskText, targetPath) {
  const lines = String(taskText || '').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('Files:')) continue;
    const entries = trimmed.slice('Files:'.length).split(',');
    for (const entry of entries) {
      if (entry.trim() === targetPath) return true;
    }
  }
  return false;
}

// 2026-11-09 (pf-lessons hub pieces): does the first line (title) of the task text
// contain a create-intent verb near its start?
function hasCreateVerbInTitle(taskText) {
  const lines = String(taskText || '').split('\n');
  const title = (lines[0] || '').trim();
  if (!title) return false;
  // Check the first 100 chars of the title for a create-intent verb
  const titlePrefix = title.slice(0, 100);
  return /\b(?:create|add|write|draft|new)\b/i.test(titlePrefix);
}

// (task, planText, repoRoot, extraRoots, existsAtRef) -> { blocked, reason?, missing? }
// existsAtRef (optional, injected so this stays a pure wrapper): (claimedPath) => boolean, "does it exist on the branch this task really builds
// on". A STACKED task's files live on its shared branch tip, which the working tree at repoRoot does not show, so a target only that branch has
// is real, not fabricated. It can only RESCUE a path the working-tree check called missing; a throw or a false leaves the verdict unchanged.

// 2026-11-08: explicit type field support. Plans can now declare targets as `{type: 'create', path: '...'}` or `{type: 'modify', path: '...'}`.
// Create targets skip the existence check; modify targets must exist. This is cleaner than the heuristic isDeclaredCreateTarget for plans that
// explicitly state their intent. The regex captures both JSON-like and prose forms: {type: 'create', path: 'x'}, {type: "modify", path: "y"}, etc.
const EXPLICIT_TYPE_RE = /\{[^}]*type\s*:\s*['"]?(create|modify)['"]?[^}]*path\s*:\s*['"]?([^'"}\s]+)['"]?[^}]*\}/gi;

function extractExplicitTypes(planText) {
  const types = new Map();
  if (!planText) return types;
  let m;
  while ((m = EXPLICIT_TYPE_RE.exec(planText)) !== null) {
    const type = m[1].toLowerCase();
    const path = m[2];
    types.set(path, type);
  }
  return types;
}

// Local wrapper over the existing create-intent check (the shared contract's name for it).
const isCreateIntent = (planText, targetPath, taskText) => isDeclaredCreateTarget(planText, targetPath, taskText);

// A target that is a URL route of a server, not a file in the repo: it starts with '/' and either has a single segment (/failures.json,
// /health) or follows an HTTP method or the word route/endpoint/URL in the text ('GET /api/task/<id>/archive'). Repo-relative paths never start
// with '/', and an absolute path to a repo file (/media/...) has several folders and no such word before it, so it is still checked.
const HTTP_ROUTE_BEFORE_RE = /(?:\b(?:GET|POST|PUT|PATCH|DELETE|HEAD)|\broute|\bendpoint|\bURL)[\s`'"*_(]*$/i;
function isUrlRoute(target, text) {
  const t = String(target || '');
  if (!t.startsWith('/')) return false;
  if (!t.slice(1).includes('/')) return true;
  let i = text.indexOf(t);
  while (i !== -1) {
    if (HTTP_ROUTE_BEFORE_RE.test(text.slice(Math.max(0, i - 20), i))) return true;
    i = text.indexOf(t, i + 1);
  }
  return false;
}

// 2026-12-10 (HUB1194): a read-only data file written by another item is not a repo target the plan is fabricating -- it is a side-input the plan must not edit.
// Exempt when the plan itself uses a read verb near the target (read, reads, parse, parses, load, loads, opens), OR when the task text marks the path as
// CONTRACT data / written by another item AND the target path contains a <...> placeholder, AND no plan mention of the target carries an edit or create verb.
// Uses the same ~80-char mention window as isDeclaredCreateTarget for consistency.
const READ_VERBS_RE = /\b(?:read|reads|parse|parses|load|loads|opens)\b/i;
const EDIT_CREATE_VERBS_RE = /\b(?:edit|creates|create|write|writes|update|updates|modify|modifies|add|adds|delete|deletes|remove|removes|replace|replaces)\b/i;
const PLACEHOLDER_RE = /<[^>]+>/;
const CONTRACT_OR_OTHER_ITEM_RE = /\b(?:CONTRACT|another item)\b/i;
function isReadOnlyDataPath(target, planText, taskText = '') {
  const t = String(target || '');
  const plan = String(planText || '');
  const task = String(taskText || '');
  if (!t) return false;
  // Must have a placeholder to qualify under the CONTRACT/other-item branch, but not strictly required for the read-verb branch.
  for (const idx of mentionIndexes(plan, t)) {
    const before = plan.slice(Math.max(0, idx - 80), idx);
    const after = plan.slice(idx + t.length, idx + t.length + 80);
    const window = before + ' ' + after;
    if (EDIT_CREATE_VERBS_RE.test(window)) return false;
  }
  let hasReadVerb = false;
  for (const idx of mentionIndexes(plan, t)) {
    const before = plan.slice(Math.max(0, idx - 80), idx);
    const after = plan.slice(idx + t.length, idx + t.length + 80);
    if (READ_VERBS_RE.test(before) || READ_VERBS_RE.test(after)) { hasReadVerb = true; break; }
  }
  if (hasReadVerb) return true;
  const taskHasMarker = CONTRACT_OR_OTHER_ITEM_RE.test(task);
  if (taskHasMarker && PLACEHOLDER_RE.test(t)) return true;
  return false;
}

// 2026-12-04: a runtime file (the overseer's ~/.local/state/... output, $HOME, /tmp, /home, the model cache) is not a repo file, so a target that is one is not checked.
// A target written with a runtime prefix outside repoRoot is runtime. Otherwise the target is runtime only when every mention of it in the text sits inside a
// runtime path token (e.g. '~/.local/state/agent-manager/dispatch-queue.json' makes 'dispatch-queue.json' runtime), and no mention sits inside a repo-style path (src/x.json).
const RUNTIME_PATH_PREFIX_RE = /^(?:~\/|\$HOME\/|\/home\/|\/tmp\/|\/media\/model-cache\/)/;
const PATH_TOKEN_BOUNDARY_RE = /[\s`'"()<>\[\],;]/;
function pathTokenAt(text, i) {
  let s = i;
  while (s > 0 && !PATH_TOKEN_BOUNDARY_RE.test(text[s - 1])) s -= 1;
  let e = i;
  while (e < text.length && !PATH_TOKEN_BOUNDARY_RE.test(text[e])) e += 1;
  return text.slice(s, e);
}
// 2026-12-05: a non-runtime token counts as a repo hit only when its first path segment exists under repoRoot (src/x.js with a real src/ folder).
// A token whose first segment is not in the repo ('.local/state/...' under a temp HOME) counts as neither. With no repoRoot, keep the old behaviour.
function firstSegmentInRepo(token, repoRoot) {
  const root = String(repoRoot || '').replace(/\/$/, '');
  if (!root) return true;
  const first = String(token).replace(/^\/+/, '').split('/')[0];
  if (!first) return true;
  return fs.existsSync(path.join(repoRoot, first));
}
function isRuntimePath(target, text, repoRoot = '') {
  const t = String(target || '');
  if (!t) return false;
  if (RUNTIME_PATH_PREFIX_RE.test(t)) {
    const root = String(repoRoot || '').replace(/\/$/, '');
    return !(root && t.startsWith(root + '/'));
  }
  const txt = String(text || '');
  let runtimeHits = 0;
  let repoHits = 0;
  for (const i of mentionIndexes(txt, t)) {
    const token = pathTokenAt(txt, i);
    if (RUNTIME_PATH_PREFIX_RE.test(token)) runtimeHits += 1;
    else if (token.includes('/') && firstSegmentInRepo(token, repoRoot)) repoHits += 1;
  }
  return runtimeHits > 0 && repoHits === 0;
}

// A short name the plan path stage (local-draft.js runPlanPathStage) already resolved to one tracked file: that answer stands here too. The newest entry
// for the name counts; anything but a correction to a file that exists leaves the name unresolved.
function correctedPath(task, claimedPath, repoRoot) {
  const rows = Array.isArray(task && task.planPathResolutions) ? task.planPathResolutions : [];
  const last = rows.filter((r) => r && r.path === claimedPath).pop();
  return last && last.action === 'corrected' && typeof last.to === 'string' && fs.existsSync(path.join(repoRoot, last.to)) ? last.to : null;
}

// 2026-12-30 (path-token filter, step 1 of 3): a glob or shell-pattern token (containing *, ?, [ or {) is not a file, and an extension-only fragment
// cut out of one (e.g. '.test.js' from '*.test.js') is not one either. A bare leading-dot name such as '.phantom.js' is kept only when git tracks it.
const GLOB_CHARS_RE = /[*?[{]/;
function isLeadingDotTracked(target, repoRoot) {
  const { execFileSync } = require('child_process');
  try {
    return execFileSync('git', ['-C', repoRoot, 'ls-files', '--', target], { encoding: 'utf8', timeout: 15000 }).trim().length > 0;
  } catch {
    return true; // lookup failed: keep the target, so a real dotfile is never dropped
  }
}
function dropPatternTargets(targets, text, repoRoot) {
  return targets.filter((t) => {
    if (GLOB_CHARS_RE.test(t)) return false;
    const tokens = mentionIndexes(text, t).map((i) => pathTokenAt(text, i));
    if (tokens.length && tokens.every((tok) => GLOB_CHARS_RE.test(tok))) return false;
    if (t.startsWith('.') && !t.includes('/')) return isLeadingDotTracked(t, repoRoot);
    return true;
  });
}

function planTargetGuard(task, planText, repoRoot, extraRoots = [], existsAtRef = null) {
  let targets = [];
  try { targets = extractDeclaredTargets(task, planText); } catch { targets = []; }
  
  // 2026-11-08: also extract paths from explicit type declarations
  const explicitTypes = extractExplicitTypes(planText);
  for (const [path, type] of explicitTypes) {
    if (!targets.includes(path)) {
      targets.push(path);
    }
  }
  
  // 2026-12-04: a URL route is not a repo file (a task naming 'GET /failures.json' was blocked three times as a missing-file target).
  const routeText = `${planText || ''}\n${taskTextOf(task)}`;
  targets = targets.filter((t) => !isUrlRoute(t, routeText));
  // 2026-12-04: a runtime file named by its home path (e.g. ~/.local/state/... for the overseer output) is not a repo file.
  targets = targets.filter((t) => !isRuntimePath(t, routeText, repoRoot));
  // 2026-12-10 (HUB1194): a read-only data path written by another item is not a repo target the plan is fabricating -- it is a side-input.
  targets = targets.filter((t) => !isReadOnlyDataPath(t, planText, taskTextOf(task)));
  // 2026-12-30 (path-token filter, step 1 of 3): drop glob/shell-pattern tokens and extension-only fragments before any existence check.
  targets = dropPatternTargets(targets, routeText, repoRoot);

  if (!targets.length || !repoRoot) return { blocked: false, fromTask: [] };

  targets = [...new Set(targets.map((t) => correctedPath(task, t, repoRoot) || t))];
  const checked = checkFilePaths(targets.join(', '), repoRoot, extraRoots);
  // checkFilePaths only reports names its PATH_EXT_RE whitelist matches, so a declared target with another extension (or a dotfile such as
  // src/.no-such-rc.yml) was dropped silently and never reached targetSummary or the block/revise decision. Reconcile: every file-shaped
  // declared target it did not return gets an entry here, checked on disk directly.
  const returnedPaths = new Set(checked.map((entry) => entry.claimedPath));
  for (const t of targets) {
    if (returnedPaths.has(t) || !isFileShapedTarget(t)) continue;
    checked.push({ claimedPath: t, exists: fs.existsSync(path.join(repoRoot, t)) });
  }
  
  // 2026-11-08: categorize targets by type, using resolvedPath when available
  const createPaths = [];
  const modifyPaths = [];
  for (const entry of checked) {
    // Use resolvedPath if the file was found at a different location
    let effectivePath = entry.claimedPath;
    if (entry.resolvedPath) {
      // Strip repoRoot prefix to get relative path
      const normalizedRepoRoot = repoRoot.replace(/\\/g, '/').replace(/\/$/, '');
      const normalizedResolved = entry.resolvedPath.replace(/\\/g, '/');
      if (normalizedResolved.startsWith(normalizedRepoRoot + '/')) {
        effectivePath = normalizedResolved.slice(normalizedRepoRoot.length + 1);
      }
    }
    
    if (explicitTypes.get(entry.claimedPath) === 'create' || (entry.exists === false && isDeclaredCreateTarget(planText, entry.claimedPath, taskTextOf(task)))) {
      createPaths.push(effectivePath);
    } else {
      modifyPaths.push(effectivePath);
    }
  }
  
  // 2026-11-08: filter out create targets from missing check; they don't need to exist
  // 2026-12-09 (this task): also exempt targets the plan explicitly declared as creates
  // via "create <path>" or "mark <path> as create" syntax -- the structured form of the
  // same signal. These are parsed once and consulted for every target, so the check is O(1)
  // per target and does not repeat regex work.
  const explicitCreates = extractExplicitCreates(planText);
  const missing = checked.filter((entry) => {
    if (entry.exists !== false) return false;
    if (existsOnBranch(existsAtRef, entry.claimedPath)) return false;
    if (isNotARepoFileName(entry)) return false;
    // Explicit type 'create' exempts the target
    if (explicitTypes.get(entry.claimedPath) === 'create') return false;
    // Explicit "create / mark-as-create" syntax exempts the target
    if (explicitCreates.has(entry.claimedPath)) return false;
    // Heuristic fallback: isDeclaredCreateTarget for backward compatibility
    if (isCreateIntent(planText, entry.claimedPath, taskTextOf(task))) return false;
    return true;
  });

  if (missing.length === 0) return { blocked: false, fromTask: [], targetSummary: { create: createPaths, modify: modifyPaths } };

  // 2026-11-08: for missing files, check if they were resolved to a different location
  const resolvedMissing = missing.map((entry) => {
    if (entry.resolvedPath) {
      // Strip repoRoot prefix to get relative path
      const normalizedRepoRoot = repoRoot.replace(/\\/g, '/').replace(/\/$/, '');
      const normalizedResolved = entry.resolvedPath.replace(/\\/g, '/');
      let resolvedRelative = entry.resolvedPath;
      if (normalizedResolved.startsWith(normalizedRepoRoot + '/')) {
        resolvedRelative = normalizedResolved.slice(normalizedRepoRoot.length + 1);
      }
      return { ...entry, effectivePath: resolvedRelative, wasResolved: true };
    }
    return { ...entry, effectivePath: entry.claimedPath, wasResolved: false };
  });
  
  // If all missing files were resolved, treat as not blocked
  if (resolvedMissing.every((e) => e.wasResolved)) {
    return { blocked: false, fromTask: [], targetSummary: { create: createPaths, modify: modifyPaths } };
  }

  const paths = resolvedMissing.map((entry) => entry.effectivePath);
  // 2026-12-27: a missing path the task text names but the plan does not. When every missing path is one of these, the plan is not the source: stop at once, no revise.
  const fromTask = resolvedMissing.filter((e) => mentionIndexes(taskTextOf(task), e.claimedPath).length > 0 && mentionIndexes(String(planText || ''), e.claimedPath).length === 0).map((e) => e.effectivePath);
  const taskOnly = fromTask.length > 0 && fromTask.length === resolvedMissing.length;
  const TASK_ONLY_SENTENCE = ' The plan does not name these files, the task text does; correct the task.';
  
  // 2026-11-08: include actionable feedback suggesting to mark as create target
  // Ambiguous: a bare name matched more than one real file. List the candidates so the operator can pick one.
  const ambiguous = resolvedMissing.filter((e) => Array.isArray(e.candidates) && e.candidates.length > 1);
  const candidateNote = ambiguous.length
    ? ' -- ambiguous, candidate paths: ' + ambiguous.map((e) => e.claimedPath + ' => ' + e.candidates.map((c) => c.split(repoRoot.replace(/\/$/, '') + '/').join('')).join(' | ')).join('; ')
    : '';
  const nearMatches = Array.isArray(task && task.nearMatches) ? task.nearMatches : [];
  const nearNote = nearMatches.length ? ' -- near matches: ' + nearMatches.join(', ') : '';
  const offers = paths.map((p) => 'mark ' + p + ' as create').join(' or ');
  const feedback = ' -- mark as a create target (' + offers + ') or correct the path to an existing file' + candidateNote + nearNote;
  // First attempt for this task: hand back a revise outcome so the caller can ask for a corrected plan. Second attempt blocks as before.
  const revisionCount = Number.isFinite(task && task.revisionCount) ? task.revisionCount : 0;
  if (revisionCount === 0 && !taskOnly) {
    return { blocked: false, fromTask, revise: { feedback: 'plan cites missing-file target(s): ' + paths.join(', ') + feedback, revisionCount: 1 } };
  }
  
  return {
    blocked: true,
    reason: 'plan cites missing-file target(s): ' + paths.join(', ') + feedback + (hasHumanDecision(task) ? HUMAN_DECISION_HINT : '') + (taskOnly ? TASK_ONLY_SENTENCE : ''),
    missing: paths,
    fromTask,
    // Records, per missing path, which resolution was attempted, so a stuck block is distinguishable from an unattempted one.
    attempted: resolvedMissing.map((e) => ({
      path: e.effectivePath,
      createIntent: false,
      correction: Array.isArray(e.candidates) && e.candidates.length > 1 ? 'ambiguous:' + e.candidates.length : 'none',
      revisionCount,
    })),
    targetSummary: { create: createPaths, modify: modifyPaths },
  };
}

// 2026-10-30 (HUB0088-02 sat through six identical blocks after a human had corrected the path in prose): once the task already carries a
// 'HUMAN DESIGN DECISION' block the operator needs to know the way out is a `Files:` line in the answer, which replaces the stale one.
// Appended AFTER the comma-joined path list so consumers that match only the prefix (src/lib/gate-readmit.js PLAN_TARGET_REASON_RE) are unaffected.
const HUMAN_DECISION_HINT = ' -- a human decision exists on this task: answer it again with a "Files:" line naming the real paths to correct the target';
const hasHumanDecision = (task) => /HUMAN DESIGN DECISION/.test((task && task.promptContext && task.promptContext.rawText) || '');

// 2026-12-23: two kinds of bare name that are no repo file. A product name spelled with its capital (Node.js), and a .json name that no tracked file carries: the pipeline's data files
// (branch-verdicts.json, dispatch-queue.json) live outside the repo. Replayed over 122 past blocks: every path with a folder and every bare code file name is still a missing target.
const PRODUCT_NAME_RE = /^(Node|Next|Nuxt|Vue|React|Express|Three|Chart|Backbone|Ember)\.js$/;
const REPO_JSON_RE = /^(package|package-lock|tsconfig|jsconfig|composer|deno|manifest)\.json$/;
function isNotARepoFileName(entry) {
  const name = String((entry && entry.claimedPath) || '');
  if (name.includes('/') || entry.resolvedPath || (Array.isArray(entry.candidates) && entry.candidates.length > 0)) return false;
  return PRODUCT_NAME_RE.test(name) || (/^[\w-]+(\.[\w-]+)*\.json$/.test(name) && !REPO_JSON_RE.test(name));
}

// A declared target that names a file: its last segment carries an extension, or it is a dotfile name (.env, .no-such-rc.yml). Folder
// references (src/lib, src/checks/) and bare words are not checked as files.
function isFileShapedTarget(t) {
  const base = String(t).split('/').pop();
  return /\.[A-Za-z0-9]+$/.test(base) || /^\.[\w@-][\w.@-]*$/.test(base);
}

const taskTextOf = (task) => `${(task && task.title) || ''}\n${(task && task.promptContext && task.promptContext.rawText) || ''}`;

function existsOnBranch(existsAtRef, claimedPath) {
  if (typeof existsAtRef !== 'function') return false;
  try { return existsAtRef(claimedPath) === true; } catch { return false; }
}

module.exports = { planTargetGuard, isDeclaredCreateTarget, isUrlRoute, isRuntimePath, isReadOnlyDataPath };
