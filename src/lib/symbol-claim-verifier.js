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
const SYMBOL_ABSENCE_PATTERN = /(?:references a non-existent|does not exist|non-existent|missing (?:method|function|symbol|class))\s+[`'"]?(\w+)[`'"]?/i;

// Extract symbol from a block reason string
// "the method `bar` does not exist" names the symbol BEFORE the phrase.
const SYMBOL_BEFORE_ABSENT_PATTERN = /(?:method|function|symbol|class)\s+[`'"]?(\w+)[`'"]?\s+(?:does not exist|doesn't exist|is missing)/i;

function extractSymbolFromClaim(blockReason) {
  const before = String(blockReason || '').match(SYMBOL_BEFORE_ABSENT_PATTERN);
  if (before) return before[1];
  const match = String(blockReason || '').match(SYMBOL_ABSENCE_PATTERN);
  if (!match) return null;
  return match[1];
}

// Run git grep to check if a symbol exists in the base branch
function checkSymbolInBaseBranch(repoRoot, symbol, baseRef = 'origin/master') {
  try {
    // Definition match only: a bare mention of the name must not count as existence.
    const defPattern = `(\\b(def|function|func|fn|class|sub)\\s+${symbol}\\b|^\\s*(async\\s+)?${symbol}\\s*\\([^)]*\\)\\s*\\{)`;
    const result = execFileSync('git', ['grep', '-n', '-E', defPattern, baseRef], {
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
    
    if (checkResult.found) {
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
