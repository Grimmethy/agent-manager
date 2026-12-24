'use strict';

// Verifies symbol-absence claims in review block reasons against the base branch.
// Each block reason is one review vote. A vote is split into sentences. A sentence that claims a named
// symbol does not exist is checked with a read-only git grep against the base branch tree. If the base
// branch has the symbol, only that sentence is dropped (the whole vote when no sentence is left), and the
// removed text is recorded in droppedClaims. If no base branch can be resolved, every vote is kept.

const { execFileSync } = require('child_process');
const path = require('path');

// Pattern to match symbol-absence claims in block reasons
// Matches: references a non-existent name, does not exist, non-existent, missing method, etc.
// Quoted name right after a phrase that names a symbol.
const SYMBOL_ABSENCE_PATTERN = /(?:references a non-existent|non-existent|missing (?:method|function|symbol|class|constant))\s+[`'"](\w+)[`'"]/i;
// Keyword right before the name: the function add does not exist, function add does not exist.
const KEYWORD_NAME_ABSENT_PATTERN = /\b(?:method|function|symbol|class|constant)\s+[`'"]?(\w+)[`'"]?\s+(?:does not exist|doesn't exist|is missing)/i;
// Name written as code before the absence phrase: parseThing() does not exist, or a quoted name with an underscore or inner capital.
const CODE_NAME_ABSENT_PATTERN = /(?:[`'"](\w+)[`'"]|\b(\w+)\(\))\s+(?:does not exist|doesn't exist)/i;
// Ordinary words that must never be taken as a symbol name.
const SYMBOL_STOP_WORDS = new Set(['in', 'and', 'or', 'on', 'the', 'is', 'a', 'an', 'of', 'to', 'for', 'it', 'this', 'that', 'file', 'files', 'path', 'paths', 'repo', 'test', 'tests']);
// Source files only: docs and prose never count as a definition of a symbol.
const SOURCE_PATHSPEC = ['.', ':(exclude)Docs', ':(exclude)*.md', ':(exclude)*.txt', ':(exclude)*.rst'];
// Base branch lookup order when no explicit baseRef is given.
const FALLBACK_BASE_REFS = ['refs/remotes/origin/HEAD', 'origin/main', 'origin/master'];
// An in this file <path> claim is checked in that file only.
const IN_THIS_FILE_PATTERN = /\bin this file\s+[`'"]?([\w./-]+)/i;

// Extract the symbol a block reason claims is absent, or null when the reason names no code symbol.
// A name is taken only when it is written as code: right after a keyword (function, method, class,
// symbol, constant), quoted after a phrase that names a symbol, followed by () , or quoted with an
// underscore or inner capital. Ordinary words (in, and, on, the, file, files) are never symbols.
function extractSymbolFromClaim(blockReason) {
  const text = String(blockReason || '');
  const keyword = text.match(KEYWORD_NAME_ABSENT_PATTERN);
  if (keyword && !SYMBOL_STOP_WORDS.has(keyword[1].toLowerCase())) return keyword[1];
  const quoted = text.match(SYMBOL_ABSENCE_PATTERN);
  if (quoted && !SYMBOL_STOP_WORDS.has(quoted[1].toLowerCase())) return quoted[1];
  const code = text.match(CODE_NAME_ABSENT_PATTERN);
  if (code) {
    if (code[2] && !SYMBOL_STOP_WORDS.has(code[2].toLowerCase())) return code[2];
    if (code[1] && /_|[a-z][A-Z]/.test(code[1]) && !SYMBOL_STOP_WORDS.has(code[1].toLowerCase())) return code[1];
  }
  return null;
}

// True when the ref resolves to a commit in repoRoot.
function refExists(repoRoot, ref) {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000
    });
    return true;
  } catch (err) {
    return false;
  }
}

// The base ref to check against: an explicit baseRef wins, else the first fallback that resolves.
// Returns null when no base can be resolved.
function resolveBaseRef(repoRoot, explicitRef) {
  if (explicitRef) return refExists(repoRoot, explicitRef) ? explicitRef : null;
  for (const ref of FALLBACK_BASE_REFS) {
    if (refExists(repoRoot, ref)) return ref;
  }
  return null;
}

// Run git grep to check if a symbol exists in the base branch, limited to the pathspec
function checkSymbolInBaseBranch(repoRoot, symbol, baseRef, pathspec = SOURCE_PATHSPEC) {
  try {
    // Definition match only: a bare mention of the name must not count as existence.
    const defPattern = `(\\b(def|function|func|fn|class|sub)\\s+${symbol}\\b|^\\s*(async\\s+)?${symbol}\\s*\\([^)]*\\)\\s*\\{)`;
    const result = execFileSync('git', ['grep', '-n', '-E', defPattern, baseRef, '--', ...pathspec], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 5000, // 5 second timeout
      stdio: ['ignore', 'pipe', 'pipe']
    });
    // If git grep returns 0, the symbol was found
    return { found: true, evidence: result.trim().split('\n').slice(0, 3) }; // Limit evidence to 3 lines
  } catch (err) {
    // git grep returns 1 if not found, 0 if found, >1 on error
    if (err.status === 1) {
      return { found: false, evidence: [] };
    }
    // Other errors (timeout, git not available, etc.) - assume not found to be safe
    return { found: false, evidence: [], error: err.message };
  }
}

// Split one vote into sentences, keeping the terminal punctuation.
function splitSentences(vote) {
  return String(vote).split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
}

// Which files a sentence's symbol check may search. A null pathspec means the claim cannot be scoped, so it is kept.
function scopeForSentence(sentence) {
  const scoped = sentence.match(IN_THIS_FILE_PATTERN);
  if (scoped) return { pathspec: [scoped[1].replace(/\.+$/, '')] };
  if (/\bin this file\b/i.test(sentence)) return { pathspec: null };
  return { pathspec: SOURCE_PATHSPEC };
}

// Verify all symbol-absence claims in a list of review votes (a string counts as one vote).
// Returns: { verifiedReasons: [...], droppedClaims: [...] }
function verifySymbolClaims(blockReasons, repoRoot, baseRef) {
  const votes = blockReasons == null ? [] : Array.isArray(blockReasons) ? blockReasons : [blockReasons];
  const base = resolveBaseRef(repoRoot, baseRef);
  if (!base) {
    // No base branch to check against: every vote stands, so the refusal is kept
    return { verifiedReasons: [...votes], droppedClaims: [] };
  }

  const verifiedReasons = [];
  const droppedClaims = [];

  for (const vote of votes) {
    const kept = [];
    const removed = [];
    for (const sentence of splitSentences(vote)) {
      const symbol = extractSymbolFromClaim(sentence);
      const scope = scopeForSentence(sentence);
      if (!symbol || !scope.pathspec) {
        kept.push(sentence);
        continue;
      }
      const checkResult = checkSymbolInBaseBranch(repoRoot, symbol, base, scope.pathspec);
      if (checkResult.found) {
        removed.push({ sentence, symbol, evidence: checkResult.evidence });
      } else {
        // Symbol not found or check failed - keep the claim
        kept.push(sentence);
      }
    }

    if (removed.length === 0) {
      verifiedReasons.push(vote);
      continue;
    }
    // Symbol exists - drop the sentences that rest on it, and record the removed text
    for (const r of removed) {
      droppedClaims.push({
        originalReason: vote,
        symbol: r.symbol,
        droppedText: r.sentence,
        evidence: r.evidence,
        note: `Claim "symbol '${r.symbol}' does not exist" was dropped: git grep found it in ${base} (${r.evidence.join('; ')})`
      });
    }
    if (kept.length > 0) verifiedReasons.push(kept.join(' '));
  }

  return { verifiedReasons, droppedClaims };
}

// Apply verification to a task's review result
// Mutates the task object to add droppedClaims info and filter blockReasons
function applyVerification(task, repoRoot, baseRef) {
  if (!task.blockedReason || !Array.isArray(task.blockedReason)) {
    return task;
  }

  if (!resolveBaseRef(repoRoot, baseRef)) {
    // The refusal stays, and the task records why no symbol claim was verified
    task.droppedClaims = [];
    task.verificationNote = 'No base branch could be resolved (origin/HEAD, origin/main, origin/master); symbol-absence claims were kept unverified';
    return task;
  }

  const { verifiedReasons, droppedClaims } = verifySymbolClaims(task.blockedReason, repoRoot, baseRef);

  // Update the task
  task.blockedReason = verifiedReasons;
  task.droppedClaims = droppedClaims;

  // If all claims were dropped, the task is no longer blocked
  if (verifiedReasons.length === 0) {
    task.verdict = 'approved';
    task.blockedReason = undefined;
    task.verificationNote = 'All block reasons were verified and dropped: symbol claims disproved by base branch';
  }

  return task;
}

module.exports = {
  SYMBOL_ABSENCE_PATTERN,
  extractSymbolFromClaim,
  checkSymbolInBaseBranch,
  verifySymbolClaims,
  applyVerification
};
