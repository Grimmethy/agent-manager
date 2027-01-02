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
const P4_REASON = 'missing P-4 failure-state answer';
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
function readPrinciples({ repoRoot, env = process.env, homeDir = os.homedir() } = {}) {
  if (env.AGENT_MANAGER_PRINCIPLES === 'false') return null;
  const tried = candidatePaths(repoRoot, env, homeDir);
  const file = tried.find((p) => fs.existsSync(p));
  if (!file) return { principles: [], problem: `no principles skill file (looked in ${tried.join(', ')})` };
  try {
    const parsed = parsePrinciplesFile(fs.readFileSync(file, 'utf8'));
    if (!parsed.principles.length) return { principles: [], problem: `${file} has no 'P-n' entry with a 'Plan question:' line` };
    return { ...parsed, path: file };
  } catch (err) {
    return { principles: [], problem: `${file} could not be read: ${err.message}` };
  }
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
    ...(principles.some((p) => p.id === 'P-4')
      ? [`If the plan adds a failure state (something that can go wrong in the new code), the P-4 line must read '${P4_FORMAT}', with one part for each failure state, or 'P-4: no new failure state: <reason>'.`, P4_WRITING_RULES]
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
function parsePrinciplesSection(planText, knownIds) {
  const lines = String(planText || '').split('\n');
  const range = sectionRange(lines);
  if (!range) return { found: false, principles: [] };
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
// The shared test-file rule: *.test.<ext>, a test/ or tests/ path segment, basenames test_* and *_test.<ext>.
// Basename patterns are anchored at the start of the basename, so testing.py and contest_x.py do not match.
function isTestFile(file) {
  return /(?:^|\/)[^/]*\.test\.[a-z]+$/i.test(file)
    || /(?:^|\/)tests?\//i.test(file)
    || /(?:^|\/)test_[^/]*\.(?:py|sh|gd)$/i.test(file)
    || /(?:^|\/)[^/]*_test\.[a-z]+$/i.test(file);
}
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
    if (!file.includes('/') || isTestFile(file) || found.includes(file)) continue;
    if (!fs.existsSync(path.join(repoRoot, file))) found.push(file);
  }
  return found;
}

// Capital C at the start of a sentence or list line, so "Do not create x.py" never matches.
const CREATE_SENTENCE_RE = /(?:^|[.!?:]\s+|^\s*[-*]\s+)Create\s+(?:(?:a|the)\s+)?(?:new\s+)?(?:(?:file|module|script)\s+)?`?((?:[\w.-]+\/)*[\w.-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|sh|bash))\b/gm;

// The new non-test, non-Rust source files the task itself names: its Files: line and task.files when present.
// Read the same way as plannedNewNonRustModules: a path must be in the repo and must not exist in the checkout.
function taskNamedNewModules(task, repoRoot) {
  if (!repoRoot || !task) return [];
  const named = [];
  if (Array.isArray(task.files)) named.push(...task.files.filter((f) => typeof f === 'string'));
  const m = String((task.promptContext && task.promptContext.rawText) || '').match(/^\s*Files:\s*(.+)$/im);
  if (m) named.push(...m[1].split(','));
  // A sentence that starts "Create <file>" names a new file too, also one at the repo root. A bare name on a Files: line stays ambiguous.
  const told = [...String((task.promptContext && task.promptContext.rawText) || '').matchAll(CREATE_SENTENCE_RE)].map((c) => c[1]);
  const root = path.resolve(repoRoot);
  const found = [];
  for (const raw of [...named, ...told]) {
    const token = String(raw).replace(/[`*]/g, '').trim().split(/\s+/)[0] || '';
    const file = token.replace(/^\.\//, '');
    if (!file || file.startsWith('/') || (!file.includes('/') && !told.includes(raw)) || !P2_SOURCE_RE.test(file)) continue;
    if (isTestFile(file) || found.includes(file)) continue;
    if (!fs.existsSync(path.join(root, file))) found.push(file);
  }
  return found;
}

