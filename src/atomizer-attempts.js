'use strict';

// Read-only fold of what the task atomizer (agent-manager-pipeline-ops, docs/task-atomizer.md) leaves behind, for the dashboard's /atomizer page: every attempt per stage, its rung,
// result and reasoning. Two sources, both runtime state under ~/.local/state/pipeline-ops:
//   atomizer-ledger.jsonl                    one 'intent' row then one 'result' row per attempt (that repo's src/worker-kit.js writeAhead)
//   atomizer/<loop>/<stage>/cases*.jsonl     the cases, each with the rung-1 reference answer and its reason (that repo's src/atomizer-fixtures.js)
// What a smaller rung itself answered during a replay is NOT stored by the atomizer: a replay row keeps its score and the ids of the failing cases only.
// Nothing is dropped silently: whatever cannot be read or understood is counted in `skipped`. Writes nothing, calls no model. Node built-ins only.
//
// CLI: node src/atomizer-attempts.js [--stage <loop>/<stage>]   -> one JSON object on stdout; exit 1 when the ledger exists but cannot be read.
//   ATOMIZER_LEDGER_PATH, ATOMIZER_CASES_DIR   same overrides as the atomizer itself

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Mirrors RUNGS in agent-manager-pipeline-ops src/atomizer-manifest.js.
const RUNG_NAMES = { 1: 'sonnet', 2: 'haiku', 3: 'ornith', 4: 'qwen4b' };
const FAILS = /^(failed|refused|ledger unwritable)/;
const CASE_FILES = [['cases.jsonl', false], ['cases-retired.jsonl', true]];

function atomizerSources(env = process.env) {
  const state = path.join(env.HOME || os.homedir(), '.local', 'state', 'pipeline-ops');
  return {
    ledger: String(env.ATOMIZER_LEDGER_PATH || '').trim() || path.join(state, 'atomizer-ledger.jsonl'),
    casesDir: String(env.ATOMIZER_CASES_DIR || '').trim() || path.join(state, 'atomizer'),
  };
}

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const textOrNull = (v) => (typeof v === 'string' && v ? v : null);

function parseJsonLines(text) {
  const rows = [];
  let bad = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { bad += 1; }
  }
  return { rows, bad };
}

function statusOf(result) {
  if (result === null) return 'unfinished';
  if (FAILS.test(result)) return 'failed';
  if (result.startsWith('stopped')) return 'stopped';
  if (result.startsWith('dry-run')) return 'dry-run';
  return 'done';
}

// The rung whose model was asked. A ledger row's `rung` is the rung under test, but capturing references and drafting a split both ask rung 1; a dry run asks nothing.
function calledRungOf(mode, action, rung) {
  if (mode !== 'on') return null;
  if (action === 'capture' || action === 'file-split') return 1;
  return action === 'replay' ? rung : null;
}

function attemptOf(intent, result) {
  const row = { ...(intent || {}), ...(result || {}) };
  const outcomeText = result ? textOrNull(result.result) : null;
  const rung = Number.isInteger(row.rung) ? row.rung : null;
  return {
    startedAt: intent ? textOrNull(intent.at) : null,
    finishedAt: result ? textOrNull(result.at) : null,
    mode: textOrNull(row.mode),
    decision: textOrNull(row.outcome),
    action: textOrNull(row.action),
    rung,
    rungName: RUNG_NAMES[rung] || null,
    calledRung: calledRungOf(row.mode, row.action, rung),
    status: statusOf(outcomeText),
    result: outcomeText,
    reason: textOrNull(row.reason),
    evidenceKeys: Array.isArray(row.evidence_keys) ? row.evidence_keys : [],
    question: textOrNull(row.question),
    recommendation: textOrNull(row.recommendation),
    score: isObject(row.score) ? row.score : null,
    taskId: textOrNull(row.taskId),
    captured: Number.isInteger(row.captured) ? row.captured : null,
    skippedInputs: Number.isInteger(row.skipped) ? row.skipped : null,
  };
}

// Pairs intent and result rows. A result closes the NEWEST open intent with the same identity, so an intent left behind by a killed run stays on its own as 'unfinished'.
// No de-duplication: five identical dry-run decisions are five attempts. -> { byStage: Map<key, attempt[]> (ledger order), invalid }
function pairRows(rows) {
  const slots = [];
  const open = new Map();
  let invalid = 0;
  for (const r of rows) {
    if (!isObject(r) || !textOrNull(r.key) || (r.phase !== 'intent' && r.phase !== 'result')) { invalid += 1; continue; }
    const id = JSON.stringify([r.key, r.mode, r.action, r.version, r.factsKey]);
    if (r.phase === 'intent') {
      const slot = { key: r.key, intent: r, result: null };
      slots.push(slot);
      if (!open.has(id)) open.set(id, []);
      open.get(id).push(slot);
      continue;
    }
    const slot = (open.get(id) || []).pop();
    if (slot) slot.result = r;
    else slots.push({ key: r.key, intent: null, result: r });
  }
  const byStage = new Map();
  for (const s of slots) {
    if (!byStage.has(s.key)) byStage.set(s.key, []);
    const list = byStage.get(s.key);
    list.push({ attemptNo: list.length + 1, ...attemptOf(s.intent, s.result) });
  }
  return { byStage, invalid };
}

