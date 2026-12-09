'use strict';

// Run: node --test python/dashboard/static/js/test/queue-tab.test.js

const test = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

// Load queue-tab.js into a sandbox to test taskActionBody and postTaskAction
const queueTabPath = path.join(__dirname, '..', 'queue-tab.js');
const queueTabCode = fs.readFileSync(queueTabPath, 'utf8');

// Create a minimal browser-like context with all dependencies queue-tab.js needs
const ctx = vm.createContext({
  console,
  setInterval: () => 0,
  setTimeout: () => 0,
  document: {
    getElementById: () => null,
    querySelector: () => null,
  },
  window: {},
  localStorage: {},
  fetch: async () => ({ ok: true }),
  showToast: () => {},
  DESIGN_DECISION_REASONS: ['design-decision', 'review-exhausted', 'decompose-plan-rejected', 'apply-failed'],
  QUEUE_PAGE_SIZE: 50,
  queueLoadedCount: {},
  renderQueueProjectFilter: () => {},
});

// Run the script in the sandbox
vm.runInContext(queueTabCode, ctx, { filename: 'queue-tab.js' });

test('taskActionBody: adds project to body when project is provided', () => {
  const body = { action: 'confirm' };
  const project = 'frontend';
  const result = ctx.taskActionBody(body, project);
  assert.deepEqual(result, { action: 'confirm', project: 'frontend' });
});

test('taskActionBody: returns body unchanged when project is falsy', () => {
  const body = { action: 'confirm' };
  const result = ctx.taskActionBody(body, null);
  assert.deepEqual(result, { action: 'confirm' });
});

test('taskActionBody: returns null when body is falsy and project is falsy', () => {
  const result = ctx.taskActionBody(null, null);
  assert.equal(result, null);
});

test('taskActionBody: preserves existing body fields', () => {
  const body = { action: 'requeue', force: true };
  const project = 'backend';
  const result = ctx.taskActionBody(body, project);
  assert.deepEqual(result, { action: 'requeue', force: true, project: 'backend' });
});

test('taskActionBody: sentinel project "active" is preserved', () => {
  const body = { action: 'confirm' };
  const project = 'active';
  const result = ctx.taskActionBody(body, project);
  assert.deepEqual(result, { action: 'confirm', project: 'active' });
});

test('postTaskAction: sends project in body for confirm action', async () => {
  let capturedBody = null;
  ctx.fetch = async (url, opts) => {
    capturedBody = JSON.parse(opts.body);
    return { ok: true };
  };

  await ctx.postTaskAction('pending', 'T1', 'confirm', null, undefined, 'frontend');

  assert.ok(capturedBody, 'body should be captured');
  assert.equal(capturedBody.project, 'frontend');
});

test('postTaskAction: sends project in body for requeue action', async () => {
  let capturedBody = null;
  ctx.fetch = async (url, opts) => {
    capturedBody = JSON.parse(opts.body);
    return { ok: true };
  };

  await ctx.postTaskAction('pending', 'T2', 'requeue', null, undefined, 'backend');

  assert.ok(capturedBody, 'body should be captured');
  assert.equal(capturedBody.project, 'backend');
});

test('postTaskAction: sends project in body for archive action', async () => {
  let capturedBody = null;
  ctx.fetch = async (url, opts) => {
    capturedBody = JSON.parse(opts.body);
    return { ok: true };
  };

  await ctx.postTaskAction('pending', 'T3', 'archive', null, undefined, 'active');

  assert.ok(capturedBody, 'body should be captured');
  assert.equal(capturedBody.project, 'active');
});

test('postTaskAction: does not send body when project is missing', async () => {
  let fetchCalled = false;
  ctx.fetch = async () => {
    fetchCalled = true;
    return { ok: true };
  };

  await ctx.postTaskAction('pending', 'T4', 'confirm', null, undefined, null);

  assert.equal(fetchCalled, false, 'fetch should not be called when project is missing');
});
