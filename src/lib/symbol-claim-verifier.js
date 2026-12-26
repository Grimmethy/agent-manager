'use strict';

// Verifies symbol-absence claims in review block reasons against the base branch.
// When a block reason claims a named symbol does not exist (e.g. "references a non-existent `foo` method"),
// this module runs a read-only `git grep` against the base branch tree to check if the symbol actually exists.
// If found, the claim is dropped and a note is recorded so the reviewer sees why it was rejected.
// This prevents blocks on fabricated or incorrect symbol-absence claims.

const { execFileSync } = require('child_process');
const path = require('path');

// Pattern to match symbol-absence claims in block reasons
// Matches: "references a non-existent `X`", "does not exist", "non-existent", "missing method", etc.
// Quoted name right after a phrase that names a symbol: 'references a non-existent `foo` method'.
const SYMBOL_ABSENCE_PATTERN = /(?:references a non-existent|non-existent|missing (?:method|function|symbol|class|constant))\s+[`'"](\w+)[`'"]/i;
// Keyword right before the name: 'the function `add` does not exist', 'function add does not exist'.
const KEYWORD_NAME_ABSENT_PATTERN = /\b(?:method|function|symbol|class|constant)\s+[`'"]?(\w+)[`'"]?\s+(?:does not exist|doesn't exist|is missing)/i;
// Name written as code before the absence phrase: 'parseThing() does not exist' (any name followed by ()),
// or a quoted name that has an underscore or inner capital.
const CODE_NAME_ABSENT_PATTERN = /(?:[`'"](\w+)[`'"]|\b(\w+)\(\))\s+(?:does not exist|doesn't exist)/i;
// Ordinary words that must never be taken as a symbol name.
const SYMBOL_STOP_WORDS = new Set(['in', 'and', 'or', 'on', 'the', 'is', 'a', 'an', 'of', 'to', 'for', 'it', 'this', 'that', 'file', 'files', 'path', 'paths', 'repo', 'test', 'tests']);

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

// Source files searched for symbol definitions; docs and other file types never count as code.
const CODE_FILE_PATHSPECS = ['*.js', '*.mjs', '*.cjs', '*.ts', '*.py', '*.sh'];

// Run git grep to check if a symbol exists in the base branch.
// Returns { status: 'found' | 'absent' | 'unknown', found, evidence, error? }.
function checkSymbolInBaseBranch(repoRoot, symbol, baseRef = 'origin/master', execImpl = execFileSync) {
  try {
    // Definition match only: a bare mention of the name must not count as existence.
    const defPattern = `(\\b(def|function|func|fn|class|sub)\\s+${symbol}\\b|^\\s*(async\\s+)?${symbol}\\s*\\([^)]*\\)\\s*\\{)`;
    const result = execImpl('git', ['grep', '-n', '-E', defPattern, baseRef, '--', ...CODE_FILE_PATHSPECS], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 5000, // 5 second timeout
      stdio: ['ignore', 'pipe', 'pipe']
    });
    // git grep returned 0: the symbol was found in a code file
    return { status: 'found', found: true, evidence: result.trim().split('\n').slice(0, 3) }; // Limit evidence to 3 lines
  } catch (err) {
    // git grep returns 1 if not found, 0 if found, >1 on error
    if (err.status === 1) {
      return { status: 'absent', found: false, evidence: [] };
    }
    // Timeout, spawn error, or other failure: unknown, so the claim is kept
    return { status: 'unknown', found: false, evidence: [], error: err.message };
  }
}

// Verify all symbol-absence claims in a list of block reasons
// Returns: { verifiedReasons: [...], droppedClaims: [...] }
function verifySymbolClaims(blockReasons, repoRoot, baseRef = 'origin/master') {
  const verifiedReasons = [];
  const droppedClaims = [];

  for (const reason of blockReasons) {
    const symbol = extractSymbolFromClaim(reason);
    if (!symbol) {
      // No symbol claim detected, keep as-is
      verifiedReasons.push(reason);
      continue;
    }

    // Check if symbol exists in base branch
    const checkResult = checkSymbolInBaseBranch(repoRoot, symbol, baseRef);
    
    if (checkResult.status === 'found') {
      // Symbol exists - drop this claim
      droppedClaims.push({
        originalReason: reason,
        symbol,
        evidence: checkResult.evidence,
        note: `Claim "symbol '${symbol}' does not exist" was dropped: git grep found it in ${baseRef} (${checkResult.evidence.join('; ')})`
      });
      // Don't add to verifiedReasons - this claim is dropped
    } else {
      // Symbol not found or check failed - keep the claim
      verifiedReasons.push(reason);
    }
  }

  return { verifiedReasons, droppedClaims };
}

// Apply verification to a task's review result
// Mutates the task object to add droppedClaims info and filter blockReasons
function applyVerification(task, repoRoot, baseRef = 'origin/master') {
  if (!task.blockedReason || !Array.isArray(task.blockedReason)) {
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
