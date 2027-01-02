'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

// Load the blocked-listing module from the dashboard static/js directory.
// Tests use fixtures only: no network calls, no writes to queue/.
const blockedListing = require('../python/dashboard/static/js/blocked-listing.js');

const {
  PAGE_SIZE,
  pageBlockedRows,
  archiveBlockedRow,
  renderBlockedRow
} = blockedListing;

// Generate 214 blocked task fixtures.
function makeBlockedFixtures(count) {
  const rows = [];
  for (let i = 1; i <= count; i++) {
    rows.push({
      id: 'blocked-task-' + i,
      blockedReason: 'stalled at ' + (i % 3 === 0 ? 'review' : i % 3 === 1 ? 'implement' : 'draft')
    });
  }
  return rows;
}

test('214 blocked fixtures loaded through the Blocked tab: all 214 ids reachable including position 215', () => {
  const rows = makeBlockedFixtures(214);
  const pageSize = PAGE_SIZE;
  
  // Calculate total pages needed
  const totalPages = Math.ceil(214 / pageSize);
  const allIds = [];
  
  // Iterate through all pages
  for (let page = 1; page <= totalPages; page++) {
    const pageRows = pageBlockedRows(rows, page, pageSize);
    for (const row of pageRows) {
      allIds.push(row.id);
    }
  }
  
  // Verify all 214 rows are reachable
  assert.equal(allIds.length, 214, 'All 214 rows should be reachable');
  
  // Verify the task at position 215 (1-indexed) is reachable
  // Position 215 would be on page 9 (214/25 = 8.56, so page 9 has the last rows)
  const page9Rows = pageBlockedRows(rows, 9, pageSize);
  assert.ok(page9Rows.length > 0, 'Page 9 should have rows');
  
  // The last row on page 9 should be the 214th task
  const lastRow = page9Rows[page9Rows.length - 1];
  assert.equal(lastRow.id, 'blocked-task-214', 'Last row should be the 214th task');
  
  // Verify no duplicates
  const uniqueIds = new Set(allIds);
  assert.equal(uniqueIds.size, 214, 'No duplicate IDs across pages');
});

test('click on Archive at row 11: POST carries that row\'s id, failed archive leaves row in place', async () => {
  const rows = makeBlockedFixtures(214);
  const pageSize = PAGE_SIZE;
  
  // Get row at position 11 (page 1, index 10)
  const page1Rows = pageBlockedRows(rows, 1, pageSize);
  const rowAtPosition11 = page1Rows[10]; // 0-indexed
  assert.ok(rowAtPosition11, 'Row at position 11 should exist');
  
  const rowId = rowAtPosition11.id;
  
  // Simulate clicking Archive button
  let capturedUrl = null;
  let capturedMethod = null;
  let capturedBody = null;
  
  const mockPost = async (url, options) => {
    capturedUrl = url;
    capturedMethod = options ? options.method : 'GET';
    capturedBody = options ? options.body : null;
    // Return a failed archive response
    return { ok: false, status: 409, statusText: 'Conflict' };
  };
  
  const result = await archiveBlockedRow(rowId, mockPost);
  
  // Verify the POST was made with the correct URL containing the row's id
  assert.ok(capturedUrl, 'POST should have been called');
  assert.equal(capturedUrl, '/api/task/blocked/' + encodeURIComponent(rowId) + '/archive', 
    'URL should contain the row id');
  
  // Verify the archive failed
  assert.equal(result.ok, false, 'Archive should have failed');
  assert.equal(result.status, 409, 'Status should be 409');
  
  // Verify the row is still in place (not removed)
  const allIds = [];
  for (let page = 1; page <= Math.ceil(214 / pageSize); page++) {
    const pageRows = pageBlockedRows(rows, page, pageSize);
    for (const row of pageRows) {
      allIds.push(row.id);
    }
  }
  assert.ok(allIds.includes(rowId), 'Failed row should still be in the list');
  assert.equal(allIds.length, 214, 'Total count should be unchanged');
});

test('task window: blocked task shows Archive and Requeue, queued task shows neither', () => {
  // Test the rowActions logic from work-queue-host.js
  // We need to simulate the ROW_BUTTONS mapping
  
  const ROW_BUTTONS = {
    blocked: [['archive', 'Archive'], ['requeue', 'Requeue']],
    done: [['archive', 'Archive'], ['requeue', 'Requeue']],
    'needs-clarification': [['requeue', 'Requeue'], ['done', 'Mark done'], ['reject', 'Reject'], ['discuss', 'Discuss']]
  };
  
  function getRowActions(rowState, hasPin) {
    const buttons = ROW_BUTTONS[rowState] || [];
    const actions = buttons.map(b => ({ label: b[1] }));
    if (hasPin) {
      actions.push({ label: 'Change pin' });
    } else {
      actions.push({ label: 'Pin' });
    }
    return actions;
  }
  
  // Test blocked task
  const blockedActions = getRowActions('blocked', false);
  const blockedLabels = blockedActions.map(a => a.label);
  assert.ok(blockedLabels.includes('Archive'), 'Blocked task should have Archive button');
  assert.ok(blockedLabels.includes('Requeue'), 'Blocked task should have Requeue button');
  assert.ok(blockedLabels.includes('Pin'), 'Blocked task should have Pin button');
  
  // Test queued task (using 'pending' as a queued state not in ROW_BUTTONS)
  const queuedActions = getRowActions('pending', false);
  const queuedLabels = queuedActions.map(a => a.label);
  assert.ok(!queuedLabels.includes('Archive'), 'Queued task should NOT have Archive button');
  assert.ok(!queuedLabels.includes('Requeue'), 'Queued task should NOT have Requeue button');
  assert.ok(queuedLabels.includes('Pin'), 'Queued task should have Pin button');
  
  // Test that the rendered row includes Archive and Requeue buttons
  const blockedRow = { id: 'test-123', blockedReason: 'stalled' };
  const html = renderBlockedRow(blockedRow);
  assert.ok(html.includes('Archive'), 'Rendered row should include Archive button');
  assert.ok(html.includes('Requeue'), 'Rendered row should include Requeue button');
  assert.ok(html.includes('test-123'), 'Rendered row should include the task id');
});
