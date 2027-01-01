'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {
  isBranchReplaced,
  isBranchRefusedByEarlierBranch,
  carryForwardPages,
  appendReplacedBranchHistoryEvent,
  processBranch,
  processAllBranches
} = require('./branch-processing');

// Test utilities
function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'branch-processing-test-'));
}

function createBranchRecord(overrides = {}) {
  return {
    id: 'test-branch-1',
    title: 'Test Branch',
    status: 'pending',
    replaced: false,
    replacedBy: null,
    generatedPages: [],
    priority: 1,
    ...overrides
  };
}

function createTestPipelineDir() {
  const pipelineDir = createTempDir();
  const branchesDir = path.join(pipelineDir, 'branches');
  fs.mkdirSync(branchesDir, { recursive: true });
  return pipelineDir;
}

// Test suite
describe('branch-processing', () => {
  describe('isBranchReplaced', () => {
    test('should return true when branch has replaced: true', () => {
      const branch = createBranchRecord({ replaced: true });
      assert.strictEqual(isBranchReplaced(branch), true);
    });

    test('should return false when branch has replaced: false', () => {
      const branch = createBranchRecord({ replaced: false });
      assert.strictEqual(isBranchReplaced(branch), false);
    });

    test('should return false when branch has no replaced field', () => {
      const branch = createBranchRecord();
      assert.strictEqual(isBranchReplaced(branch), false);
    });

    test('should return false for null/undefined input', () => {
      assert.strictEqual(isBranchReplaced(null), false);
      assert.strictEqual(isBranchReplaced(undefined), false);
    });
  });

  describe('isBranchRefusedByEarlierBranch', () => {
    test('should return false when no other branches exist', () => {
      const branch = createBranchRecord({ priority: 5 });
      assert.strictEqual(isBranchRefusedByEarlierBranch(branch, []), false);
    });

    test('should return false when no higher priority branches exist', () => {
      const branch = createBranchRecord({ priority: 5, id: 'branch-1' });
      const others = [
        createBranchRecord({ priority: 3, id: 'branch-2' }),
        createBranchRecord({ priority: 1, id: 'branch-3' })
      ];
      assert.strictEqual(isBranchRefusedByEarlierBranch(branch, others), false);
    });

    test('should return true when a higher priority branch exists', () => {
      const branch = createBranchRecord({ priority: 3, id: 'branch-1' });
      const others = [
        createBranchRecord({ priority: 5, id: 'branch-2' })
      ];
      assert.strictEqual(isBranchRefusedByEarlierBranch(branch, others), true);
    });

    test('should ignore the branch itself when checking', () => {
      const branch = createBranchRecord({ priority: 5, id: 'branch-1' });
      const others = [
        createBranchRecord({ priority: 10, id: 'branch-1' }) // Same ID
      ];
      assert.strictEqual(isBranchRefusedByEarlierBranch(branch, others), false);
    });
  });

  describe('carryForwardPages', () => {
    let pipelineDir;
    let oldBranchId;
    let newBranchId;

    test('should carry forward pages from old branch to new branch', () => {
      pipelineDir = createTestPipelineDir();
      oldBranchId = 'old-branch-1';
      newBranchId = 'new-branch-1';
      
      // Create old branch directory with pages
      const oldBranchDir = path.join(pipelineDir, 'branches', oldBranchId, 'pages');
      fs.mkdirSync(oldBranchDir, { recursive: true });
      fs.writeFileSync(path.join(oldBranchDir, 'page1.md'), 'Page 1 content');
      fs.writeFileSync(path.join(oldBranchDir, 'page2.md'), 'Page 2 content');

      const oldBranchRecord = {
        id: oldBranchId,
        generatedPages: ['page1.md', 'page2.md']
      };

      const result = carryForwardPages(oldBranchId, newBranchId, pipelineDir, oldBranchRecord);
      
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.pagesCarried.length, 2);
      assert.deepStrictEqual(result.pagesCarried, ['page1.md', 'page2.md']);
      assert.strictEqual(result.errors.length, 0);
      
      // Verify pages exist in new branch
      const newBranchDir = path.join(pipelineDir, 'branches', newBranchId, 'pages');
      assert.strictEqual(fs.existsSync(path.join(newBranchDir, 'page1.md')), true);
      assert.strictEqual(fs.existsSync(path.join(newBranchDir, 'page2.md')), true);
      assert.strictEqual(fs.readFileSync(path.join(newBranchDir, 'page1.md'), 'utf8'), 'Page 1 content');
    });

    test('should handle empty generated pages list', () => {
      pipelineDir = createTestPipelineDir();
      oldBranchId = 'old-branch-empty';
      newBranchId = 'new-branch-empty';

      const oldBranchRecord = {
        id: oldBranchId,
        generatedPages: []
      };

      const result = carryForwardPages(oldBranchId, newBranchId, pipelineDir, oldBranchRecord);
      
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.pagesCarried.length, 0);
    });

    test('should handle missing old branch record', () => {
      pipelineDir = createTestPipelineDir();
      oldBranchId = 'old-branch-null';
      newBranchId = 'new-branch-null';

      const result = carryForwardPages(oldBranchId, newBranchId, pipelineDir, null);
      
      assert.strictEqual(result.success, false);
      assert.strictEqual(result.errors.length, 1);
      assert.ok(result.errors[0].includes('No generated pages'));
    });

    test('should report errors for missing source pages', () => {
      pipelineDir = createTestPipelineDir();
      oldBranchId = 'old-branch-missing';
      newBranchId = 'new-branch-missing';

      const oldBranchRecord = {
        id: oldBranchId,
        generatedPages: ['nonexistent.md']
      };

      const result = carryForwardPages(oldBranchId, newBranchId, pipelineDir, oldBranchRecord);
      
      assert.strictEqual(result.success, false);
      assert.strictEqual(result.pagesCarried.length, 0);
      assert.strictEqual(result.errors.length, 1);
      assert.ok(result.errors[0].includes('Source page not found'));
    });
  });

  describe('appendReplacedBranchHistoryEvent', () => {
    let pipelineDir;

    test('should create a history event', () => {
      pipelineDir = createTestPipelineDir();
      const branchRecord = createBranchRecord({
        id: 'test-branch',
        replacedBy: 'new-branch'
      });

      const event = appendReplacedBranchHistoryEvent(branchRecord, pipelineDir, 'test-user');
      
      assert.strictEqual(typeof event.timestamp, 'number');
      assert.strictEqual(event.reason, 'replaced');
      assert.strictEqual(event.branchId, 'test-branch');
      assert.strictEqual(event.who, 'test-user');
      assert.strictEqual(event.replacedBy, 'new-branch');
    });

    test('should append to existing history file', () => {
      pipelineDir = createTestPipelineDir();
      const branchRecord1 = createBranchRecord({ id: 'branch-1', replacedBy: 'new-1' });
      const branchRecord2 = createBranchRecord({ id: 'branch-2', replacedBy: 'new-2' });
      
      appendReplacedBranchHistoryEvent(branchRecord1, pipelineDir, 'user-1');
      appendReplacedBranchHistoryEvent(branchRecord2, pipelineDir, 'user-2');
      
      const historyFile = path.join(pipelineDir, 'history', 'replaced-branches.json');
      const history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
      
      assert.strictEqual(history.length, 2);
      assert.strictEqual(history[0].branchId, 'branch-1');
      assert.strictEqual(history[1].branchId, 'branch-2');
    });

    test('should handle missing pipeline directory', () => {
      pipelineDir = createTestPipelineDir();
      const branchRecord = createBranchRecord({ id: 'test-branch' });
      const event = appendReplacedBranchHistoryEvent(branchRecord, '/tmp/nonexistent-dir-' + Date.now(), 'test');
      
      assert.strictEqual(event.branchId, 'test-branch');
    });
  });

  describe('processBranch', () => {
    let pipelineDir;

    test('should skip replaced branches before earlier-branch refusal', () => {
      pipelineDir = createTestPipelineDir();
      const replacedBranch = createBranchRecord({
        id: 'replaced-branch',
        replaced: true,
        replacedBy: 'new-branch',
        generatedPages: []
      });
      
      const highPriorityBranch = createBranchRecord({
        id: 'high-priority',
        priority: 10
      });

      const result = processBranch(replacedBranch, [highPriorityBranch], pipelineDir, 'test');
      
      assert.strictEqual(result.skipped, true);
      assert.strictEqual(result.action, 'skipped-replaced');
      assert.strictEqual(result.reason, 'Branch marked as replaced');
    });

    test('should refuse non-replaced branches behind higher priority', () => {
      pipelineDir = createTestPipelineDir();
      const lowPriorityBranch = createBranchRecord({
        id: 'low-priority',
        priority: 1
      });
      
      const highPriorityBranch = createBranchRecord({
        id: 'high-priority',
        priority: 10
      });

      const result = processBranch(lowPriorityBranch, [highPriorityBranch], pipelineDir, 'test');
      
      assert.strictEqual(result.skipped, true);
      assert.strictEqual(result.action, 'skipped-earlier-branch');
      assert.strictEqual(result.reason, 'Branch is behind another branch');
    });

    test('should process non-replaced branches with no higher priority', () => {
      pipelineDir = createTestPipelineDir();
      const branch = createBranchRecord({
        id: 'normal-branch',
        priority: 5
      });

      const result = processBranch(branch, [], pipelineDir, 'test');
      
      assert.strictEqual(result.skipped, false);
      assert.strictEqual(result.action, 'processed');
    });

    test('should carry forward pages when skipping replaced branch', () => {
      pipelineDir = createTestPipelineDir();
      const oldBranchId = 'old-branch';
      const newBranchId = 'new-branch';
      
      // Create old branch with pages
      const oldBranchDir = path.join(pipelineDir, 'branches', oldBranchId, 'pages');
      fs.mkdirSync(oldBranchDir, { recursive: true });
      fs.writeFileSync(path.join(oldBranchDir, 'page1.md'), 'Content 1');
      
      const replacedBranch = createBranchRecord({
        id: oldBranchId,
        replaced: true,
        replacedBy: newBranchId,
        generatedPages: ['page1.md']
      });

      const result = processBranch(replacedBranch, [], pipelineDir, 'test');
      
      assert.strictEqual(result.skipped, true);
      assert.strictEqual(result.action, 'skipped-replaced');
      assert.ok(result.carryForward);
      assert.strictEqual(result.carryForward.success, true);
      assert.strictEqual(result.carryForward.pagesCarried.length, 1);
      
      // Verify page was carried forward
      const newBranchDir = path.join(pipelineDir, 'branches', newBranchId, 'pages');
      assert.strictEqual(fs.existsSync(path.join(newBranchDir, 'page1.md')), true);
    });

    test('should record history event when skipping replaced branch', () => {
      pipelineDir = createTestPipelineDir();
      const replacedBranch = createBranchRecord({
        id: 'test-branch',
        replaced: true,
        replacedBy: 'new-branch'
      });

      const result = processBranch(replacedBranch, [], pipelineDir, 'test-user');
      
      assert.strictEqual(result.skipped, true);
      
      // Verify history event was recorded
      const historyFile = path.join(pipelineDir, 'history', 'replaced-branches.json');
      assert.strictEqual(fs.existsSync(historyFile), true);
      const history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
      assert.strictEqual(history.length, 1);
      assert.strictEqual(history[0].branchId, 'test-branch');
      assert.strictEqual(history[0].who, 'test-user');
    });
  });

  describe('processAllBranches', () => {
    let pipelineDir;

    test('should process all branches and return results', () => {
      pipelineDir = createTestPipelineDir();
      const branches = [
        createBranchRecord({ id: 'branch-1', priority: 5 }),
        createBranchRecord({ id: 'branch-2', priority: 3 }),
        createBranchRecord({ id: 'branch-3', priority: 1 })
      ];

      const results = processAllBranches(branches, pipelineDir, 'test');
      
      assert.strictEqual(results.length, 3);
      assert.strictEqual(results[0].branchId, 'branch-1');
      assert.strictEqual(results[1].branchId, 'branch-2');
      assert.strictEqual(results[2].branchId, 'branch-3');
    });

    test('should handle empty branches array', () => {
      pipelineDir = createTestPipelineDir();
      const results = processAllBranches([], pipelineDir, 'test');
      assert.deepStrictEqual(results, []);
    });

    test('should handle null/undefined branches', () => {
      pipelineDir = createTestPipelineDir();
      assert.deepStrictEqual(processAllBranches(null, pipelineDir, 'test'), []);
      assert.deepStrictEqual(processAllBranches(undefined, pipelineDir, 'test'), []);
    });
  });
});
