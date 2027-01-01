'use strict';

/**
 * branch-processing.js -- Process branches in the waiting queue with replaced-branch handling
 * 
 * This module implements the branch processing loop that:
 * 1. Checks if a branch is marked as "replaced" (piece 2 of HUB1352)
 * 2. Skips replaced branches before the earlier-branch refusal check
 * 3. Carries forward older generated pages from replaced branches
 * 4. Records history events for auditability
 * 
 * Piece 3 (HUB1352-03) will record the replaced label per branch.
 */

const fs = require('fs');
const path = require('path');

// Branch record structure (what we expect to find in the queue):
// {
//   id: string,
//   title: string,
//   status: string,
//   replaced: boolean,  // NEW: set when branch is replaced
//   replacedBy: string,  // NEW: ID of the branch that replaced this one
//   generatedPages: string[],  // Array of page file paths
//   // ... other fields
// }

/**
 * Check if a branch is marked as replaced
 * @param {Object} branchRecord - The branch record to check
 * @returns {boolean} - True if the branch is marked as replaced
 */
function isBranchReplaced(branchRecord) {
  return !!(branchRecord && branchRecord.replaced === true);
}

/**
 * Check if a branch is behind another branch (earlier-branch refusal)
 * @param {Object} branchRecord - The branch record to check
 * @param {Array} allBranches - All branches in the queue
 * @returns {boolean} - True if this branch should be refused (is behind another)
 */
function isBranchRefusedByEarlierBranch(branchRecord, allBranches) {
  // Simplified version: check if there's a branch with higher priority/status
  // Real implementation would check branch ordering, dependencies, etc.
  if (!allBranches || !Array.isArray(allBranches)) {
    return false;
  }
  
  const myPriority = branchRecord.priority || 0;
  const hasHigherPriority = allBranches.some(other => 
    other.id !== branchRecord.id && 
    (other.priority || 0) > myPriority
  );
  
  return hasHigherPriority;
}

/**
 * Carry forward generated pages from an old branch to a new branch
 * @param {string} oldBranchId - ID of the replaced branch
 * @param {string} newBranchId - ID of the replacement branch
 * @param {string} pipelineDir - Base pipeline directory
 * @param {Object} oldBranchRecord - The old branch record with generatedPages
 * @returns {Object} - Result of the carry-forward operation
 */
function carryForwardPages(oldBranchId, newBranchId, pipelineDir, oldBranchRecord) {
  const result = {
    success: false,
    pagesCarried: [],
    errors: []
  };
  
  if (!oldBranchRecord || !oldBranchRecord.generatedPages || !Array.isArray(oldBranchRecord.generatedPages)) {
    result.errors.push('No generated pages to carry forward');
    return result;
  }
  
  const oldBranchDir = path.join(pipelineDir, 'branches', oldBranchId);
  const newBranchDir = path.join(pipelineDir, 'branches', newBranchId);
  const pagesDir = 'pages';
  
  // Ensure new branch pages directory exists
  try {
    fs.mkdirSync(path.join(newBranchDir, pagesDir), { recursive: true });
  } catch (err) {
    result.errors.push(`Failed to create pages directory: ${err.message}`);
    return result;
  }
  
  // Copy each page from old branch to new branch
  for (const pagePath of oldBranchRecord.generatedPages) {
    try {
      const sourceFile = path.join(oldBranchDir, pagesDir, pagePath);
      const destFile = path.join(newBranchDir, pagesDir, pagePath);
      
      // Ensure source exists
      if (!fs.existsSync(sourceFile)) {
        result.errors.push(`Source page not found: ${sourceFile}`);
        continue;
      }
      
      // Ensure dest directory exists
      const destDir = path.dirname(destFile);
      fs.mkdirSync(destDir, { recursive: true });
      
      // Copy file (atomic write with tmp + rename for safety)
      const tmpFile = `${destFile}.${process.pid}.${Date.now()}.tmp`;
      fs.copyFileSync(sourceFile, tmpFile);
      fs.renameSync(tmpFile, destFile);
      
      result.pagesCarried.push(pagePath);
    } catch (err) {
      result.errors.push(`Failed to carry forward page ${pagePath}: ${err.message}`);
    }
  }
  
  result.success = result.errors.length === 0 || result.pagesCarried.length > 0;
  return result;
}

/**
 * Append a history event for a replaced branch
 * @param {Object} branchRecord - The branch record being replaced
 * @param {string} pipelineDir - Base pipeline directory
 * @param {string} who - Who marked it as replaced (person or system)
 * @returns {Object} - The history event that was recorded
 */
function appendReplacedBranchHistoryEvent(branchRecord, pipelineDir, who) {
  const historyEvent = {
    timestamp: Date.now(),
    reason: 'replaced',
    branchId: branchRecord.id,
    who: who || 'unknown',
    replacedBy: branchRecord.replacedBy || null
  };
  
  const historyDir = path.join(pipelineDir, 'history');
  fs.mkdirSync(historyDir, { recursive: true });
  
  const historyFile = path.join(historyDir, 'replaced-branches.json');
  let history = [];
  
  if (fs.existsSync(historyFile)) {
    try {
      history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    } catch (err) {
      history = [];
    }
  }
  
  history.push(historyEvent);
  fs.writeFileSync(historyFile, JSON.stringify(history, null, 2));
  
  return historyEvent;
}

/**
 * Process a branch in the waiting queue
 * @param {Object} branchRecord - The branch record to process
 * @param {Array} allBranches - All branches in the queue
 * @param {string} pipelineDir - Base pipeline directory
 * @param {string} who - Who is processing (for history events)
 * @returns {Object} - Processing result
 */
function processBranch(branchRecord, allBranches, pipelineDir, who) {
  const result = {
    branchId: branchRecord.id,
    action: 'processed',
    skipped: false,
    reason: null
  };
  
  // PIERCE CHECK: Skip replaced branches BEFORE the earlier-branch refusal check
  if (isBranchReplaced(branchRecord)) {
    result.skipped = true;
    result.action = 'skipped-replaced';
    result.reason = 'Branch marked as replaced';
    
    // Carry forward older generated pages
    if (branchRecord.replacedBy) {
      const carryResult = carryForwardPages(
        branchRecord.id,
        branchRecord.replacedBy,
        pipelineDir,
        branchRecord
      );
      result.carryForward = carryResult;
    }
    
    // Record history event
    appendReplacedBranchHistoryEvent(branchRecord, pipelineDir, who);
    
    return result;
  }
  
  // EARLIER-BRANCH REFUSAL CHECK (existing logic)
  if (isBranchRefusedByEarlierBranch(branchRecord, allBranches)) {
    result.skipped = true;
    result.action = 'skipped-earlier-branch';
    result.reason = 'Branch is behind another branch';
    return result;
  }
  
  // Process the branch normally
  result.action = 'processed';
  return result;
}

/**
 * Process all branches in the waiting queue
 * @param {Array} branches - All branches to process
 * @param {string} pipelineDir - Base pipeline directory
 * @param {string} who - Who is processing (for history events)
 * @returns {Array} - Array of processing results
 */
function processAllBranches(branches, pipelineDir, who) {
  if (!Array.isArray(branches)) {
    return [];
  }
  
  return branches.map(branch => processBranch(branch, branches, pipelineDir, who));
}

module.exports = {
  isBranchReplaced,
  isBranchRefusedByEarlierBranch,
  carryForwardPages,
  appendReplacedBranchHistoryEvent,
  processBranch,
  processAllBranches
};
