'use strict';

// staleness-audit-signals.js -- extracted from src/staleness-audit.js ([[hub-task-integration]] node-module decompose).

const path = require('path');
const { execFileSync } = require('child_process');
const { REASON_CATEGORIES } = require('./blocked-task-classifiers.js');
const { extractFilePaths, resolveAgainstRepo } = require('./fact-checker.js');
const { normalizeTokens, jaccardSimilarity: jaccard, STOPWORDS: DUP_STOPWORDS, distinctivePhrases: sharedDistinctivePhrases } = require('./text-similarity.js');

const DEFAULT_STALENESS_THRESHOLD_DAYS = 7;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const FABRICATION_KEYWORDS = REASON_CATEGORIES.find((c) => c.key === 'fabricated-ungrounded-claim').keywords;

const NON_PROGRESS_STAGES = new Set(['exhausted']);

const GIT_LOG_TIMEOUT_MS = 15_000;

const GENERATED_DOC_RE = /(_CANDIDATES\.md$|PRODUCT_SPEC(_OUTLINE)?\.md$|TROUBLE_LOG\.md$|BACKLOG_CANDIDATES\.md$)/;

const BETWEEN_BREAK_RE = /\b(?:to|into|in|for|of|from|with|at|on|by|via|under|inside|before|after|when|if|that|which|this)\b|[;:()\u2014\u2013]|--/i;
const CREATE_VERB_RE = /\b(create|add|introduce|implement|build|write|new)\b[^.\n]{0,60}?`([A-Za-z0-9_./-]{3,})`/gi;

const TITLE_PREFIX_RE = /^[^:>]*[>:]\s*/;

function envDays(name, fallback) {
  const raw = process.env[name];
  const parsed = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : fallback;
}

function stalenessThresholdMs() {
  return envDays('AGENT_MANAGER_STALENESS_THRESHOLD_DAYS', DEFAULT_STALENESS_THRESHOLD_DAYS) * MS_PER_DAY;
}

function lastActivityTs(task) {
  const hist = Array.isArray(task.history) ? task.history : [];
  const timestamps = hist
    .filter((h) => !NON_PROGRESS_STAGES.has(h.stage))
    .map((h) => Date.parse(h.at))
    .filter((t) => Number.isFinite(t));
  if (timestamps.length > 0) return Math.max(...timestamps);
  const created = Date.parse(task.createdAt);
  return Number.isFinite(created) ? created : null;
}

function isStaleByAge(task, now, thresholdMs = stalenessThresholdMs()) {
  const last = lastActivityTs(task);
  if (last == null) return false; // no timestamp at all -- can't confidently call this stale, not a guess this module makes
  return now - last > thresholdMs;
}

function isFabricationRepeat(task) {
  if (!((task.localRejectCount || 0) >= 2)) return false;
  const feedback = Array.isArray(task.priorRejectionFeedback)
    ? task.priorRejectionFeedback.join(' ')
    : (task.priorRejectionFeedback || '');
  const text = `${task.blockedReason || ''} ${feedback}`.toLowerCase();
  return FABRICATION_KEYWORDS.some((kw) => text.includes(kw));
}

function hasExhaustedRetries(task) {
  const hist = Array.isArray(task.history) ? task.history : [];
  return hist.some((h) => h.stage === 'exhausted');
}

function candidateFilePaths(task) {
  const ctx = task.promptContext || {};
  const feedback = Array.isArray(task.priorRejectionFeedback)
    ? task.priorRejectionFeedback.join(' ')
    : (task.priorRejectionFeedback || '');
  const text = [ctx.rawText, task.title, task.blockedReason, feedback].filter(Boolean).join('\n');
  return extractFilePaths(text).filter((p) => !GENERATED_DOC_RE.test(p));
}

function extractCreatedSymbols(text) {
  const out = new Set();
  const s = String(text || '');
  let m;
  CREATE_VERB_RE.lastIndex = 0;
  while ((m = CREATE_VERB_RE.exec(s))) {
    const tok = m[2];
    // 2026-11-30 (hand check of 20 'high, retire' flags, none right): the verb and the name were up to 60 characters apart, so 'recommend in prose -- wire into the
    // `local-draft.js` decompose path' read as "create local-draft.js" and 'if the write to `provenance.md` fails' as "create provenance.md". A preposition or a clause break
    // between the two means the name is where the work happens, not what is to be created.
    if (BETWEEN_BREAK_RE.test(m[0].slice(m[1].length, m[0].lastIndexOf('`' + tok)))) continue;
    if (/[./]/.test(tok)) out.add(tok);           // a path
    else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(tok)) out.add(tok); // an identifier
  }
  return [...out];
}

