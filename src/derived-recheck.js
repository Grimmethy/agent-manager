'use strict';

// derived-recheck.js -- pure functions (no model call, no file access of their own) that ask ONE small question of the local model before a waiting
// derived_task finding is built: does the finding still hold in the code shown? Verdicts: STILL_TRUE, FIXED, NOT_A_TASK, CANNOT_TELL.
// STILL_TRUE and FIXED must carry one exact line of the shown code as proof; a proof that is not a whole line of the excerpt makes the verdict CANNOT_TELL.
// Anything the model cannot answer (no reply, unreadable reply, a rejected call) is CANNOT_TELL: the finding stays where it is and goes to the dev manager.
// Foundation only: nothing calls this yet. The next task (...1798584236196) is the caller; it passes readFile (origin/<main>) and ask (the local model).

const { citedPaths } = require('./derived-gate.js');

const VERDICTS = Object.freeze(['STILL_TRUE', 'FIXED', 'NOT_A_TASK', 'CANNOT_TELL']);
const NEEDS_PROOF = new Set(['STILL_TRUE', 'FIXED']);
const WINDOW_LINES = 15; // lines either side of the cited line or name
const RAW_CHARS = 600; // how much of the finding text goes into the prompt
const SKIP_NAMES = new Set(['the', 'and', 'for', 'if', 'while', 'return', 'function', 'require', 'catch', 'switch', 'const', 'let', 'var', 'new', 'await', 'async']);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function cannot(reason) { return { verdict: 'CANNOT_TELL', reason, proof: null }; }

function taskText(task) {
  const raw = (task && task.promptContext && typeof task.promptContext === 'object' && task.promptContext.rawText) || '';
  return `${(task && task.title) || ''}\n${String(raw)}`;
}

// The line number the finding names after the cited file (`src/x.js:93`), or null.
function lineCitedIn(task, file, count) {
  const text = taskText(task);
  const base = file.split('/').pop();
  for (const name of [file, base]) {
    const at = text.indexOf(name);
    if (at < 0) continue;
    const m = /^:(\d+)/.exec(text.slice(at + name.length));
    if (m && Number(m[1]) >= 1 && Number(m[1]) <= count) return Number(m[1]);
  }
  return null;
}

// The first line of the file that contains an identifier the finding names (in backticks, or called as name(...)), or null.
function nameLine(task, lines) {
  const text = taskText(task);
  const names = [];
  for (const m of text.matchAll(/`([A-Za-z_$][\w$.]*)`/g)) names.push(m[1]);
  for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) names.push(m[1]);
  for (const raw of names) {
    const name = raw.split('.').pop();
    if (name.length < 3 || SKIP_NAMES.has(name)) continue;
    const re = new RegExp('\\b' + escapeRe(name) + '\\b');
    const at = lines.findIndex((l) => re.test(l));
    if (at >= 0) return at + 1;
  }
  return null;
}

// The window of the cited file around the named line, or around the first named identifier. Null when the finding names neither a line nor an
// identifier found in the file, or no file at all: the top of the file is never a stand-in.
// Returns { file, from, to, text } with 1-based inclusive line numbers.
function excerptFor(task, readFile) {
  const files = citedPaths(task);
  if (!files.length || typeof readFile !== 'function') return null;
  const file = files[0];
  let source;
  try { source = readFile(file); } catch { return null; }
  if (typeof source !== 'string' || !source) return null;
  const lines = source.split('\n');
  const centre = lineCitedIn(task, file, lines.length) || nameLine(task, lines);
  if (!centre) return null;
  const from = Math.max(1, centre - WINDOW_LINES);
  const to = Math.min(lines.length, centre + WINDOW_LINES);
  return { file, from, to, text: lines.slice(from - 1, to).join('\n') };
}

function buildRecheckPrompt(task, excerpt) {
  const title = String((task && task.title) || '').trim();
  const raw = String((task && task.promptContext && task.promptContext.rawText) || '').trim().slice(0, RAW_CHARS);
  return [
    'You check whether a code finding still holds in the code shown below.',
    'Question: does this finding still hold in the code shown?',
    'Answer with exactly one of: STILL_TRUE, FIXED, NOT_A_TASK, CANNOT_TELL.',
    'STILL_TRUE: the problem is still in the code shown. FIXED: the code shown already does what the finding asks.',
    'NOT_A_TASK: the finding is a remark with nothing to change. CANNOT_TELL: the code shown is not enough to decide.',
    'For STILL_TRUE or FIXED, copy one exact line of the code shown as proof.',
    'Reply in this form:',
    'VERDICT: <answer>',
    'PROOF: <one exact line copied from the code, only for STILL_TRUE or FIXED>',
    '',
    `Finding: ${title}`,
    raw ? `Details: ${raw}` : '',
    '',
    `Code (${excerpt.file}, lines ${excerpt.from}-${excerpt.to}):`,
    excerpt.text,
  ].filter((l) => l !== '' || true).join('\n');
}

// Reads the model's reply. Returns { verdict, reason, proof }. A proof that is not a whole line of the excerpt (after trimming) is CANNOT_TELL.
function parseRecheck(reply, excerpt) {
  if (typeof reply !== 'string' || !reply.trim()) return cannot('the model gave no answer');
  if (!excerpt || typeof excerpt.text !== 'string') return cannot('no excerpt to check the answer against');
  const v = /VERDICT:\s*([A-Z_]+)/.exec(reply);
  const verdict = v && VERDICTS.includes(v[1]) ? v[1] : null;
  if (!verdict) return cannot('the answer named no known verdict');
  if (verdict === 'CANNOT_TELL') return { verdict, reason: 'the model could not tell', proof: null };
  if (verdict === 'NOT_A_TASK') return { verdict, reason: 'a remark with nothing to change', proof: null };
  if (!NEEDS_PROOF.has(verdict)) return cannot('the verdict is not one of the four answers');
  const p = /PROOF:[ \t]*(.*)/.exec(reply);
  const proof = p ? p[1].trim().replace(/^`+|`+$/g, '').trim() : '';
  if (!proof) return cannot(`${verdict} with no proof line`);
  const shown = excerpt.text.split('\n').map((l) => l.trim());
  if (!shown.includes(proof)) return cannot('the proof line is not a whole line of the code shown');
  return { verdict, reason: `${verdict}: proof line found in the code shown`, proof };
}

// Full check for one finding. ask(prompt) may return a string or a promise of one. No cited file, line or name: CANNOT_TELL, and the model is not asked.
async function recheckFinding(task, { readFile, ask } = {}) {
  const excerpt = excerptFor(task, readFile);
  if (!excerpt) return { ...cannot('no cited file, line or name is in the code shown, so there is nothing to check'), excerpt: null };
  let reply;
  try {
    reply = await ask(buildRecheckPrompt(task, excerpt));
  } catch {
    return { ...cannot('the model call failed'), excerpt };
  }
  return { ...parseRecheck(reply, excerpt), excerpt };
}

module.exports = { VERDICTS, excerptFor, buildRecheckPrompt, parseRecheck, recheckFinding };
