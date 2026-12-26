'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

// The picker reads these shared globals at call time; stub the ones it needs.
global.escapeHtml = (s) => String(s);
global.escapeAttr = (s) => String(s);
global.hubTag = (h) => String(h);
global.rankBadge = () => ({ text: '' });

const { buildTaskPickerHtml } = require('./worker-task-picker.js');

test('a failed assignable-tasks fetch renders the failure marker, not the normal empty prompt', () => {
  const html = buildTaskPickerHtml({ instanceId: 'worker-1' }, [], '', true);
  assert.match(html, /couldn't load tasks/);
  assert.doesNotMatch(html, /\(assign a task…\)/);
});

test('a successful fetch with zero tasks still renders the normal empty prompt', () => {
  const html = buildTaskPickerHtml({ instanceId: 'worker-1' }, [], '', false);
  assert.match(html, /\(assign a task…\)/);
  assert.doesNotMatch(html, /couldn't load tasks/);
});
