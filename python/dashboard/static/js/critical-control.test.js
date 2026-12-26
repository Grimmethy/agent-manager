'use strict';

// critical-control.js: what the Critical button in the task modal says and does. Declarations only; the modal's wiring and the load order are checked
// by pinning the real source text below. Run: node --test python/dashboard/static/js/critical-control.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { criticalControlState, criticalNoteText } = require('./critical-control.js');

const TASK = { id: 'adhoc-a-1796000000001', featureSlug: 'feature-a' };

test('nothing critical: the button sets this task', () => {
  const s = criticalControlState(TASK, null);
  assert.deepEqual([s.mode, s.action, s.on, s.label], ['none', 'set', false, '⚐ Set Critical']);
  assert.match(s.title, /Only one task or feature can be critical at a time/);
  assert.equal(criticalNoteText(TASK, null), '');
});

test('this task holds the slot: the button is on and clears it', () => {
  const critical = { type: 'task', id: TASK.id, setBy: 'operator-ui' };
  const s = criticalControlState(TASK, critical);
  assert.deepEqual([s.mode, s.action, s.on, s.label], ['this', 'clear', true, '⚑ Critical (on)']);
  assert.equal(criticalNoteText(TASK, critical), 'set by operator-ui');
  assert.equal(criticalNoteText(TASK, { type: 'task', id: TASK.id }), '');
});

test('its feature holds the slot: the button says so and clears the feature state', () => {
  const critical = { type: 'feature', id: 'feature-a' };
  const s = criticalControlState(TASK, critical);
  assert.deepEqual([s.mode, s.action, s.on], ['feature', 'clear', true]);
  assert.match(s.label, /through its feature/);
  assert.match(s.title, /for all its tasks/);
  assert.equal(criticalNoteText(TASK, critical), 'feature feature-a is critical');
});

test('another task or feature holds the slot: the button still offers Set, and names the holder', () => {
  for (const critical of [{ type: 'task', id: 'adhoc-b-1796000000002' }, { type: 'feature', id: 'feature-b' }]) {
    const s = criticalControlState(TASK, critical);
    assert.deepEqual([s.mode, s.action, s.on], ['other', 'set', false]);
    assert.match(s.title, new RegExp(`Now critical: ${critical.type} ${critical.id}`));
    assert.equal(criticalNoteText(TASK, critical), `critical now: ${critical.type} ${critical.id}`);
  }
  assert.equal(criticalControlState({ id: 'x' }, { type: 'feature', id: 'feature-a' }).mode, 'other', 'a task with no feature is not covered by a critical feature');
  assert.equal(criticalControlState(null, null).mode, 'none');
});