function symbolDefinedInRepo(repoRoot, symbol) {
  if (!repoRoot || !symbol) return null;
  // A DEFINITION, not any mention -- function/const/let/class/def, JS or Python.
  // 2026-11-30: 'asks to add `path` -- but it is already defined in .../active-tab-persistence.test.js' was a `const path = require('path')` in a test file. A definition
  // that settles "already implemented" is a function, class or def anywhere on a line, or a module-level const/let/var that is assigned a function (`const x = (` or `= function`), and never one in a test file. A `const path = require('path')` is not one.
  const sym = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = `((^|[^A-Za-z0-9_])(function|class|def)\\s+${sym}\\b)|(^(export\\s+)?(const|let|var)\\s+${sym}\\s*=\\s*(async\\s*)?(function\\b|\\())`;
  try {
    const out = execFileSync(
      'git', ['grep', '-l', '-E', pattern, '--', 'src', 'python', 'scripts', ':(exclude)*.test.*', ':(exclude)*/test_*', ':(exclude)*/tests/*'],
      { cwd: repoRoot, encoding: 'utf8', timeout: GIT_LOG_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const first = out.split('\n').map((x) => x.trim()).filter(Boolean)[0];
    return first || null;
  } catch (e) {
    return null; // git grep exits 1 on no match -> not defined
  }
}

function distinctivePhrases(task) {
  const line = String((task.promptContext && task.promptContext.rawText) || task.title || '')
    .split('\n')[0].replace(TITLE_PREFIX_RE, '');
  return sharedDistinctivePhrases(line);
}

// existsAtRef (optional): (claimedPath) => boolean, "does it exist on the branch this task really builds on". A STACKED task's files live on its
// chain branch, which the working tree at repoRoot does not show (the shared checkout sits on whatever branch the last apply or draft left it
// on). It only ever ADDS existence to the working-tree answer; a throw or false changes nothing. 2026-09-20, PF HUB0005-01: flagged
// `invalid-premise (retire)` because src/lib/tileGrid.ts existed only on its chain.
function existsAnywhere(repoRoot, claimedPath, existsAtRef) {
  if (resolveAgainstRepo(repoRoot, claimedPath)) return true;
  if (typeof existsAtRef !== 'function') return false;
  try { return existsAtRef(claimedPath) === true; } catch { return false; }
}

// Evidence line format consumed by src/staleness-flag-action.js's PREFIX 'already-implemented: '.
// Each line is one of:
//   asks to create `<sym>` -- but <path> already exists
//   asks to create `<sym>` -- but it already exists on this task's branch
//   asks to add `<sym>` -- but it is already defined in <where>
// The consumer prepends 'already-implemented: ' to form the full evidence string.
function alreadyImplementedSignal(repoRoot, task, existsAtRef = null) {
  if (!repoRoot) return { strong: false, strongEvidence: [], phraseHits: [] };
  const strongEvidence = [];
  const ctx = task.promptContext || {};
  const text = [ctx.rawText, task.title].filter(Boolean).join('\n');
  // A repair task names what the branch it repairs already added ('add `xpFor`'): that the name exists is the reason for the repair, not a sign the work is done.
  if (isRepairTask(task)) return { strong: false, strongEvidence: [], phraseHits: [] };

  for (const sym of extractCreatedSymbols(text)) {
    if (/[./]/.test(sym)) {
      const resolved = resolveAgainstRepo(repoRoot, sym);
      if (resolved) strongEvidence.push(`asks to create \`${sym}\` -- but ${path.relative(repoRoot, resolved)} already exists`);
      else if (existsAnywhere(repoRoot, sym, existsAtRef)) strongEvidence.push(`asks to create \`${sym}\` -- but it already exists on this task's branch`);
    } else {
      const where = symbolDefinedInRepo(repoRoot, sym);
      if (where) strongEvidence.push(`asks to add \`${sym}\` -- but it is already defined in ${where}`);
    }
  }

  const phraseHits = [];
  const namedFiles = candidateFilePaths(task)
    .map((p) => resolveAgainstRepo(repoRoot, p)).filter(Boolean)
    .map((abs) => path.relative(repoRoot, abs));
  if (namedFiles.length > 0 && namedFiles.length <= 12) {
    for (const phrase of distinctivePhrases(task)) {
      try {
        const line = execFileSync(
          'git', ['grep', '-n', '-F', '-i', '--', phrase, ...namedFiles],
          { cwd: repoRoot, encoding: 'utf8', timeout: GIT_LOG_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] },
        ).split('\n').map((x) => x.trim()).filter(Boolean)[0];
        // Skip a line that is itself just quoting the brain-dump / this task.
        if (line && !/brain[- ]?dump|see task|the task's|rawText/i.test(line)) {
          phraseHits.push(`grep for the task's phrase "${phrase}" -> ${line.slice(0, 160)}`);
        }
      } catch (e) { /* git grep exit 1 = no match */ }
    }
  }

  return { strong: strongEvidence.length > 0, strongEvidence, phraseHits };
}

// 2026-11-01 (pf-backend hub HUB0001 piece 1, retired by mistake): a decomposed piece names its OWN scope on a `Files:` line, but the paths the
// signal below sees come from fact-checker.js PATH_EXT_RE, which does not know .prisma/.sql/.mjs/.css/.html. A piece whose real file was
// prisma/schema.prisma and whose contract paragraph mentioned a file a LATER piece creates (src/services/callLog.js) therefore had one named path,
// absent, and read as 'every file this task names is absent'. The Files line is the authoritative scope, so when there is one the verdict is made on
// it alone. Returns the repo-relative paths on the task's `Files:` line (comma separated), [] when there is none.
function ownFilesLine(task) {
  const ctx = (task && task.promptContext) || {};
  const m = /^Files:\s*(.+)$/m.exec(String(ctx.rawText || ''));
  if (!m) return [];
  return m[1].split(',').map((x) => x.trim())
    .filter((x) => x && !/\s/.test(x) && !x.startsWith('/') && !x.includes('..'))
    .slice(0, 20);
}

// 2026-11-30 hand check: three kinds of task name files that are absent for a good reason, and each was flagged 'invalid-premise (high, retire)'.
const REPAIR_RE = /^\s*REPAIR TASK for the existing branch\b/;
function isRepairTask(task) {
  return /^Repair agent\//.test(String((task && task.title) || '')) || REPAIR_RE.test(String((task && task.promptContext && task.promptContext.rawText) || ''));
}
// A study of code in ANOTHER repository (deep dive, architecture import): the files it names live there.
function studiesOutsideRepo(task) {
  return /^(?:deep-dive|arch-import)-/.test(String((task && task.id) || '')) || /^Deep dive:/i.test(String((task && task.title) || ''));
}
// A piece whose title says it creates something ('HUB0804 · 1/4 · Create the ... module', 'Write the compactLedger test suite'): its Files line names what does not exist YET.
const TITLE_CREATE_RE = /^(?:HUB\d+\s*\u00b7\s*\d+\/\d+\s*\u00b7\s*)?(?:create|write|scaffold|generate)\b/i;   // not 'add': 'Add models' edits an existing file
function titleSaysCreate(task) { return TITLE_CREATE_RE.test(String((task && task.title) || '').trim()); }

function invalidPremiseSignal(repoRoot, task, existsAtRef = null) {
  if (!repoRoot) return { hit: false, evidence: [] };
  if (studiesOutsideRepo(task)) return { hit: false, evidence: [] };
  const ownCreateTarget = task.promptContext && task.promptContext.newFile;
  const own = ownFilesLine(task).filter((p) => p !== ownCreateTarget);
  if (own.length > 0) {
    const missingOwn = own.filter((p) => !existsAnywhere(repoRoot, p, existsAtRef));
    if (missingOwn.length !== own.length) return { hit: false, evidence: [] };
    if (titleSaysCreate(task)) return { hit: false, evidence: [] };   // it creates them: absent is the expected state
    return { hit: true, evidence: [`every file this task's Files line names is absent from the repo: ${missingOwn.join(', ')}`], missing: missingOwn };
  }
  const named = candidateFilePaths(task).filter((p) => p !== ownCreateTarget);
  if (named.length === 0) return { hit: false, evidence: [] };
  const missing = named.filter((p) => !existsAnywhere(repoRoot, p, existsAtRef));
  if (missing.length !== named.length) return { hit: false, evidence: [] };
  return { hit: true, evidence: [`every file this task names is absent from the repo: ${missing.join(', ')}`], missing };
}

function isDecomposeLoop(task) {
  const attempts = Array.isArray(task.draftAttempts) ? task.draftAttempts : [];
  if (attempts.length < 2) return false;
  const allDecompose = attempts.every((a) => {
    const r = `${a.adhocResolution || ''} ${a.resolution || ''} ${(a.outcome && a.outcome.resolution) || ''}`.toLowerCase();
    return r.includes('decompose');
  });
  return allDecompose && hasExhaustedRetries(task);
}

module.exports = { isRepairTask, studiesOutsideRepo, titleSaysCreate, symbolDefinedInRepo, ownFilesLine, isStaleByAge, isFabricationRepeat, hasExhaustedRetries, alreadyImplementedSignal, invalidPremiseSignal, isDecomposeLoop, candidateFilePaths, distinctivePhrases, extractCreatedSymbols, lastActivityTs, stalenessThresholdMs, symbolDefinedInRepo, envDays, FABRICATION_KEYWORDS, GIT_LOG_TIMEOUT_MS, CREATE_VERB_RE, DEFAULT_STALENESS_THRESHOLD_DAYS, GENERATED_DOC_RE, MS_PER_DAY, NON_PROGRESS_STAGES, TITLE_PREFIX_RE };
