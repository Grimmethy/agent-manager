'use strict';

// How the pieces of a split are linked (owner 2026-12-13: a split is a chain of separate tasks, not a hub on one shared branch).
// Each step has its own branch and depends on the step before it, so it is claimed only after that step is merged into main. A shared
// branch is kept only when the task being split is itself a piece of a hub that already has one: open hubs finish as they were built.

// Every step is told this, the first one too: the step that changes shared code is often step 1.
const KEEP_CALLERS = 'An existing function keeps its arguments and behaviour until the step that changes its callers.';

function stepNote(step, total) {
  return `\n\nStep ${step} of ${total} of a chain. This step is merged into main on its own before the next one starts, so main must work with this step and the ones before it only: add the new thing first, move callers to it, remove the old thing last. ${KEEP_CALLERS}`;
}

// Step 1 waits for nothing and so had no note (2026-12-29: a first step changed how a shared function behaved while its caller moved only in step 2).
// Worded so that it is NOT a `Step N of M of a chain` note: that one exempts a step from the review's no-caller rule (review-advisory-checks.js).
function firstStepNote(total) {
  return `\n\nThis is the first step in a chain of ${total}. It is merged into main on its own before the later ones start, so main must work with this step alone. ${KEEP_CALLERS}`;
}

// A step that waits for nothing gets no chain note, so the no-caller check refused its correct build although a later step uses the new file.
// Returns the line that says so, or null. It exempts the step from that check, so it is written only when every code file the step declares is new
// (exists() says no) and is used by a LATER step that changes other code. text: this step's own words. later: [{ text, files }], the text without the tests folded into it.
const GENERIC = new Set(['index', 'main', 'mod', 'lib', 'init', '__init__', '__main__']);
// Sentences that name a file without using it.
const NOT_A_USE = /\b(?:do not|don['’]t|never|without)\b|\bunchanged\b|\bsame \w+ as\b|\bin the style of\b/i;

// Does the text name the file, by path, by name, or by a stem with a _ or a -? A name written with another folder in front is another file.
function namesFile(text, file) {
  const base = file.split('/').pop();
  const stem = base.replace(/\.[^.]+$/, '');
  for (const sentence of text.split(/\n|[.;!?]\s/)) {
    if (NOT_A_USE.test(sentence)) continue;
    for (const raw of sentence.match(/[\w+./-]+/g) || []) {
      const word = raw.replace(/^\.\//, '').replace(/[./-]+$/, '');
      if (word === file || (word.includes('/') && word.endsWith(`/${base}`) && file.endsWith(`/${word}`))) return true;
      if (!GENERIC.has(stem) && (word === base || (/[_-]/.test(stem) && word === stem))) return true;
    }
  }
  return false;
}

const CODE_PATH = /[\w./-]+\.(?:cjs|mjs|js|ts|py|sh|rs|gd|cs)\b/g;

// The names a step declares for one of its new files, so a later step that names only the function still counts. Read from sentences that name that
// code file and no other one: `name(..) in|to <file>`, `<file>: name(`, `name(..) -> ..` and `exports name`. Only a camelCase or _ name counts.
function namesDeclared(text, file) {
  const names = new Set();
  const own = (p) => p === file || file.endsWith(`/${p}`);
  const path = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const forms = [
    new RegExp(`(\\w+)\\s*\\([^()\\n]*\\)\\s+(?:in|to)\\s+\\W?${path}`, 'g'),
    new RegExp(`${path}\\W?:\\s*(\\w+)\\s*\\(`, 'g'),
    /(\w+)\s*\([^()\n]*\)\s*->/g,
    /\bexport(?:s|ing)\s+(?:(?:a|an|the)\s+)?(?:(?:pure\s+)?function\s+)?(\w+)/g,
  ];
  for (const sentence of String(text || '').split(/\n|[.;!?]\s/)) {
    const paths = sentence.match(CODE_PATH) || [];
    if (!paths.length || !paths.every(own)) continue;
    for (const form of forms) for (const m of sentence.matchAll(form)) if (/_|[a-z0-9][A-Z]/.test(m[1])) names.add(m[1]);
  }
  return [...names];
}

// Does a sentence of the text, outside the ones that only mention it, carry this name as a whole word?
function namesSymbol(text, name) {
  const word = new RegExp(`\\b${name}\\b`);
  return text.split(/\n|[.;!?]\s/).some((sentence) => !NOT_A_USE.test(sentence) && word.test(sentence));
}

// The numbers (1-based) of the later steps that use what this step adds: for each of its code files, the first later step that changes other code and
// names the file or a name the step declares for it. Empty when any file has no such step. chain: every step as { text, files }, in order.
function findChainCallers(stepIndex, chain) {
  const { isTestPath } = require('./review-inert');
  const isCode = (f) => !isTestPath(f) && !/\.md$/i.test(f);
  const step = chain[stepIndex] || {};
  const code = (step.files || []).filter(isCode);
  // A shared contract names every file in every step, so it does not count as a use.
  const later = chain.slice(stepIndex + 1).map((s) => ({ text: String(s.text || '').replace(/shared contract[\s\S]*?(\n\s*\n|$)/gi, ''), files: (s.files || []).filter(isCode) }));
  const users = code.map((f) => {
    const names = namesDeclared(step.text, f);
    return later.findIndex((s) => s.files.some((x) => !code.includes(x)) && (namesFile(s.text, f) || names.some((n) => namesSymbol(s.text, n))));
  });
  if (users.some((u) => u < 0)) return [];
  return [...new Set(users.map((u) => stepIndex + 2 + u))].sort((x, y) => x - y);
}

function noCallerYetLine({ step, steps, files, text, later, exists = () => false }) {
  const { isTestPath } = require('./review-inert');
  const code = (files || []).filter((f) => !isTestPath(f) && !/\.md$/i.test(f));
  if (!code.length || code.some((f) => exists(f))) return null;
  const chain = [...Array(step - 1).fill({}), { text, files }, ...(later || [])];
  const [first] = findChainCallers(step - 1, chain);
  if (!first) return null;
  return `\n\nStep ${first} of ${steps} names ${code.join(', ')} and comes after this one, so this step has no caller yet, inert until step ${first}.`;
}

// The files of a piece: its declared list, else its `Files:` line without the remarks in brackets.
function filesOfPiece(declared, text) {
  if (declared && declared.length) return declared;
  const m = /^Files:(.*)$/im.exec(String(text || ''));
  return m ? m[1].replace(/\([^)]*\)/g, '').split(',').map((f) => f.trim()).filter(Boolean) : [];
}

// Puts `line` before a closing `Files:` line, which stays last.
function addBeforeFiles(text, line) {
  return text.replace(/(\nFiles:[^\n]*)?\s*$/i, (_, files) => line + (files || ''));
}

// Reads a `Step N of M` note from a piece's text: {n, m}, or null when the text carries none.
function parseStepNote(text) {
  const m = /Step (\d+) of (\d+)/.exec(String(text || ''));
  return m ? { n: Number(m[1]), m: Number(m[2]) } : null;
}

// Links one piece record. `prevId` is the step before it (null for the first). Returns true when the piece is a separate step.
function linkPiece(record, { nested, branch, seq, total, step, steps, prevId }) {
  if (prevId) record.dependsOn = [prevId];
  if (nested) {
    record.stacked = { branch, seq, total };
    return false;
  }
  // Before a closing `Files:` line, which stays the last line of the step's text.
  const note = parseStepNote(record.promptContext.rawText);
  if (note && note.n > 1 && !prevId) throw new Error(`linkPiece: step ${note.n} of ${note.m} has no previous step to link to (prevId is ${prevId})`);
  if (!prevId) {
    // No earlier step: the first step gets its own note, another step that waits on nothing is left untouched.
    if (step === 1 && steps > 1) record.promptContext.rawText = record.promptContext.rawText.replace(/(\nFiles:[^\n]*)?\s*$/i, (_, files) => firstStepNote(steps) + (files || ''));
    return true;
  }
  record.promptContext.rawText = record.promptContext.rawText.replace(/(\nFiles:[^\n]*)?\s*$/i, (_, files) => stepNote(step, steps) + (files || ''));
  return true;
}

// The record of a split task whose steps are separate: the coordinator counts a step only once it is merged (`decomposeHub`).
function markSeparate(parentTask) {
  if (parentTask) parentTask.decomposeHub = true;
}

// A split leaves no hub at all (owner 2026-12-13, "every hub counts"): the earlier steps are filed as ordinary tasks and the split task's own
// record becomes the last step, so whoever follows that id keeps following it, and it is merged only when the whole chain is. That holds for a
// request and for a step or piece that is split again. The exceptions already belong to a hub: a piece on a hub's shared branch, a record that
// is itself a hub, and a file-decompose parent (`mode`).
function cutsIntoChain(task) {
  return !!task && !task.stacked && !task.decomposeHub && !task.mode;
}

// The fields of the request's record that outlive the cut. Everything a draft or a review wrote is dropped: the last step is drafted fresh.
const KEPT = ['id', 'domain', 'source', 'title', 'promptContext', 'history', 'premiumPriority', 'featureSlug', 'humanQueued', 'createdAt', 'autoDecomposeCount'];

// Turns the request's record into the last step. `piece` is the record queueSubTasks wrote for that step.
// `waitIds` are the siblings it waits for: all of them, unless the caller names the ones that end in a merge.
function becomeLastStep(task, piece, siblingIds = [], waitIds = siblingIds) {
  // The whole-feature criteria the request carried are kept aside for the record; the step gets only its own.
  const oldCriteria = task.acceptanceCriteria;
  const oldPromptCriteria = task.promptContext && task.promptContext.acceptanceCriteria;
  for (const key of Object.keys(task)) if (!KEPT.includes(key)) delete task[key];
  const replaced = oldCriteria || oldPromptCriteria;
  if (replaced) task.acceptanceCriteriaReplaced = replaced;
  const ownCriteria = piece.promptContext.acceptanceCriteria;
  const siblings = siblingIds.length ? siblingIds.join(', ') : 'none named';
  // With no sibling to link to, the step note must not reach the task: strip it from the piece text.
  const pieceText = siblingIds.length ? piece.promptContext.rawText : piece.promptContext.rawText.replace(/\n\nStep \d+ of \d+ of a chain\.[^\n]*/, '');
  const gap = ownCriteria ? '' : '\n\nPlan gap: the plan gives this step no acceptance lines of its own; judge it against its Files line and its own text.';
  task.promptContext = {
    ...task.promptContext,
    // Before a closing `Files:` line, which stays the last line of the step's text.
    rawText: pieceText.replace(/(\nFiles:[^\n]*)?\s*$/i, (_, files) => `\n\nOut of scope for this step (its sibling steps are separate tasks and stay out of this one): ${siblings}.${gap}${piece.dependsOn ? '\n\nThe earlier steps of this chain are already merged; do what is left of it.' : '\n\nThe whole request this chain delivers, for context only.'}\n\nIn this chain, every file the earlier steps added has a caller after this step.${files || ''}`),
    acceptanceCriteria: ownCriteria || [],
  };
  // The last step ends the request: it waits for every other step, not only for the ones its own plan names (a folded-in tests piece loses its waits).
  const waits = [...new Set([...waitIds, ...(piece.dependsOn || [])])];
  if (waits.length) task.dependsOn = waits;
  task.acceptanceCriteria = piece.acceptanceCriteria || [];
  if (piece.prerequisiteHubs) task.prerequisiteHubs = piece.prerequisiteHubs;
  if (piece.autoDecomposeCount) task.autoDecomposeCount = piece.autoDecomposeCount; // one level deeper, so re-splits stay bounded
  task.rescopedFromDecompose = true; // not size-checked again (lib/task-leaf.js)
}

// Why a cut must not become a chain, or null when it is whole: `refused` = the pieces that were not filed, `texts` = the text of each filed step.
// A file on the request's Files line that is not a test must be named by a step; a chain has at least two steps.
function cutLoses(requestText, texts, refused = []) {
  if (refused.length) return `${refused.length} step(s) could not be filed: ${refused.map((r) => r.title || r.reason || 'refused').join('; ')}`;
  const files = [...String(requestText || '').matchAll(/^Files:([^\n]*)/gim)].flatMap((m) => m[1].match(/[\w./-]+\/[\w.-]+\.\w+|[\w-]+\.(?:js|py|sh|html|css|json|md)\b/g) || []);
  const isTest = (f) => /(^|\/)tests?\/|\.test\.|(^|\/)test_[^/]*$/.test(f);
  const missing = [...new Set(files)].filter((f) => !isTest(f) && !texts.some((x) => String(x || '').includes(f)));
  if (missing.length) return `no step names ${missing.join(', ')}`;
  return texts.length < 2 ? 'only one step is left' : null;
}

// Puts a request whose cut was withdrawn back as one task: its own words, lines and waits stay, what the draft and the review wrote goes.
function keepWhole(task) {
  const keep = [...KEPT, 'acceptanceCriteria', 'dependsOn', 'prerequisiteHubs', 'kind', 'blocks', 'severity'];
  for (const key of Object.keys(task)) if (!keep.includes(key)) delete task[key];
  task.rescopedFromDecompose = true; // not size-checked again (lib/task-leaf.js)
}

// A piece that changes existing code is never dropped. A piece that adds one plain function to a repo file, by name and path, is checked against main.
const CHANGE_VERB = /\b(?:change|extend|fix|rename)\b/i;
const BUILD_CALL = /\b(?:add|create|export)\s+(?:a\s+|an\s+|the\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\([^)\n]*\)[^\n]*?\b(?:in|to)\s+([\w./-]+\.\w+)/i;

// The build a piece asks for, as {name, file}, or null when the piece changes code or names no plain build.
function buildOfPiece(text) {
  const t = String(text || '');
  if (CHANGE_VERB.test(t)) return null;
  const m = BUILD_CALL.exec(t);
  return m ? { name: m[1], file: m[2] } : null;
}

// Does the base file text export `name`, by module.exports = { name } or by exports.name?
function exportsName(baseText, name) {
  for (const m of baseText.matchAll(/\bexports\.([A-Za-z_][A-Za-z0-9_]*)/g)) if (m[1] === name) return true;
  const obj = /module\.exports\s*=\s*\{([\s\S]*?)\}/.exec(baseText);
  return !!obj && obj[1].split(',').some((s) => s.trim().split(/[:\s]/)[0] === name);
}

// The line the split shows for a piece whose function is already on main.
function alreadyOnMainLine({ name, file }) {
  return `ALREADY ON MAIN, do not build again: ${name} in ${file}`;
}

// Sorts pieces into those still to build (`kept`) and those whose function is already on main (`dropped`). Each target file is read from
// the base branch through `readBaseFile(path)`, which returns its text or throws. A piece whose file cannot be read is kept and recorded in `readFailures`.
function findAlreadyOnBase(subTasks, readBaseFile) {
  const kept = [];
  const dropped = [];
  const readFailures = [];
  for (const piece of subTasks || []) {
    const text = typeof piece === 'string' ? piece : (piece && piece.promptContext ? piece.promptContext.rawText : piece && piece.rawText);
    const build = buildOfPiece(text);
    if (!build) { kept.push(piece); continue; }
    let baseText;
    try {
      baseText = String(readBaseFile(build.file) || '');
    } catch (err) {
      readFailures.push({ name: build.name, file: build.file });
      kept.push(piece);
      continue;
    }
    if (exportsName(baseText, build.name)) dropped.push({ name: build.name, file: build.file });
    else kept.push(piece);
  }
  return { kept, dropped, readFailures };
}

module.exports = { cutLoses, keepWhole, becomeLastStep, cutsIntoChain, linkPiece, markSeparate, stepNote, noCallerYetLine, findChainCallers, filesOfPiece, addBeforeFiles, findAlreadyOnBase, alreadyOnMainLine };