test('the modal draws the button, wires it to the three routes, and shows a refusal where the person clicked; the helper loads before the modal', () => {
  const modal = fs.readFileSync(path.join(__dirname, 'task-detail-modal.js'), 'utf8');
  assert.match(modal, /id="task-critical"/);
  assert.match(modal, /id="task-critical-error"[^>]*role="alert"/);
  assert.match(modal, /wireTaskCriticalControl\(task\);/);
  assert.match(modal, /fetch\('\/api\/critical'\)/);
  assert.match(modal, /fetch\('\/api\/critical\/clear', \{ method: 'POST'/);
  assert.match(modal, /JSON\.stringify\(\{ type: 'task', id: task\.id, by: 'operator-ui' \}\)/);
  assert.match(modal, /if \(res\.status === 409\) \{ showError\(data\.error/);
  const index = fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'index.html'), 'utf8');
  assert.ok(index.indexOf('/static/js/critical-control.js') > 0);
  assert.ok(index.indexOf('/static/js/critical-control.js') < index.indexOf('/static/js/task-detail-modal.js'));
});

test('a rejected initial GET re-enables Set and shows the reason as visible text, not only as a tooltip', async () => {
  const vm = require('node:vm');
  const modal = fs.readFileSync(path.join(__dirname, 'task-detail-modal.js'), 'utf8');
  const start = modal.indexOf('async function wireTaskCriticalControl(');
  const end = modal.indexOf('function stopTaskDetailAutoRefresh()');
  assert.ok(start > 0 && end > start, 'wireTaskCriticalControl is found in the modal source');
  const helpers = fs.readFileSync(path.join(__dirname, 'critical-control.js'), 'utf8');
  const btn = { disabled: true, title: '', className: '', dataset: {}, textContent: '', onclick: null };
  const note = { textContent: '' };
  const errorBox = { textContent: '', style: { display: 'none' } };
  const els = { 'task-critical': btn, 'task-critical-note': note, 'task-critical-error': errorBox };
  const ctx = { document: { getElementById: (id) => els[id] || null }, fetch: async () => { throw new Error('network down'); } };
  vm.createContext(ctx);
  vm.runInContext(helpers + '\n' + modal.slice(start, end), ctx);
  await vm.runInContext('wireTaskCriticalControl({ id: "adhoc-a-1796000000001", featureSlug: "feature-a" })', ctx);
  assert.equal(btn.disabled, false, 'the button is enabled after the failed read');
  assert.equal(typeof btn.onclick, 'function', 'the button click is wired');
  assert.equal(btn.textContent, '⚐ Set Critical');
  assert.equal(errorBox.textContent, 'Could not read the critical slot: network down');
  assert.notEqual(errorBox.style.display, 'none', 'the error line is shown');
  assert.equal(btn.title, 'The critical slot could not be read: network down');
});

test('the Critical button: a refused Set shows the reason under the buttons and re-enables; a failed click re-enables and shows the error', async () => {
  const vm = require('node:vm');
  const modal = fs.readFileSync(path.join(__dirname, 'task-detail-modal.js'), 'utf8');
  const start = modal.indexOf('async function wireTaskCriticalControl(');
  const end = modal.indexOf('function stopTaskDetailAutoRefresh()');
  assert.ok(start > 0 && end > start, 'wireTaskCriticalControl is found in the modal source');
  const helpers = fs.readFileSync(path.join(__dirname, 'critical-control.js'), 'utf8');
  const btn = { disabled: true, title: '', className: '', dataset: {}, textContent: '', onclick: null };
  const note = { textContent: '' };
  const errorBox = { textContent: '', style: { display: 'none' } };
  const els = { 'task-critical': btn, 'task-critical-note': note, 'task-critical-error': errorBox };
  const seen = {};
  let post = null;
  const ctx = {
    document: { getElementById: (id) => els[id] || null },
    showToast: () => {},
    fetch: async (url, opts) => {
      if (!opts) return { ok: true, status: 200, json: async () => ({ ok: true, critical: null }) };
      seen.disabledDuringPost = btn.disabled;
      return post();
    },
  };
  vm.createContext(ctx);
  vm.runInContext(helpers + '\n' + modal.slice(start, end), ctx);
  await vm.runInContext("wireTaskCriticalControl({ id: 'adhoc-a-1796000000001', featureSlug: 'feature-a' })", ctx);
  assert.equal(btn.disabled, false, 'the button is enabled after the initial read');

  post = async () => ({ ok: false, status: 409, json: async () => ({ error: 'another task is critical' }) });
  await btn.onclick();
  assert.equal(seen.disabledDuringPost, true, 'the button is disabled while the request is in flight');
  assert.equal(btn.disabled, false, 'the button is re-enabled after a refusal');
  assert.equal(errorBox.textContent, 'another task is critical', 'the refusal reason is shown as text');
  assert.notEqual(errorBox.style.display, 'none', 'the refusal line is visible');

  post = async () => { seen.errorBeforeFailedPost = errorBox.textContent; throw new Error('network down'); };
  await btn.onclick();
  assert.equal(seen.errorBeforeFailedPost, '', 'the old error line is cleared when a new click starts');
  assert.equal(btn.disabled, false, 'the button is re-enabled after a failed request');
  assert.equal(errorBox.textContent, 'Could not change the critical state: network down');
});

test('a Set click disables the button while the request is in flight, shows a 409 refusal as visible text, and re-enables after a network failure', async () => {
  const vm = require('node:vm');
  const modal = fs.readFileSync(path.join(__dirname, 'task-detail-modal.js'), 'utf8');
  const start = modal.indexOf('async function wireTaskCriticalControl(');
  const end = modal.indexOf('function stopTaskDetailAutoRefresh()');
  assert.ok(start > 0 && end > start, 'wireTaskCriticalControl is found in the modal source');
  const helpers = fs.readFileSync(path.join(__dirname, 'critical-control.js'), 'utf8');
  const btn = { disabled: true, title: '', className: '', dataset: {}, textContent: '', onclick: null };
  const note = { textContent: '' };
  const errorBox = { textContent: '', style: { display: 'none' } };
  const els = { 'task-critical': btn, 'task-critical-note': note, 'task-critical-error': errorBox };
  let release;
  let postMode = 'refuse';
  const ctx = {
    document: { getElementById: (id) => els[id] || null },
    showToast: () => {},
    fetch: async (url, opts) => {
      if (url === '/api/critical' && !opts) return { ok: true, status: 200, json: async () => ({ ok: true, critical: null }) };
      if (url === '/api/critical' && opts && postMode === 'refuse') {
        await new Promise((r) => { release = r; });
        return { ok: false, status: 409, json: async () => ({ error: 'feature feature-b holds the slot', current: { type: 'feature', id: 'feature-b' } }) };
      }
      if (url === '/api/critical' && opts) throw new Error('connection refused');
      throw new Error('unexpected ' + url);
    },
  };
  vm.createContext(ctx);
  vm.runInContext(helpers + '\n' + modal.slice(start, end), ctx);
  await vm.runInContext('wireTaskCriticalControl({ id: "adhoc-a-1796000000001", featureSlug: "feature-a" })', ctx);
  assert.equal(btn.disabled, false, 'the Set button is enabled once the slot is read');

  const pending = btn.onclick();
  assert.equal(btn.disabled, true, 'the button is disabled while the Set request is in flight');
  release();
  await pending;
  assert.equal(errorBox.textContent, 'feature feature-b holds the slot', 'the 409 reason is shown as visible text');
  assert.notEqual(errorBox.style.display, 'none', 'the refusal line is shown');
  assert.equal(btn.disabled, false, 'the button is re-enabled after a 409 refusal');

  postMode = 'network';
  await btn.onclick();
  assert.equal(errorBox.textContent, 'Could not change the critical state: connection refused', 'a network failure is shown as visible text');
  assert.equal(btn.disabled, false, 'the button is re-enabled after a network failure');
});
