'use strict';
// Run: node --test python/dashboard/static/js/queue-tab-requeue-resumes.test.js
// postTaskAction keeps the requeue response's `resumes` note (trimmed, strings only) for the card, and only for requeue.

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

test('a requeue response resumes note is kept trimmed for the card', async () => {
  const { page, toasts } = load(() => ({ id: 'a', resumes: '  step 2  ' }));
  await page.postTaskAction('blocked', 'a', 'requeue', null, undefined, 'x');
  assert.equal(page.requeueResumes['a'], 'step 2');
  assert.deepEqual(toasts, []);
});

test('an archive response resumes string is not kept -- only requeue sets the card note', async () => {
  const { page, toasts } = load(() => ({ id: 'a', resumes: 'step 2', dependents: [] }));
  await page.postTaskAction('blocked', 'a', 'archive', null, undefined, 'x');
  assert.equal(Object.prototype.hasOwnProperty.call(page.requeueResumes, 'a'), false);
  assert.deepEqual(toasts, []);
});

test('a non-string resumes on a requeue response leaves no card note and shows no error toast', async () => {
  const { page, toasts } = load(() => ({ id: 'a', resumes: 42 }));
  await page.postTaskAction('blocked', 'a', 'requeue', null, undefined, 'x');
  assert.equal(Object.prototype.hasOwnProperty.call(page.requeueResumes, 'a'), false);
  assert.deepEqual(toasts, []);
});

test('an empty or blank resumes string leaves no card note', async () => {
  const { page, toasts } = load(() => ({ id: 'a', resumes: '   ' }));
  await page.postTaskAction('blocked', 'a', 'requeue', null, undefined, 'x');
  assert.equal(Object.prototype.hasOwnProperty.call(page.requeueResumes, 'a'), false);
  assert.deepEqual(toasts, []);
});
