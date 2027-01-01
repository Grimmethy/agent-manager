'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

// The picker reads these shared globals at call time; stub the ones it needs.
global.escapeHtml = (s) => String(s);
global.escapeAttr = (s) => String(s);
global.hubTag = (h) => String(h);
global.rankBadge = () => ({ text: '' });
// Stand-in for the loader's loadWorkerAssignable: one call sends one request for that lane.
global.loadWorkerAssignable = (id, fetchFn, onDone) => {
  const p = fetchFn(`/api/instances/${encodeURIComponent(id)}/assignable-tasks`);
  if (typeof onDone === 'function') onDone(id);
  return p;
};

const { buildTaskPickerHtml, wirePickTaskButton } = require('./worker-task-picker.js');

// Fake card: querySelector finds one .task-picker button and records its click listeners.
function fakeCard(hasButton) {
  const btn = { dataset: {}, listeners: [], addEventListener(type, fn) { if (type === 'click') this.listeners.push(fn); }, click() { this.listeners.forEach((fn) => fn()); } };
  return { btn, querySelector: (sel) => (hasButton && sel === '.task-picker' ? btn : null) };
}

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

test('one click on the Pick task button makes exactly one fetch for the worker instance id', () => {
  const calls = [];
  const fetchFn = (url) => { calls.push(url); return Promise.resolve({ items: [] }); };
  const card = fakeCard(true);
  wirePickTaskButton(card, { instanceId: 'worker-1' }, fetchFn, () => {});
  assert.equal(calls.length, 0);
  card.btn.click();
  assert.deepEqual(calls, ['/api/instances/worker-1/assignable-tasks']);
});

test('rendering the picker and re-wiring with no click makes zero fetch calls', () => {
  const calls = [];
  const fetchFn = (url) => { calls.push(url); return Promise.resolve({ items: [] }); };
  buildTaskPickerHtml({ instanceId: 'worker-1' }, [], '', false);
  buildTaskPickerHtml({ instanceId: 'worker-1' }, [], 'pipeline_debrief', false);
  const card = fakeCard(true);
  wirePickTaskButton(card, { instanceId: 'worker-1' }, fetchFn, () => {});
  wirePickTaskButton(card, { instanceId: 'worker-1' }, fetchFn, () => {});
  assert.equal(calls.length, 0);
});

test('a card with no task-picker button is wired without throwing and fetches nothing', () => {
  const calls = [];
  const fetchFn = (url) => { calls.push(url); return Promise.resolve({ items: [] }); };
  assert.doesNotThrow(() => wirePickTaskButton(fakeCard(false), { instanceId: 'worker-1' }, fetchFn, () => {}));
  assert.equal(calls.length, 0);
});

test('the rendered picker HTML contains the task-picker Pick task button', () => {
  const html = buildTaskPickerHtml({ instanceId: 'worker-1' }, [], '', false);
  assert.match(html, /class="task-picker"[^>]*>Pick task</);
});

test('wiring with no card at all (null) does not throw and fetches nothing', () => {
  const calls = [];
  const fetchFn = (url) => { calls.push(url); return Promise.resolve({ items: [] }); };
  assert.doesNotThrow(() => wirePickTaskButton(null, { instanceId: 'worker-1' }, fetchFn, () => {}));
  assert.equal(calls.length, 0);
});

test('a Pick task button with no dataset property still gets its click listener', () => {
  const calls = [];
  const fetchFn = (url) => { calls.push(url); return Promise.resolve({ items: [] }); };
  const btn = { listeners: [], addEventListener(type, fn) { if (type === 'click') this.listeners.push(fn); }, click() { this.listeners.forEach((fn) => fn()); } };
  const card = { querySelector: (sel) => (sel === '.task-picker' ? btn : null) };
  assert.doesNotThrow(() => wirePickTaskButton(card, { instanceId: 'worker-1' }, fetchFn, () => {}));
  btn.click();
  assert.deepEqual(calls, ['/api/instances/worker-1/assignable-tasks']);
});

test('wiring the same Pick task button twice and clicking once makes exactly one fetch', () => {
  const calls = [];
  const fetchFn = (url) => { calls.push(url); return Promise.resolve({ items: [] }); };
  const card = fakeCard(true);
  wirePickTaskButton(card, { instanceId: 'worker-1' }, fetchFn, () => {});
  wirePickTaskButton(card, { instanceId: 'worker-1' }, fetchFn, () => {});
  card.btn.click();
  assert.deepEqual(calls, ['/api/instances/worker-1/assignable-tasks']);
});