function caseOf(raw, retired) {
  const ref = isObject(raw.reference) ? raw.reference : {};
  return {
    id: textOrNull(raw.id),
    at: textOrNull(raw.at),
    retired,
    referenceModel: textOrNull(raw.referenceModel),
    outcome: textOrNull(ref.outcome),
    reason: textOrNull(ref.reason),
    question: textOrNull(ref.question),
  };
}

// Each failing case of a replay score gets the rung-1 reference answer it was compared with.
function withReferences(attempt, cases) {
  if (!attempt.score || !Array.isArray(attempt.score.failures)) return attempt;
  const byId = new Map(cases.map((c) => [c.id, c]));
  const failures = attempt.score.failures.filter(isObject).map((f) => {
    const c = byId.get(f.caseId);
    return { caseId: f.caseId, why: f.why, referenceOutcome: c ? c.outcome : null, referenceReason: c ? c.reason : null };
  });
  return { ...attempt, score: { ...attempt.score, failures } };
}

// Pure. ledgerRows: parsed ledger lines, oldest first; casesByStage: Map<'<loop>/<stage>', case[]>. A stage with cases and no attempt is listed too.
function foldAttempts({ ledgerRows = [], casesByStage = new Map() } = {}) {
  const { byStage, invalid } = pairRows(ledgerRows);
  const keys = [...new Set([...byStage.keys(), ...casesByStage.keys()])].sort();
  const stages = keys.map((key) => {
    const cases = casesByStage.get(key) || [];
    return { key, attempts: (byStage.get(key) || []).map((a) => withReferences(a, cases)), cases };
  });
  return { stages, invalidRecords: invalid };
}

// A missing file or folder is normal (nothing recorded yet); any other read failure is reported.
function readOr(fn, file, unreadable) {
  try { return fn(file); } catch (e) {
    if (e.code !== 'ENOENT') unreadable.push(file);
    return null;
  }
}

function readCaseStore(casesDir, skipped) {
  const byStage = new Map();
  const dirsIn = (dir) => (readOr((d) => fs.readdirSync(d, { withFileTypes: true }), dir, skipped.unreadable) || []).filter((e) => e.isDirectory()).map((e) => e.name);
  for (const loop of dirsIn(casesDir)) {
    for (const stage of dirsIn(path.join(casesDir, loop))) {
      const cases = [];
      for (const [name, retired] of CASE_FILES) {
        const text = readOr((f) => fs.readFileSync(f, 'utf8'), path.join(casesDir, loop, stage, name), skipped.unreadable);
        if (text === null) continue;
        const { rows, bad } = parseJsonLines(text);
        const good = rows.filter(isObject);
        skipped.badCaseLines += bad + rows.length - good.length;
        cases.push(...good.map((c) => caseOf(c, retired)));
      }
      byStage.set(`${loop}/${stage}`, cases);
    }
  }
  return byStage;
}

// Throws when the ledger exists but cannot be read: an unreadable ledger must not look like "no attempts".
function loadAttempts({ env = process.env, stage = null } = {}) {
  const sources = atomizerSources(env);
  let ledgerText = null;
  try { ledgerText = fs.readFileSync(sources.ledger, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const ledger = parseJsonLines(ledgerText || '');
  const skipped = { unreadable: [], badCaseLines: 0 };
  const casesByStage = readCaseStore(sources.casesDir, skipped);
  const { stages, invalidRecords } = foldAttempts({ ledgerRows: ledger.rows, casesByStage });
  return {
    ledgerFound: ledgerText !== null,
    stages: stage ? stages.filter((s) => s.key === stage) : stages,
    skipped: {
      unreadableFiles: { count: skipped.unreadable.length, files: skipped.unreadable },
      badLedgerLines: ledger.bad,
      badCaseLines: skipped.badCaseLines,
      invalidRecords,
    },
  };
}

if (require.main === module) {
  const at = process.argv.indexOf('--stage');
  try {
    process.stdout.write(`${JSON.stringify(loadAttempts({ stage: at > -1 ? process.argv[at + 1] : null }))}\n`);
  } catch (e) {
    process.stderr.write(`atomizer-attempts: ${e.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { atomizerSources, foldAttempts, loadAttempts, RUNG_NAMES };
