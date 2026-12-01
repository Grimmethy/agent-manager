'use strict';

/**
 * tests/stuck-list-sort.test.js - Tests for sortStuckList.
 *
 * Run: node tests/stuck-list-sort.test.js
 */

const { sortStuckList } = require('../src/stuck-list-sort');

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (condition) {
    passed++;
  } else {
    failed++;
    console.error(`FAIL: ${message}`);
  }
}

function assertEqual(actual, expected, message) {
  if (actual === expected) {
    passed++;
  } else {
    failed++;
    console.error(`FAIL: ${message} - expected ${expected}, got ${actual}`);
  }
}

// Helper to create a calculateWaitingCount mock
function createMockCounter() {
  const counts = {};
  return {
    fn: (taskId, allTasks) => counts[taskId] || 0,
    setCount: (taskId, count) => { counts[taskId] = count; },
  };
}

// Test 1: Sort by waiting count descending
{
  const mock = createMockCounter();
  mock.setCount('task-1', 5);
  mock.setCount('task-2', 2);
  mock.setCount('task-3', 8);

  const tasks = [
    { id: 'task-1', createdAt: 100 },
    { id: 'task-2', createdAt: 200 },
    { id: 'task-3', createdAt: 300 },
  ];

  const sorted = sortStuckList(tasks, mock.fn);
  assertEqual(sorted[0].id, 'task-3', 'first should be highest count');
  assertEqual(sorted[1].id, 'task-1', 'second should be middle count');
  assertEqual(sorted[2].id, 'task-2', 'third should be lowest count');
}

// Test 2: Equal counts fall back to creation date
{
  const mock = createMockCounter();
  mock.setCount('task-1', 5);
  mock.setCount('task-2', 5);

  const tasks = [
    { id: 'task-1', createdAt: 100 },
    { id: 'task-2', createdAt: 200 },
  ];

  const sorted = sortStuckList(tasks, mock.fn);
  assertEqual(sorted[0].id, 'task-2', 'newer task should come first on tie');
  assertEqual(sorted[1].id, 'task-1', 'older task should come second on tie');
}

// Test 3: Empty array
{
  const sorted = sortStuckList([], () => 0);
  assertEqual(sorted.length, 0, 'empty array returns empty');
}

// Test 4: Single task
{
  const mock = createMockCounter();
  mock.setCount('task-1', 0);

  const tasks = [{ id: 'task-1', createdAt: 100 }];
  const sorted = sortStuckList(tasks, mock.fn);
  assertEqual(sorted.length, 1, 'single task returns single');
  assertEqual(sorted[0].id, 'task-1', 'single task id matches');
}

// Test 5: Input not mutated
{
  const mock = createMockCounter();
  mock.setCount('task-1', 10);
  mock.setCount('task-2', 5);

  const tasks = [
    { id: 'task-1', createdAt: 100 },
    { id: 'task-2', createdAt: 200 },
  ];
  const original = JSON.parse(JSON.stringify(tasks));

  sortStuckList(tasks, mock.fn);
  assertEqual(JSON.stringify(tasks), JSON.stringify(original), 'input not mutated');
}

// Test 6: Invalid calculateWaitingCount function
{
  const tasks = [
    { id: 'task-1', createdAt: 100 },
    { id: 'task-2', createdAt: 200 },
  ];

  const sorted = sortStuckList(tasks, null);
  assertEqual(sorted.length, 2, 'null fn returns all tasks');
}

console.log(`\nTests run: ${passed + failed}, Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) {
  process.exit(1);
}
