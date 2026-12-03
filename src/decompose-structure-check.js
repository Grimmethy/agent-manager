'use strict';

// Deterministic structure gate for RESOLUTION: decompose drafts (no LLM call).
// A decompose answer is only useful if it carries a JSON array of sub-tasks, each an
// object with a non-empty string `title` and `rawText`. A prose-only or malformed draft
// is a checkable structural defect, so it is rejected here, before any review vote
// round is spent on it. Wired from src/local-draft.js at the implement-pass gate; a
// blocked verdict routes into the same blockedStage:'review' path as the size gate.
//
// Kill switch: AGENT_MANAGER_DECOMPOSE_STRUCTURE_CHECK=false.
//
// HUB PIECE RULE (feature 'a-piece-whose-work-already-exists-is-closed-and-a-hub-piece-is-never-split-into-a-hub-again', FF-2): a task that is itself a piece of
// a hub (hubIdForTask: parentHub, or promptContext.decomposedFrom) is never accepted as a decomposition. On 2026-11-30 and 2026-12-01 lanes split such pieces
// into nested hubs three levels deep (HUB1021 -> HUB1022 -> HUB1023; HUB0994-02 -> HUB1039), each level rebuilding a module the first had already built. The draft
// is bounced here with a plain reason, before a review vote is spent, and goes through the normal reject-retry loop (the retry sees the reason).
// Kill switch for this rule alone: AGENT_MANAGER_HUB_PIECE_NO_SPLIT=false.
// Not in this file (left to the review and apply stages of the same feature): refusing the same thing at review and at apply.

const { hubIdForTask } = require('./hub-priority.js');
const { checkPieceContract } = require('./piece-contract-check.js');

const HUB_PIECE_PREFIX = 'A piece of a hub is never split into a hub of its own.';
const REQUIRED_PREFIX = 'Missing required sub-task JSON array of {title, rawText} objects for resolution=decompose.';
const DECOMPOSE_RE = /RESOLUTION:\s*decompose\b/i;
const MAX_PARSE_ATTEMPTS = 400;

function isEnabled() {
  return process.env.AGENT_MANAGER_DECOMPOSE_STRUCTURE_CHECK !== 'false';
}

function hubPieceRuleEnabled() {
  return process.env.AGENT_MANAGER_HUB_PIECE_NO_SPLIT !== 'false';
}

// PIECE CONTRACT CHECK (feature 'a piece whose text contradicts itself is stopped before a lane drafts it', HUB1091-03): each proposed sub-task's rawText goes through
// checkPieceContract (src/piece-contract-check.js). AGENT_MANAGER_PIECE_CONTRACT_CHECK = report (default: the finding is returned as an advisory and the draft passes) |
// refuse (the draft is bounced with both quoted sentences) | off. REPORT is the default on purpose: measured on the live queue, the check flags 8 of 1,143 contract pieces
// and most of the 7 beyond the real case look like false positives, so refusing is the owner's switch.
function pieceContractMode() {
  const v = String(process.env.AGENT_MANAGER_PIECE_CONTRACT_CHECK || 'report').trim().toLowerCase();
  return v === 'off' || v === 'refuse' ? v : 'report';
}

function pieceContractFindings(arr) {
  const out = [];
  arr.forEach((piece, i) => {
    let found = null;
    try { found = checkPieceContract(piece && piece.rawText); } catch { found = null; }   // a throwing check never blocks a draft
    if (found) out.push({ index: i, title: String((piece && piece.title) || '').slice(0, 80), quotes: found.quotes });
  });
  return out;
}

function clip(s, n) {
  const str = String(s || '');
  return str.length > n ? `${str.slice(0, n)}\n...[truncated]` : str;
}

// A task already stamped with a non-decompose resolution is not a decompose draft, even if
// its prose quotes the word. Otherwise the draft's own RESOLUTION line decides.
function isDecompose(task, text) {
  if (task && task.adhocResolution && task.adhocResolution !== 'decompose') return false;
  if (task && task.adhocResolution === 'decompose') return true;
  return DECOMPOSE_RE.test(text);
}

