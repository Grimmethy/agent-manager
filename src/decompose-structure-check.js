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

const { requiredNames, coverageGaps, missingCriterionGaps } = require('./decompose-coverage-check.js');
const { hubIdForTask } = require('./hub-priority.js');
const { checkPieceContract } = require('./piece-contract-check.js');
const { withContractNames } = require('./decompose-contract-names.js');
const { readResolution } = require('./agentic-draft-common.js');

const HUB_PIECE_PREFIX = 'A piece of a hub is never split into a hub of its own.';
const REQUIRED_PREFIX = 'Missing required sub-task JSON array of {title, rawText} objects for resolution=decompose.';
const MAX_PARSE_ATTEMPTS = 400;

// Language / cross-repo validation for decompose pieces.
//
// A proposed piece's Files: must use an extension the target repo actually
// has (language.extensions), must live under a top-level folder the target
// repo uses for source (language.folders), and must not cite paths that
// belong to another repo (cross-repo references). Rejection happens before
// the hub is created so a wrong-language split never lands in the queue.
const CROSS_REPO_PREFIX = 'A piece may not cite files from another repo as its own targets.';
const WRONG_LANGUAGE_PREFIX = 'Piece proposes files in a language or folder the target repo does not use.';

// Pull file paths out of a piece's rawText. Looks for:
//  - "Files:" / "Files:" block (markdown list or inline comma-separated)
//  - "Files:" followed by a fenced ``` block with paths
//  - Common patterns like "create:", "build:", "implement:" followed by file paths
// Returns an array of path strings (may be empty).
function extractPieceFiles(rawText) {
  if (typeof rawText !== 'string') return [];
  const lines = rawText.split('\n');
  const files = [];
  let inFence = false;
  let expectFiles = false;

  for (const line of lines) {
    const trimmed = line.trim();

    // Inside a fenced block that follows a header.
    if (inFence) {
      if (trimmed.startsWith('```')) {
        inFence = false;
        continue;
      }
      const p = trimmed.replace(/^[-*]\s+/, '').replace(/^\d+\.\s+/, '').trim();
      if (p && !p.startsWith('```')) files.push(p);
      continue;
    }

    // Detect a header that introduces file paths (e.g. "Files:", "Build these files:", "Create:").
    const fileHeaderMatch = trimmed.match(/^(files?|create|build|implement|add|write)\b.*[:\-]?\s*$/i);
    if (fileHeaderMatch) {
      expectFiles = true;
      inFence = true;
      continue;
    }

    // Inline "Files: path1, path2" or similar.
    const inlineMatch = trimmed.match(/^(files?|create|build|implement|add|write)\b.*[:\-]\s*(.+)$/i);
    if (inlineMatch) {
      const rest = inlineMatch[2].trim();
      // Split on commas or whitespace, filter empty.
      for (const token of rest.split(/[\s,]+/)) {
        const t = token.trim();
        if (t && !t.startsWith('```') && t.includes('.')) files.push(t);
      }
      expectFiles = false;
      continue;
    }

    // If we're expecting files (after a header), look for paths in the line.
    if (expectFiles) {
      // Match lines that look like file paths (contain a dot and/or slash).
      const pathMatch = trimmed.match(/^[-*]?\s*(.+?\.[a-zA-Z0-9]+(?:\/[^\s,]+)*)/);
      if (pathMatch) {
        const p = pathMatch[1].trim();
        if (p && !p.startsWith('```')) files.push(p);
      }
    }
  }
  return files;
}

// Does a proposed file path reference another repo?
// Heuristic: a path that starts with a known repo name followed by `/` and
// the repo name is not the target repo's name. We compare against
// `crossRepoNames` (a list of repo names this decompose should NOT touch).
function isCrossRepoFile(filePath, crossRepoNames, targetRepoName) {
  if (!filePath || typeof filePath !== 'string') return false;
  const parts = filePath.split('/');
  if (parts.length < 2) return false;
  const top = parts[0];
  // If the top-level dir is a known cross-repo name and not the target repo, flag it.
  if (crossRepoNames.includes(top) && top !== targetRepoName) return true;
  // Also flag absolute-style references (e.g. `/src/local-client.js`).
  if (filePath.startsWith('/') && crossRepoNames.some((n) => filePath.includes(`/${n}/`) || filePath.endsWith(`/${n}`))) return true;
  return false;
}

