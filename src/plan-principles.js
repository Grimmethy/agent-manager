'use strict';

// FF-2: every code-change plan answers the plan question of each principle that applies.
// Reads the principles skill (the field parser is FF-1's src/principles.js), builds the short
// prompt block, parses the plan's '## Principles' section and runs the one send-back.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadPrinciples } = require('./principles.js');
const { detectInPlan, checkP5 } = require('./visible-state-detector.js');
const { parseCriteriaBlock } = require('./acceptance-criteria.js');
const { NOT_A_PLAN_NOTE } = require('./plan-reply.js');

const MISSING_REASON = 'missing Principles section';
const P5_REASON = 'missing P-5 visibility answer';
const SKILL_REL = path.join('skills', 'principles', 'SKILL.md');

// A heading, bold or bare line that opens one principle: '## P-1 Title', '**P-2: Title**'.
const ENTRY_RE = /^\s*(?:#{1,6}\s*)?(?:\*\*)?(P-\d+)\b(?:\*\*)?\s*[.:)\u2013\u2014-]*\s*(.*)$/;

function candidatePaths(repoRoot, env, homeDir) {
  if (env.AGENT_MANAGER_PRINCIPLES_PATH) return [env.AGENT_MANAGER_PRINCIPLES_PATH];
  const out = [];
  for (const root of [repoRoot, path.join(__dirname, '..')]) {
    if (!root) continue;
    out.push(path.join(root, '.claude', SKILL_REL), path.join(root, 'docs', 'agents', SKILL_REL));
  }
  out.push(path.join(homeDir, '.claude', SKILL_REL));
  return out;
}

// { principles: [{id, title, planQuestion}], draftNote }. Entries without a plan question are left out.
function parsePrinciplesFile(text) {
  const body = String(text || '').replace(/\r\n/g, '\n').replace(/^---\n[\s\S]*?\n---\n/, '');
  const entries = [];
  let current = null;
  for (const line of body.split('\n')) {
    const m = line.match(ENTRY_RE);
    if (m) {
      current = { id: m[1], title: m[2].replace(/\*\*/g, '').trim(), lines: [] };
      entries.push(current);
    } else if (/^#{1,2}\s/.test(line)) {
      current = null;
    } else if (current) {
      current.lines.push(line);
    }
  }
  const principles = [];
  for (const e of entries) {
    const planQuestion = loadPrinciples(e.lines.join('\n').replace(/\*\*/g, ''))['Plan question'];
    if (planQuestion && !principles.some((p) => p.id === e.id)) principles.push({ id: e.id, title: e.title, planQuestion });
  }
  const draftNote = body.split(/\n\s*\n/)
    .map((p) => p.split('\n').filter((l) => !/^\s*#/.test(l)).join(' ').trim())
    .filter((p) => /\bDRAFT\b/.test(p))
    .join(' ')
    .slice(0, 400);
  return { principles, draftNote };
}

// Never throws. { principles, draftNote, path } or { principles: [], problem }.
// AGENT_MANAGER_PRINCIPLES=false turns the whole check off (returns null).
// When `rawTaskText` is provided, P- identifiers from the raw task text are merged
// with the SKILL.md list (deduplicated by id); the raw text list is ignored when
// the skill file is unreadable so the caller can fall back to it.
function readPrinciples({ repoRoot, env = process.env, homeDir = os.homedir(), rawTaskText } = {}) {
  if (env.AGENT_MANAGER_PRINCIPLES === 'false') return null;
  const tried = candidatePaths(repoRoot, env, homeDir);
  const file = tried.find((p) => fs.existsSync(p));
  if (!file) {
    const fromText = rawTaskText ? readPrinciplesFromTaskText(rawTaskText) : [];
    return { principles: fromText, problem: `no principles skill file (looked in ${tried.join(', ')})` };
  }
  try {
    const parsed = parsePrinciplesFile(fs.readFileSync(file, 'utf8'));
    if (!parsed.principles.length) {
      const fromText = rawTaskText ? readPrinciplesFromTaskText(rawTaskText) : [];
      return { principles: fromText, problem: `${file} has no 'P-n' entry with a 'Plan question:' line` };
    }
    const skillIds = parsed.principles.map((p) => p.id);
    const merged = rawTaskText ? mergePrincipleIds(skillIds, readPrinciplesFromTaskText(rawTaskText)) : skillIds;
    return { ...parsed, path: file, principles: parsed.principles.map((p) => ({ ...p, id: p.id })).filter((p) => merged.includes(p.id)) };
  } catch (err) {
    const fromText = rawTaskText ? readPrinciplesFromTaskText(rawTaskText) : [];
    return { principles: fromText, problem: `${file} could not be read: ${err.message}` };
  }
}

// Extracts the identifiers of every P- line in a raw text (e.g. task.body).
// Returns an array of strings like ["P-1", "P-3", "P-7"]; duplicates and order are preserved.
// Lines that do not match `^P-\d+` are silently skipped.
function readPrinciplesFromTaskText(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^P-(\d+)/.exec(line.trim());
    if (m) out.push(`P-${m[1]}`);
  }
  return out;
}

// Deduplication helper: keeps the order of `a` first, then appends any id from `b` not already present.
function mergePrincipleIds(a, b) {
  const seen = new Set(a);
  for (const id of b) if (!seen.has(id)) seen.add(id);
  return [...seen];
}

function buildPrinciplesPromptBlock({ principles, draftNote }) {
  return [
    'PRINCIPLES (numbered rules from the repository owner).',
    ...(draftNote ? [draftNote] : []),
    ...principles.map((p) => `${p.id} ${p.title} -- ${p.planQuestion}`),
    '',
    'REQUIRED: your plan must contain this section, placed before any CRITERIA: block:',
    '## Principles',
    'P-n: <one-line answer to that plan question>   (one line for each principle that applies to this task)',
    'not applicable: P-a, P-b   (one line naming all the others)',
    ...(principles.some((p) => p.id === 'P-5')
      ? ["If the plan adds new state a person would ask about (a state file, a ledger or jsonl, a queue folder, a record field holding a status, count or timestamp), the P-5 line must read 'P-5: shows in <tab, card or strip line, one column at 375 px>' or 'P-5: no person would ask: <reason>'."]
      : []),
    ...(principles.some((p) => p.id === 'P-2')
      ? ["If the plan creates a new module in a language other than Rust (a new .js, .py or .sh file), the P-2 line must name the language and why, drawn from the repo: for example 'P-2: JavaScript, because this repo is JavaScript'."]
      : []),
    'Name only the principles above. Do not copy their text into the plan, however large the plan is.',
  ].join('\n');
}

// Line range [start, end) of the Principles section, or null.
function sectionRange(lines) {
  const start = lines.findIndex((l) => /^\s*(?:#{1,6}\s*)?(?:\*\*)?Principles(?:\*\*)?\s*:?\s*(?:\*\*)?\s*$/i.test(l));
  if (start === -1) return null;
  let end = start + 1;
  while (end < lines.length && !/^\s*#{1,6}\s|^\s*(?:\*\*)?(?:CRITERIA|SIDE-FINDING)\b/.test(lines[end])) end += 1;
  return [start, end];
}

// { found, principles: [{id, answer}] }. A section with only 'not applicable:' is found with [].
// When `rawTaskText` is provided, P- identifiers extracted from it are merged with the ids
// discovered in the structured section (deduplicated); a P- line in the raw text that is not
// in `knownIds` and not found in the section is still returned as a principle with an empty
// answer so callers can see which ids the task text cited.
function parsePrinciplesSection(planText, knownIds, rawTaskText) {
  const lines = String(planText || '').split('\n');
  const range = sectionRange(lines);
  if (!range) {
    if (!rawTaskText) return { found: false, principles: [] };
    const fromText = readPrinciplesFromTaskText(rawTaskText);
    const known = knownIds ? new Set(knownIds) : null;
    const principles = fromText.filter((id) => !known || known.has(id)).map((id) => ({ id, answer: '' }));
    return { found: principles.length > 0, principles };
  }
  const known = knownIds ? new Set(knownIds) : null;
  const principles = [];
  let notApplicable = false;
  for (const raw of lines.slice(range[0] + 1, range[1])) {
    const line = raw.replace(/\*\*|`/g, '').replace(/^\s*[-*]\s+/, '').trim();
    if (/^not applicable\s*:.*P-\d+/i.test(line)) { notApplicable = true; continue; }
    const m = line.match(/^(P-\d+)\s*:\s*(.+)$/);
    if (!m || (known && !known.has(m[1])) || principles.some((p) => p.id === m[1])) continue;
    principles.push({ id: m[1], answer: m[2].trim() });
  }
  if (rawTaskText) {
    const fromText = readPrinciplesFromTaskText(rawTaskText);
    const seen = new Set(principles.map((p) => p.id));
    for (const id of fromText) {
      if (known && !known.has(id)) continue;
      if (seen.has(id)) continue;
      principles.push({ id, answer: '' });
      seen.add(id);
    }
  }
  return { found: principles.length > 0 || notApplicable, principles };
}

// The plan without its Principles section, for checks that read the plan's steps and file targets.
function stripPrinciplesSection(planText) {
  const lines = String(planText || '').split('\n');
  const range = sectionRange(lines);
  if (!range) return String(planText || '');
  lines.splice(range[0], range[1] - range[0]);
  return lines.join('\n');
}

// P-2 (2026-12-13): a plan that creates a new higher-level-language module always carries the P-2 line, whether or not
// the planner wrote it. The review fails a diff that adds such a module when the plan did not cite P-2.
const P2_SOURCE_RE = /\.(?:js|mjs|cjs|ts|tsx|jsx|py|sh|bash)$/i;
const P2_TEST_RE = /(?:^|\/)(?:tests?|__tests__|test-fixtures?)\/|\.(?:test|spec)\.[a-z]+$|(?:^|\/)test_[^/]*$|_test\.[a-z]+$/i;
const P2_PATH_RE = /[A-Za-z0-9_.][A-Za-z0-9_./-]*\.(?:js|mjs|cjs|ts|tsx|jsx|py|sh|bash)\b/g;

// The language of the repo the plan is for, from its manifest; null when it cannot be told.
function repoLanguage(repoRoot) {
  if (!repoRoot) return null;
  const has = (f) => fs.existsSync(path.join(repoRoot, f));
  if (has('Cargo.toml')) return null; // a Rust repo: P-2 is not at issue
  if (has('package.json')) return 'JavaScript';
  if (has('pyproject.toml') || has('requirements.txt') || has('setup.py')) return 'Python';
  return null;
}

function languageOfFile(file) {
  if (/\.(?:ts|tsx)$/i.test(file)) return 'TypeScript';
  if (/\.(?:js|mjs|cjs|jsx)$/i.test(file)) return 'JavaScript';
  if (/\.py$/i.test(file)) return 'Python';
  return 'shell';
}

// Paths in the plan's steps (Principles section left out) that are non-test higher-level source files absent from the repo checkout.
function plannedNewNonRustModules(planText, repoRoot) {
  if (!repoRoot) return [];
  const found = [];
  const steps = stripPrinciplesSection(planText);
  const root = path.resolve(repoRoot) + path.sep;
  for (const m of steps.matchAll(P2_PATH_RE)) {
    let file = m[0].replace(/^\.\//, '');
    // The match drops a leading '/': an absolute path counts only inside this repo, as the path under it.
    if (steps[m.index - 1] === '/') {
      const absolute = `/${file}`;
      if (!absolute.startsWith(root)) continue;
      file = absolute.slice(root.length);
    }
    if (!file.includes('/') || P2_TEST_RE.test(file) || found.includes(file)) continue;
    if (!fs.existsSync(path.join(repoRoot, file))) found.push(file);
  }
  return found;
}

// The plan with a P-2 answer added once, or the plan unchanged. Returns { text, added }.
function ensureP2Line(planText, { repoRoot, knownIds }) {
  if (!knownIds.includes('P-2')) return { text: planText, added: false };
  const parsed = parsePrinciplesSection(planText, knownIds);
  if (!parsed.found || parsed.principles.some((p) => p.id === 'P-2')) return { text: planText, added: false };
  const modules = plannedNewNonRustModules(planText, repoRoot);
  if (!modules.length) return { text: planText, added: false };
  const repoLang = repoLanguage(repoRoot) || languageOfFile(modules[0]);
  const lang = languageOfFile(modules[0]);
  const why = lang === repoLang ? `this repo is ${repoLang}` : `the repo's existing code is ${repoLang}`;
  const line = `P-2: ${lang}, because ${why} (new module: ${modules.slice(0, 3).join(', ')})`;
  const lines = String(planText).split('\n');
  const range = sectionRange(lines);
  const body = lines.slice(range[0] + 1, range[1]).map((l) => {
    // 'not applicable: P-2, P-5' must no longer name P-2.
    if (!/^\s*[-*]?\s*(?:\*\*)?not applicable\s*:/i.test(l)) return l;
    const kept = l.replace(/\bP-2\b\s*,?\s*/g, '').replace(/,\s*$/, '');
    return /P-\d+/.test(kept.split(':').slice(1).join(':')) ? kept : null;
  }).filter((l) => l !== null);
  lines.splice(range[0] + 1, range[1] - range[0] - 1, line, ...body);
  return { text: lines.join('\n'), added: true };
}

// The plan text with the P-2 line added when a new non-Rust module is created. Errors propagate to the caller.
function withP2Line(planText, { repoRoot, knownIds }) {
  return ensureP2Line(planText, { repoRoot, knownIds }).text;
}

// problem.unfinished: the first reply was not a plan (a stub, or no CRITERIA: block), so say so and why instead of only naming the missing section.
// problem.planText: the first plan was finished and only lacks the section, so ask for the section alone. Rewriting the whole plan is what
// came back as a stub with no section; enforcePrinciples appends a section-only answer to the plan.
function sendBackPrompt(planPrompt, problem) {
  if (problem && problem.reason === MISSING_REASON && problem.planText) {
    return `${planPrompt}\n\nThis is your plan for this task:\n\n${problem.planText}\n\nIt was sent back: ${MISSING_REASON}. Do not write the plan again. Answer with ONLY the '## Principles' section described above, starting with the line '## Principles'.`;
  }
  if (problem && problem.reason === MISSING_REASON && problem.unfinished) {
    return `${planPrompt}\n\nYour previous plan was sent back: ${MISSING_REASON}. ${NOT_A_PLAN_NOTE} Write the whole plan again, with the '## Principles' section described above before the CRITERIA: block.`;
  }
  if (problem && problem.reason !== MISSING_REASON) {
    return `${planPrompt}\n\nYour previous plan was sent back: ${problem.reason}. ${problem.detail} Write the whole plan again, including the '## Principles' section described above.`;
  }
  return `${planPrompt}\n\nYour previous plan was sent back: ${MISSING_REASON}. Write the whole plan again, including the '## Principles' section described above.`;
}

// null, or { reason, detail } when the plan's Principles section is missing or its P-5 answer fails.
// The P-5 check runs only when the loaded skill file has a P-5 entry.
function planProblem(planText, ids, parsed) {
  if (!parsed.found) return { reason: MISSING_REASON, detail: MISSING_REASON };
  if (ids.includes('P-5')) {
    const p5 = parsed.principles.find((p) => p.id === 'P-5');
    const r = checkP5(detectInPlan(stripPrinciplesSection(planText)), p5 && p5.answer);
    if (!r.ok) return { reason: P5_REASON, detail: r.message };
  }
  return null;
}

// Would the gate accept this plan as it stands? True when the check is off or has no principles to hold a plan to.
function passesGate(planText, { repoRoot } = {}) {
  const read = readPrinciples({ repoRoot });
  if (!read || !read.principles.length) return true;
  const ids = read.principles.map((p) => p.id);
  return !planProblem(planText, ids, parsePrinciplesSection(planText, ids));
}

// Appends the block to a plan prompt. loaded is null when this plan is not checked.
function preparePlanPrompt(task, planPrompt, { applies, repoRoot, appendHistoryEvent }) {
  const read = applies ? readPrinciples({ repoRoot }) : null;
  if (read && read.problem) appendHistoryEvent(task, 'advisory', `principles not checked: ${read.problem}`.slice(0, 400));
  if (!read || !read.principles.length) return { loaded: null, prompt: planPrompt };
  return { loaded: read, prompt: `${planPrompt}\n\n${buildPrinciplesPromptBlock(read)}` };
}

// The gate on an accepted plan roll. `replan()` is the one send-back: it returns the second
// roll's { response, degenerate }. Stores task.plan.principles on success. After two misses it
// stamps task.needsClarification and returns { needsClarification: true }.
// task.principlesSendBack survives a killed worker, so a restart cannot grant a second send-back.
async function enforcePrinciples(task, { loaded, planText, replan, appendHistoryEvent, isThin = () => false, repoRoot }) {
  const ids = loaded.principles.map((p) => p.id);
  let parsed = parsePrinciplesSection(planText, ids);
  let problem = planProblem(planText, ids, parsed);
  let replacement = null;
  if (problem && !task.principlesSendBack) {
    task.principlesSendBack = true;
    appendHistoryEvent(task, 'plan-rejected', problem.reason);
    const finished = problem.reason === MISSING_REASON && !isThin(planText) && parseCriteriaBlock(planText).length > 0;
    const second = await replan(finished ? { ...problem, planText } : { ...problem, unfinished: true });
    if (second && !second.degenerate) {
      const text = second.response;
      const secondParsed = parsePrinciplesSection(text, ids);
      let candidate = text;
      if (secondParsed.found && isThin(text) && !isThin(planText)) {
        // A second answer that is little more than the section must not replace a real first plan.
        const lines = text.split('\n');
        candidate = `${stripPrinciplesSection(planText)}\n\n${lines.slice(...sectionRange(lines)).join('\n')}`;
      }
      const candidateParsed = parsePrinciplesSection(candidate, ids);
      const candidateProblem = planProblem(candidate, ids, candidateParsed);
      if (!candidateProblem) {
        parsed = candidateParsed;
        problem = null;
        replacement = candidate;
      } else if (candidateParsed.found || problem.reason === MISSING_REASON) {
        problem = candidateProblem;
      }
    }
  }
  delete task.principlesSendBack;
  if (problem) {
    const openQuestions = problem.reason === MISSING_REASON
      ? `${MISSING_REASON}: the planner was sent the plan back once and the next plan still had no '## Principles' section. Answer here to have it planned again.`
      : `${problem.reason}: the planner was sent the plan back once and the next plan still failed. ${problem.detail} Answer here to have it planned again.`;
    task.needsClarification = { reason: problem.reason, openQuestions };
    appendHistoryEvent(task, 'needs-clarification', problem.reason);
    return { needsClarification: true };
  }
  // One deterministic fix before the review: add the P-2 line a new non-Rust module needs.
  const p2 = ensureP2Line(replacement || planText, { repoRoot, knownIds: ids });
  if (p2.added) {
    replacement = p2.text;
    parsed = parsePrinciplesSection(replacement, ids);
    appendHistoryEvent(task, 'advisory', 'plan step added the P-2 line: the plan creates a new non-Rust module and did not cite P-2');
  }
  task.plan = { ...(task.plan || {}), principles: parsed.principles };
  return { needsClarification: false, replacement };
}

module.exports = {
  MISSING_REASON, parsePrinciplesFile, readPrinciples, buildPrinciplesPromptBlock,
  parsePrinciplesSection, stripPrinciplesSection, ensureP2Line, withP2Line, plannedNewNonRustModules, preparePlanPrompt, sendBackPrompt, enforcePrinciples, passesGate,
};
