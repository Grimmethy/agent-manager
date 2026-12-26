'use strict';
// Run: node --test python/dashboard/static/js/queue-tab-archive-dependents.test.js
// postTaskAction says which tasks keep waiting after an archive (routes/task.py answers dependents and dependentsReleased).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load(answer) {
  const toasts = [];
  const page = {
    console, URLSearchParams, DESIGN_DECISION_REASONS: [], activeTab: 'blocked', confirm: () => true,
    showToast: (m, kind) => toasts.push([m, kind]), renderMain: async () => {},
    fetch: async () => ({ ok: true, json: async () => answer() }),
  };
  vm.createContext(page);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'queue-tab.js'), 'utf8'), page);
  page.renderQueueTab = async () => {};   // queue-tab.js defines the real one; the list is not under test
  return { page, toasts };
}

test('an archive that keeps dependents waiting names them in a toast', async () => {
  const { page, toasts } = load(() => ({ id: 'a', archived: true, disposition: null, dependents: ['b-1', 'c-2'], dependentsReleased: false }));
  await page.postTaskAction('blocked', 'a', 'archive', null, undefined, 'x');
  assert.equal(toasts.length, 1);
  assert.match(toasts[0][0], /2 task\(s\) wait on it and keep waiting: b-1, c-2/);
});

test('a release is said, a long list is cut, and an archive with no dependents says nothing extra', async () => {
  let t = load(() => ({ dependents: ['a', 'b', 'c', 'd', 'e'], dependentsReleased: true }));
  await t.page.postTaskAction('blocked', 'z', 'archive', null, undefined, 'x');
  assert.match(t.toasts[0][0], /Released: a, b, c and 2 more\./);
  t = load(() => ({ id: 'z', archived: true, disposition: 'abandoned' }));
  await t.page.postTaskAction('blocked', 'z', 'archive', null, undefined, 'x');
  assert.deepEqual(t.toasts, []);
});

test('other actions and an unreadable answer say nothing extra and do not fail', async () => {
  let t = load(() => ({ dependents: ['a'], dependentsReleased: false }));
  await t.page.postTaskAction('blocked', 'z', 'requeue', null, undefined, 'x');
  assert.deepEqual(t.toasts, []);
  t = load(() => ({ dependents: 'oops' }));
  await t.page.postTaskAction('blocked', 'z', 'archive', null, undefined, 'x');
  assert.deepEqual(t.toasts, []);
  t = load(() => { throw new Error('not json'); });
  await t.page.postTaskAction('blocked', 'z', 'archive', null, undefined, 'x');
  assert.deepEqual(t.toasts, []);
});