// Validate a single piece's files against the repo profile.
// Returns null if valid, or a { verdict, reason } object describing the failure.
function validatePieceFiles(piece, repoProfile, { crossRepoNames = [], targetRepoName = '' } = {}) {
  const files = extractPieceFiles(piece && piece.rawText);
  if (!files.length) return null; // no Files: block → not actionable

  const exts = repoProfile && repoProfile.language ? repoProfile.language.extensions : [];
  const folders = repoProfile && repoProfile.language ? repoProfile.language.folders : [];

  for (const f of files) {
    // 1. Cross-repo check first (most specific failure).
    if (isCrossRepoFile(f, crossRepoNames, targetRepoName)) {
      return {
        verdict: 'blocked',
        reason: `${CROSS_REPO_PREFIX} "${f}" references another repo.`,
      };
    }

    // 2. Extension check.
    const dotIdx = f.lastIndexOf('.');
    const ext = dotIdx === -1 ? '' : f.slice(dotIdx + 1).toLowerCase();
    if (ext && !exts.includes(ext)) {
      return {
        verdict: 'blocked',
        reason: `${WRONG_LANGUAGE_PREFIX} Extension ".${ext}" is not used by the target repo (known: ${exts.join(', ') || '(none)'}).`,
      };
    }

    // 3. Folder check: file path must live under one of the repo's source folders.
    // language.folders contains the actual subdirectories with source files (e.g.
    // "tools/grillbot/" not just "tools/"), so we check if the file's directory
    // prefix starts with any of them.
    const fileDir = f.includes('/') ? f.slice(0, f.lastIndexOf('/') + 1) : '';
    if (fileDir && !folders.some((sf) => fileDir.startsWith(sf))) {
      return {
        verdict: 'blocked',
        reason: `${WRONG_LANGUAGE_PREFIX} File "${f}" is not under any source folder of the target repo (known: ${folders.length ? folders.join(', ') : '(none)'}).`,
      };
    }
  }
  return null;
}

// Run language/repo validation on every piece in a decompose draft.
// Returns null if all pieces pass, or the first failure found.
function runLanguageCheck(task, implementResponse, repoProfile, { crossRepoNames = [], targetRepoName = '' } = {}) {
  if (!repoProfile || !repoProfile.language) return null;
  const text = String(implementResponse || '');
  const res = readResolution(text);
  if (!res || res.verdict !== 'decompose') return null;

  const arr = parseSubTaskArray(res.tail);
  if (!Array.isArray(arr) || !arr.length) return null;

  for (let i = 0; i < arr.length; i++) {
    const piece = arr[i];
    const result = validatePieceFiles(piece, repoProfile, { crossRepoNames, targetRepoName });
    if (result) {
      return {
        ...result,
        pieceIndex: i,
        excerpt: String((piece && piece.title) || '').slice(0, 80),
      };
    }
  }
  return null;
}

module.exports = {
  runDecomposeStructureCheck,
  parseSubTaskArray,
  invalidElementProblem,
  REQUIRED_PREFIX,
  HUB_PIECE_PREFIX,
  CROSS_REPO_PREFIX,
  WRONG_LANGUAGE_PREFIX,
  extractPieceFiles,
  isCrossRepoFile,
  validatePieceFiles,
  runLanguageCheck,
  checkPieceCoverage,
};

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
  const res = readResolution(text);
  return Boolean(res) && res.verdict === 'decompose';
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

// DECOMPOSITION COVERAGE (chain step 2): a pure check that returns a string[] of gaps. Each gap is one line the gate will quote back to the draft.
// Includes (a) missingCriterionGaps from the coverage module (one per numbered criterion no piece names) and (b) a code-only gap when no piece
// lists any file the task would change in code. Returns an empty array on pass.
function checkPieceCoverage(taskText, pieces) {
  const gaps = missingCriterionGaps(taskText, pieces);
  const list = Array.isArray(pieces) ? pieces.filter((p) => p && typeof p === 'object') : [];
  if (list.length && !list.some((p) => extractPieceFiles(p.rawText).length)) {
    gaps.push('no piece changes code');
  }
  return gaps;
}

