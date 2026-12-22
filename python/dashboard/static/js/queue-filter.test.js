'use strict';

// queueFilterQuery: the query-string tail of the queue list request (python/dashboard/static/js/queue-filter.js).
// Run: node --test python/dashboard/static/js/queue-filter.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { queueFilterQuery } = require('./queue-filter.js');

test('All Projects is sent as project=all, not dropped', () => {
  assert.equal(queueFilterQuery('', 'all'), '&project=all');
});

test('the active project and a named project are sent as project=<value>', () => {
  assert.equal(queueFilterQuery('', 'active'), '&project=active');
  assert.equal(queueFilterQuery('', 'inventory-plugin'), '&project=inventory-plugin');
});

test('a task type AND a project are both kept (the project used to be dropped whenever a task type was chosen)', () => {
  assert.equal(queueFilterQuery('brain_dump_sort', 'all'), '&source=brain_dump_sort&project=all');
  assert.equal(queueFilterQuery('brain_dump_sort', 'active'), '&source=brain_dump_sort&project=active');
});

test('a task type alone sends only the task type; nothing set sends nothing', () => {
  assert.equal(queueFilterQuery('x', ''), '&source=x');
  assert.equal(queueFilterQuery('', ''), '');
  assert.equal(queueFilterQuery(undefined, undefined), '');
});

test('values are URL-encoded', () => {
  assert.equal(queueFilterQuery('a b&c', 'p/q'), '&source=a%20b%26c&project=p%2Fq');
});