// The plan with a P-2 answer added once, or the plan unchanged. Returns { text, added }.
// taskFiles: new modules the task names (see taskNamedNewModules); they count like modules named in the plan.
function ensureP2Line(planText, { repoRoot, knownIds, taskFiles = [] }) {
  if (!knownIds.includes('P-2')) return { text: planText, added: false };
  const parsed = parsePrinciplesSection(planText, knownIds);
  if (!parsed.found || parsed.principles.some((p) => p.id === 'P-2')) return { text: planText, added: false };
  const modules = plannedNewNonRustModules(planText, repoRoot);
  for (const f of taskFiles) if (!modules.includes(f)) modules.push(f);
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

// The P-4 line's form: one ';' part per failure state, each naming the event that catches it and the role it goes to.
const P4_FORMAT = 'P-4: <failure> -> caught by <event>, goes to <role>; <failure> -> caught by <event>, goes to <role>';
// One right P-4 line with two parts, for the prompt and the tests; checkP4 passes it.
const P4_EXAMPLE = 'P-4: a retry fails -> caught by the claim check, goes to the lane owner; a lock is held too long -> caught by the lock timeout, goes to the dev manager';
const P4_WRITING_RULES = `For the P-4 line: write one part per real failure and nothing else; leave out anything that is not a failure; put no ';' inside a part; when nothing new can fail, begin the line with exactly 'no new failure state:'. Right example: ${P4_EXAMPLE}`;

// { ok, reason }. No P-4 line, or 'no new failure state: <reason>', passes. Otherwise every ';' part needs text after 'caught by' and after 'goes to'.
function checkP4(planText) {
  const p4 = parsePrinciplesSection(planText).principles.find((p) => p.id === 'P-4');
  if (!p4 || /^no new failure state\s*:/i.test(p4.answer)) return { ok: true, reason: null };
  if (p4RefusedParts(p4.answer).length) return { ok: false, reason: P4_REASON };
  return { ok: true, reason: null };
}

// The parts of a P-4 answer that lack 'caught by <event>' or 'goes to <role>', word for word (trimmed).
function p4RefusedParts(answer) {
  const refused = [];
  for (const part of String(answer).split(';')) {
    if (!part.trim()) continue;
    const m = part.match(/caught by\s*(.*?)\s*goes to\s*(.*)$/i);
    if (!m || !m[1].replace(/[,\s]/g, '') || !m[2].trim()) refused.push(part.trim());
  }
  return refused;
}

// What a refused part lacks, as the send-back words it: 'caught by <event>', 'goes to <role>' or both. '' when neither.
function p4PartGap(part) {
  const caught = part.match(/caught by\s*(.*?)\s*(?:goes to|$)/i);
  const goes = part.match(/goes to\s*(.*)$/i);
  const gaps = [];
  if (!caught || !caught[1].replace(/[,\s]/g, '')) gaps.push("'caught by <event>'");
  if (!goes || !goes[1].trim()) gaps.push("'goes to <role>'");
  return gaps.join(' and ');
}

// The detail that names each refused P-4 part, quoted, with what it lacks. '' when none.
function p4RefusalDetail(refused) {
  if (!refused.length) return '';
  const named = refused.map((part) => {
    const gap = p4PartGap(part);
    return `"${part}" ${gap ? `lacks ${gap}` : 'is not in the form'}`;
  });
  return ` Refused ${refused.length > 1 ? 'parts' : 'part'}: ${named.join('; ')}.`;
}

// null, or { reason, detail } when the plan's Principles section is missing or its P-5 or P-4 answer fails.
// The P-5 check runs only when the loaded skill file has a P-5 entry.
// Every problem of the plan, as [{ reason, detail }]: the section check alone, or the P-5 and P-4 checks, each reported.
// [] when the plan passes.
function planProblems(planText, ids, parsed) {
  if (!parsed.found) return [{ reason: MISSING_REASON, detail: MISSING_REASON }];
  const problems = [];
  if (ids.includes('P-5')) {
    const p5 = parsed.principles.find((p) => p.id === 'P-5');
    const r = checkP5(detectInPlan(stripPrinciplesSection(planText)), p5 && p5.answer);
    if (!r.ok) problems.push({ reason: P5_REASON, detail: r.message });
  }
  if (ids.includes('P-4')) {
    const r4 = checkP4(planText);
    const p4 = parsed.principles.find((p) => p.id === 'P-4');
    if (!r4.ok) problems.push({ reason: P4_REASON, detail: `The P-4 line must name, for each failure state this change adds, the event that catches it and the role it goes to, in the form ${P4_FORMAT}, or 'P-4: no new failure state: <reason>' when nothing new can fail.${p4RefusalDetail(p4 ? p4RefusedParts(p4.answer) : [])}` });
  }
  return problems;
}

// One problem for all of a plan's problems: reasons and details joined, so one send-back names every one. null when none.
function combineProblems(problems) {
  if (!problems.length) return null;
  if (problems.length === 1) return problems[0];
  return { reason: problems.map((p) => p.reason).join('; '), detail: problems.map((p) => p.detail).join(' ') };
}

// null, or { reason, detail } when the plan's Principles section is missing or its P-5 or P-4 answer fails.
function planProblem(planText, ids, parsed) {
  return combineProblems(planProblems(planText, ids, parsed));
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
  if (!read) return { loaded: null, prompt: planPrompt };
  // An unreadable page is returned as loaded, so enforcePrinciples can hold the plan instead of passing it.
  if (!read.principles.length) return { loaded: read, prompt: planPrompt };
  return { loaded: read, prompt: `${planPrompt}\n\n${buildPrinciplesPromptBlock(read)}` };
}

// The task's own P-4 line: the first line of its rawText that starts with 'P-4:', when checkP4 passes it. Else null.
function taskP4Line(task) {
  const raw = String((task && task.promptContext && task.promptContext.rawText) || '');
  const line = raw.split('\n').map((l) => l.trim()).find((l) => /^P-4:/.test(l));
  if (!line) return null;
  const parsed = parsePrinciplesSection(`## Principles\n${line}`);
  if (!parsed.principles.some((p) => p.id === 'P-4') || !checkP4(`## Principles\n${line}`).ok) return null;
  return line;
}

// The plan with its P-4 line replaced by newLine, or null when the Principles section has no P-4 line.
function replaceP4Line(planText, newLine) {
  const lines = String(planText).split('\n');
  const range = sectionRange(lines);
  if (!range) return null;
  for (let i = range[0] + 1; i < range[1]; i += 1) {
    const line = lines[i].replace(/\*\*|`/g, '').replace(/^\s*[-*]\s+/, '').trim();
    if (/^P-4\s*:/.test(line)) {
      lines[i] = newLine;
      return lines.join('\n');
    }
  }
  return null;
}

// The gate on an accepted plan roll. `replan()` is the one send-back: it returns the second
// roll's { response, degenerate }. Stores task.plan.principles on success. After two misses it
// stamps task.needsClarification and returns { needsClarification: true }.
// task.principlesSendBack survives a killed worker, so a restart cannot grant a second send-back.
async function enforcePrinciples(task, { loaded, planText, replan, appendHistoryEvent, isThin = () => false, repoRoot }) {
  if (loaded.problem) {
    // The page could not be read, so the plan cannot be checked: hold it without a send-back.
    task.needsClarification = { reason: 'principles page unreadable', openQuestions: loaded.problem };
    appendHistoryEvent(task, 'needs-clarification', 'principles page unreadable');
    return { needsClarification: true };
  }
  const ids = loaded.principles.map((p) => p.id);
  let parsed = parsePrinciplesSection(planText, ids);
  let problem = combineProblems(planProblems(planText, ids, parsed));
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
      const candidateProblems = planProblems(candidate, ids, candidateParsed);
      // When only a bad P-4 line is left and the task's own P-4 line passes checkP4, that line replaces the plan's word for word.
      const taskLine = candidateProblems.length === 1 && candidateProblems[0].reason === P4_REASON ? taskP4Line(task) : null;
      const swapped = taskLine ? replaceP4Line(candidate, taskLine) : null;
      if (!candidateProblems.length) {
        parsed = candidateParsed;
        problem = null;
        replacement = candidate;
      } else if (swapped && !planProblems(swapped, ids, parsePrinciplesSection(swapped, ids)).length) {
        parsed = parsePrinciplesSection(swapped, ids);
        problem = null;
        replacement = swapped;
        appendHistoryEvent(task, 'advisory', "plan P-4 line replaced with the task text's P-4 line after the send-back");
      } else if (candidateParsed.found || problem.reason === MISSING_REASON) {
        problem = combineProblems(candidateProblems);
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
  const p2 = ensureP2Line(replacement || planText, { repoRoot, knownIds: ids, taskFiles: taskNamedNewModules(task, repoRoot) });
  if (p2.added) {
    replacement = p2.text;
    parsed = parsePrinciplesSection(replacement, ids);
    appendHistoryEvent(task, 'advisory', 'plan step added the P-2 line: the plan creates a new non-Rust module and did not cite P-2');
  }
  task.plan = { ...(task.plan || {}), principles: parsed.principles };
  return { needsClarification: false, replacement };
}

// The P- answers a person wrote in a request: a line that starts with P-n:, outside a code block, with a real answer (not a placeholder or 'n/a').
// Lines written after a HUMAN DESIGN DECISION heading come first, then lines of a chat's answer (ANSWER FROM A CHAT), then the request's own: a corrected line in an
// answer wins over the old one, the newest first, and a chat's never wins over a person's.
const NO_ANSWER_RE = /^P-\d+\s*:\s*(<[^>]*>|n\/?a|not applicable|todo|tbd)?[\s.]*$/i;
function requestLines(rawText) {
  const older = [];
  const decided = [];
  const chat = [];
  let fence = null;   // indent of the line that opened the code block; a deeper ``` inside it (a diff's context line) does not close it
  let into = older;
  for (const l of String(rawText || '').split('\n')) {
    // An answer is appended under this heading at column 0, which no diff line can start with: it is never inside a block left open above it.
    if (/^HUMAN DESIGN DECISION\b/.test(l)) { into = decided; fence = null; }
    else if (/^ANSWER FROM A CHAT \(/.test(l)) { into = chat; fence = null; }
    const mark = /^(\s*)```/.exec(l);
    if (fence !== null) { if (mark && mark[1].length <= fence) fence = null; continue; }
    if (mark) { fence = mark[1].length; continue; }
    if (/^P-\d+\s*:/.test(l) && !NO_ANSWER_RE.test(l)) into.push(l);
  }
  return [...decided.reverse(), ...chat.reverse(), ...older];
}

// The problem with the P-4 and P-5 lines a text already holds, as the plan check words it; a line it lacks is no problem. null when none.
function citedLineProblem(planText, ids) {
  const parsed = parsePrinciplesSection(planText, ids);
  const cited = new Set(parsed.principles.map((p) => p.id));
  const lineOf = { [P4_REASON]: 'P-4', [P5_REASON]: 'P-5' };
  return combineProblems(planProblems(planText, ids, parsed).filter((p) => cited.has(lineOf[p.reason])));
}

// The same for a request on its way into the queue, over its own lines.
function requestLineProblem(rawText, { repoRoot } = {}) {
  const lines = requestLines(rawText);
  if (!lines.length) return null;
  const read = readPrinciples({ repoRoot });
  if (!read || !read.principles.length) return null;
  return citedLineProblem(['## Principles', ...lines].join('\n'), read.principles.map((p) => p.id));
}

module.exports = {
  requestLines, citedLineProblem, requestLineProblem, MISSING_REASON, P4_REASON, P5_REASON, P4_EXAMPLE, checkP4, parsePrinciplesFile, readPrinciples, buildPrinciplesPromptBlock,
  parsePrinciplesSection, stripPrinciplesSection, ensureP2Line, withP2Line, plannedNewNonRustModules, preparePlanPrompt, sendBackPrompt, enforcePrinciples, passesGate, isTestFile, taskNamedNewModules,
};
