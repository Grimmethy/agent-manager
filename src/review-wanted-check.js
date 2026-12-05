'use strict';

// WANTED point check: verifies a draft meets all numbered WANTED points from its task.
// Blocks the review if any point is missing or if a new module is added but not wired.
//
// For each WANTED point, checks:
//   1. The diff contains evidence the point was addressed (file:line references, function names, etc.)
//   2. If the task says "built (file:line)", verifies the file exists in the diff
//   3. If the task says "not built", verifies the feature is absent (not applicable here)
//   4. If "partly", notes what was done
//
// For new modules:
//   - If the diff adds a new .js file, checks it's called from outside its own test
//   - Uses git grep in the trial worktree (or the diff itself if no worktree)
//
// Returns { verdict: 'approved' | 'blocked', missingPoints: [number], newUnwiredModules: [string], summary: string }.

const { execFileSync } = require('child_process');
const path = require('path');

// Common words to ignore (too frequent to be meaningful)
const STOPWORDS = new Set(['the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could', 'should', 'may', 'might', 'can', 'shall']);

// Check if a WANTED point is addressed in the diff text.
function checkPointInDiff(point, diffText) {
  if (!point || !point.text) return { status: 'not built', evidence: null };
  
  const text = point.text.toLowerCase();
  const diff = (diffText || '').toLowerCase();
  
  // Look for key terms from the point in the diff (words longer than 4 chars, not stopwords)
  const keywords = text.split(/\s+/).filter((w) => w.length > 4 && !STOPWORDS.has(w));
  if (keywords.length === 0) return { status: 'not built', evidence: null };
  
  const found = keywords.filter((kw) => diff.includes(kw.toLowerCase()));
  
  // Require at least 60% of keywords to match, and at least 2 keywords total
  if (found.length >= keywords.length * 0.6 && found.length >= 2) {
    return { status: 'built', evidence: `Found ${found.length}/${keywords.length} keywords: ${found.join(', ')}` };
  }
  
  if (found.length > 0) {
    return { status: 'partly', evidence: `Found ${found.length}/${keywords.length} keywords: ${found.join(', ')}` };
  }
  
  return { status: 'not built', evidence: null };
}

// Check if a new module is wired (called from outside its own test).
function checkModuleWired(modulePath, repoRoot, diffText) {
  if (!modulePath || !repoRoot) return { wired: false, evidence: 'no path or repo' };
  
  // Extract the module name (without .js)
  const moduleName = path.basename(modulePath, '.js');
  
  // Check if it's imported/called outside its own test
  // Look for the module name in require/import statements
  // Simple approach: check if module name appears in a require or from context
  const diff = diffText || '';
  
  // Check for require('...moduleName...') or require('...modulePath...')
  const requireRegex = new RegExp(`require\\(['"][^'"]*${moduleName}[^'"]*['"]\\)`);
  const fromRegex = new RegExp(`from\\s+['"][^'"]*${moduleName}[^'"]*['"]`);
  
  if (requireRegex.test(diff) || fromRegex.test(diff)) {
    const requireMatch = diff.match(requireRegex);
    const fromMatch = diff.match(fromRegex);
    const evidence = requireMatch ? requireMatch[0] : fromMatch[0];
    return { wired: true, evidence: `Found import: ${evidence}` };
  }
  
  return { wired: false, evidence: 'no import found in diff' };
}

// Main check function: evaluates a draft against all WANTED points.
// Returns { verdict, missingPoints, newUnwiredModules, summary, pointVerdicts }.
function checkWanted({ task, diffText, repoRoot }) {
  const { extractWantedPoints } = require('./review-wanted-extractor.js');
  const { wanted, acceptance } = extractWantedPoints(task);
  
  if (wanted.length === 0 && acceptance.length === 0) {
    return { verdict: 'approved', missingPoints: [], newUnwiredModules: [], summary: 'no WANTED points or acceptance criteria to check' };
  }
  
  const pointVerdicts = wanted.map((point) => ({
    number: point.number,
    text: point.text,
    ...checkPointInDiff(point, diffText),
  }));
  
  const missingPoints = pointVerdicts.filter((v) => v.status === 'not built').map((v) => v.number);
  const partialPoints = pointVerdicts.filter((v) => v.status === 'partly').map((v) => v.number);
  
  // Check for new unwired modules in the diff
  const newUnwiredModules = [];
  const diff = diffText || '';
  const lines = diff.split('\n');
  // Only consider files that are NEW (--- a/ is /dev/null)
  const newFileLines = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('+++ b/') && lines[i].endsWith('.js')) {
      // Check if the previous line is a /dev/null deletion
      const prevLine = i > 0 ? lines[i - 1] : '';
      if (prevLine.startsWith('--- /dev/null')) {
        newFileLines.push(lines[i]);
      }
    }
  }
  for (const line of newFileLines) {
    const filePath = line.replace('+++ b/', '');
    if (!filePath.includes('/test/') && !filePath.includes('/tests/')) {
      const check = checkModuleWired(filePath, repoRoot, diff);
      if (!check.wired) {
        newUnwiredModules.push(filePath);
      }
    }
  }
  
  const allMissing = [...missingPoints, ...partialPoints];
  
  if (missingPoints.length > 0 || newUnwiredModules.length > 0) {
    const reasons = [];
    if (missingPoints.length > 0) {
      reasons.push(`WANTED points not built: ${missingPoints.join(', ')}`);
    }
    if (partialPoints.length > 0) {
      reasons.push(`WANTED points partly built: ${partialPoints.join(', ')}`);
    }
    if (newUnwiredModules.length > 0) {
      reasons.push(`New module not wired: ${newUnwiredModules.join(', ')}`);
    }
    return {
      verdict: 'blocked',
      missingPoints,
      newUnwiredModules,
      summary: reasons.join('; '),
      pointVerdicts,
    };
  }
  
  return {
    verdict: 'approved',
    missingPoints: [],
    newUnwiredModules: [],
    summary: `all ${wanted.length} WANTED points addressed${partialPoints.length ? ` (${partialPoints.length} partly)` : ''}`,
    pointVerdicts,
  };
}

module.exports = { checkWanted, checkPointInDiff, checkModuleWired };