function tryParseArray(s) {
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v : undefined;
  } catch (e) {
    return undefined;
  }
}

// The first fenced ```json block that parses to an array, else the longest bracketed span
// that parses to an array. Returns undefined when neither exists. Bounded attempt count so
// a pathological draft cannot stall the pass.
function parseSubTaskArray(text) {
  const fence = /```json\s*([\s\S]*?)```/gi;
  let m;
  while ((m = fence.exec(text))) {
    const v = tryParseArray(m[1].trim());
    if (v !== undefined) return v;
  }
  let attempts = 0;
  for (let i = text.indexOf('['); i !== -1; i = text.indexOf('[', i + 1)) {
    for (let j = text.lastIndexOf(']'); j > i; j = text.lastIndexOf(']', j - 1)) {
      if (++attempts > MAX_PARSE_ATTEMPTS) return undefined;
      const v = tryParseArray(text.slice(i, j + 1));
      if (v !== undefined) return v;
    }
  }
  return undefined;
}

// Returns a human-readable problem string, or null when every element is a valid sub-task.
function invalidElementProblem(arr) {
  if (!arr.length) return 'the array is empty';
  for (let i = 0; i < arr.length; i++) {
    const el = arr[i];
    if (!el || typeof el !== 'object' || Array.isArray(el)) return `element ${i} is not an object`;
    if (typeof el.title !== 'string' || !el.title.trim()) return `element ${i} has no non-empty string "title"`;
    if (typeof el.rawText !== 'string' || !el.rawText.trim()) return `element ${i} has no non-empty string "rawText"`;
  }
  return null;
}

// null = pass (or not applicable). { verdict:'blocked', reason, excerpt } = structural defect.
function runDecomposeStructureCheck(task, implementResponse) {
  if (!isEnabled()) return null;
  const text = String(implementResponse || '');
  if (!isDecompose(task, text)) return null;
  const excerpt = clip(text, 400);
  const hubId = hubPieceRuleEnabled() ? hubIdForTask(task) : null;
  if (hubId) {
    return {
      verdict: 'blocked',
      reason: `${HUB_PIECE_PREFIX} This task is a piece of hub ${hubId}. Build it as ONE change: pick the smallest change that does what the piece says and implement it. If the file the piece says to create is already on the base branch, answer RESOLUTION: no-changes-needed and name the file.`,
      excerpt,
    };
  }
  const arr = parseSubTaskArray(text);
  if (arr === undefined) {
    return { verdict: 'blocked', reason: `${REQUIRED_PREFIX} No parseable JSON array was found in the draft.`, excerpt };
  }
  const problem = invalidElementProblem(arr);
  if (problem) {
    return { verdict: 'blocked', reason: `${REQUIRED_PREFIX} Invalid array: ${problem}.`, excerpt };
  }
  const mode = pieceContractMode();
  if (mode !== 'off') {
    const findings = pieceContractFindings(arr);
    if (findings.length) {
      const f = findings[0];
      const detail = `piece ${f.index + 1} "${f.title}": contract says "${clip(f.quotes[0], 160)}" but the instruction says "${clip(f.quotes[1], 160)}" (names a value no contract signature carries)`;
      if (mode === 'refuse') {
        return { verdict: 'blocked', reason: `A piece's text contradicts its own contract: ${detail}. Rewrite the piece so the instruction and the contract agree.`, excerpt };
      }
      return { verdict: 'pass', advisories: [`piece-contract check (report mode, nothing refused): ${detail}${findings.length > 1 ? `; ${findings.length - 1} more piece(s) flagged` : ''}`], excerpt };
    }
  }
  return null;
}

module.exports = { runDecomposeStructureCheck, parseSubTaskArray, invalidElementProblem, REQUIRED_PREFIX, HUB_PIECE_PREFIX };