// DECOMPOSITION COVERAGE (chain step 1): a pure check, called by runDecomposeStructureCheck before pieces are filed.
// Numbered items are the task's lines matching /^\s*\d+[.)]\s+/, counted 1.. in order. A piece covers item n when its `covers`
// array names n as a number or digit string (the same 1-based convention as split-covers.js). Checks run in this fixed order:
// (1) every numbered item must be covered; (2) every failure state and the live check named by the request must be named in some piece's rawText; (3) not every piece may say /do not edit/i. Returns null on pass.
const NUMBERED_LINE_RE = /^\s*\d+[.)]\s+/;
function checkDecompositionCoverage(taskText, pieces) {
  // Only a split draft has pieces. A list with no rawText anywhere (the "tags" array of a sort answer, say) is not one, so there is nothing to cover.
  if (Array.isArray(pieces) && !pieces.some((p) => p && typeof p.rawText === 'string')) return null;
  const items = String(taskText || '').split('\n').filter((l) => NUMBERED_LINE_RE.test(l)).map((l) => l.replace(NUMBERED_LINE_RE, '').trim());
  const list = Array.isArray(pieces) ? pieces.filter((p) => p && typeof p === 'object') : [];
  const covered = new Set();
  for (const p of list) {
    if (!Array.isArray(p.covers)) continue;
    for (const c of p.covers) {
      const n = typeof c === 'string' ? Number(c.trim()) : c;
      if (Number.isInteger(n)) covered.add(n);
    }
  }
  for (let i = 0; i < items.length; i++) {
    if (!covered.has(i + 1)) {
      return { verdict: 'blocked', reason: `Decomposition does not cover numbered item ${i + 1} "${items[i]}": no piece's covers array names it. Every numbered want and acceptance criterion must be named by a piece's covers.` };
    }
  }
  const names = requiredNames(taskText).filter((n) => !/^none\b/i.test(n));
  const missing = coverageGaps(names, list).missing;
  if (missing.length) {
    const quoted = missing.map((m) => '"' + m + '"').join('; ');
    return { verdict: 'blocked', reason: 'Decomposition leaves out ' + quoted + ": no piece's rawText names it. Copy each failure state and the live check word for word into the rawText of one piece." };
  }
  if (list.length && list.every((p) => /do not edit/i.test(String(p.rawText || '')))) {
    return { verdict: 'blocked', reason: 'Every piece says "do not edit", so the decomposition changes nothing. Give each piece a real code change.' };
  }
  return null;
}

// null = pass (or not applicable). { verdict:'blocked', reason, excerpt } = structural defect.
//
// Options (third param): { repoProfile, crossRepoNames, targetRepoName } for
// language / cross-repo validation. repoProfile is the output of
// buildRepoProfile() from the target repo's git ls-files. crossRepoNames is
// a list of repo names this decompose must NOT touch (e.g. ['agent-manager']
// when the target is 'grillbot'). targetRepoName is the name of the repo
// being decomposed (used for cross-repo heuristic).
function runDecomposeStructureCheck(task, implementResponse, options = {}) {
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
  const verdictRead = readResolution(text);
  const arr = parseSubTaskArray(verdictRead ? verdictRead.tail : text);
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
  // Language / cross-repo validation (only when a repo profile is supplied).
  const langResult = runLanguageCheck(task, text, options.repoProfile, {
    crossRepoNames: options.crossRepoNames || [],
    targetRepoName: options.targetRepoName || '',
  });
  if (langResult) {
    return {
      verdict: 'blocked',
      reason: langResult.reason,
      excerpt,
    };
  }
  const decompTaskText = (task && task.promptContext && task.promptContext.rawText) || (task && task.rawText) || '';
  // P-2: the draft stage owns this check (it re-asks the model once before it blocks), so it passes coverageByCaller and this gate leaves it alone.
  const decompMiss = options.coverageByCaller ? null : checkDecompositionCoverage(decompTaskText, arr);
  if (decompMiss && decompMiss.verdict === 'blocked') {
    return { verdict: 'blocked', reason: decompMiss.reason, excerpt };
  }
  const coverageGapsList = checkPieceCoverage(text, arr);
  if (coverageGapsList.length) {
    return {
      verdict: 'blocked',
      reason: 'Decomposition coverage gaps:\n' + coverageGapsList.join('\n'),
      excerpt,
    };
  }
  return null;
}

// CONTRACT NAMES ON THE SPLIT PATH: a name that the SHARED CONTRACT gives to a step ("subtask <n> defines ...") is added to that step's own text, so a later
// step does not block on it. A name whose subtask index has no step is returned as a finding and added to no step. Returns null when the draft is not a
// parseable decompose array. Otherwise { implementResponse, findings }: implementResponse is rewritten (RESOLUTION line plus a fenced json array) only when a step changed.
function applyContractNames(task, implementResponse) {
  const text = String(implementResponse || '');
  if (!isDecompose(task, text)) return null;
  const verdictRead = readResolution(text);
  const arr = parseSubTaskArray(verdictRead ? verdictRead.tail : text);
  if (!Array.isArray(arr) || !arr.length) return null;
  const taskText = (task && task.promptContext && task.promptContext.rawText) || (task && task.rawText) || '';
  const { subtasks, findings } = withContractNames(taskText, arr);
  const changed = subtasks.some((s, i) => s.rawText !== arr[i].rawText);
  if (!changed) return { implementResponse: text, findings };
  return { implementResponse: `${verdictRead ? 'RESOLUTION: decompose\n' : ''}\`\`\`json\n${JSON.stringify(subtasks, null, 2)}\n\`\`\``, findings };
}

module.exports = { runDecomposeStructureCheck, parseSubTaskArray, invalidElementProblem, REQUIRED_PREFIX, HUB_PIECE_PREFIX, checkDecompositionCoverage, applyContractNames };
