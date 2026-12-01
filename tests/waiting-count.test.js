'use strict';

/**
 * tests/waiting-count.test.js - Tests for calculateWaitingCount.
 *
 * Run: node tests/waiting-count.test.js
 */

const { calculateWaitingCount } = require('../src/waiting-count');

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

// Test 1: Single dependent
{
  const allTasks = [
    { id: 'task-1', dependentsDirect: [] },
    { id: 'task-2', dependentsDirect: ['task-1'] },
  ];
  const count = calculateWaitingCount('task-1', allTasks);
  assertEqual(count, 1, 'single dependent');
}

// Test 2: Multiple dependents
{
  const allTasks = [
    { id: 'task-1', dependentsDirect: [] },
    { id: 'task-2', dependentsDirect: ['task-1'] },
    { id: 'task-3', dependentsDirect: ['task-1'] },
    { id: 'task-4', dependentsDirect: ['task-1', 'task-2'] },
  ];
  const count = calculateWaitingCount('task-1', allTasks);
  assertEqual(count, 3, 'multiple dependents');
}

// Test 3: No dependents
{
  const allTasks = [
    { id: 'task-1', dependentsDirect: [] },
    { id: 'task-2', dependentsDirect: [] },
  ];
  const count = calculateWaitingCount('task-1', allTasks);
  assertEqual(count, 0, 'no dependents');
}

// Test 4: Circular dependencies (should not infinite loop)
{
  const allTasks = [
    { id: 'task-1', dependentsDirect: ['task-2'] },
    { id: 'task-2', dependentsDirect: ['task-1'] },
  ];
  const count = calculateWaitingCount('task-1', allTasks);
  assertEqual(count, 1, 'circular dependencies');
}

// Test 5: Empty task list
{
  const count = calculateWaitingCount('task-1', []);
  assertEqual(count, 0, 'empty task list');
}

// Test 6: Invalid prerequisiteId
{
  const allTasks = [
    { id: 'task-1', dependentsDirect: ['task-2'] },
  ];
  const count = calculateWaitingCount('', allTasks);
  assertEqual(count, 0, 'invalid prerequisiteId');
}

// Test 7: Task not in list
{
  const allTasks = [
    { id: 'task-1', dependentsDirect: ['task-2'] },
  ];
  const count = calculateWaitingCount('nonexistent', allTasks);
  assertEqual(count, 0, 'task not in list');
}

console.log(`\nTests run: ${passed + failed}, Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) {
  process.exit(1);
}
