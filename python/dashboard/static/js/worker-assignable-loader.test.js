'use strict';

// worker-assignable-loader.js (task ...-1796124166626): a lane's assign-task list is fetched when its picker is opened, once per
// open, and renderWorkers (workers-tab.js) no longer fetches any list itself.
// Run: node --test python/dashboard/static/js/worker-assignable-loader.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function load() {
  const ctx = vm.createContext({ console: { warn() {} } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'worker-assignable-loader.js'), 'utf8'), ctx, { filename: 'worker-assignable-loader.js' });
  return ctx;
}

function fakeSelect(id) {
  const handlers = {};
  return { dataset: { instanceId: id }, handlers, addEventListener(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); } };
}

test('one open of a lane picker fetches only that lane, once, even when pointerdown, touchstart and focus all fire', async () => {
  const ctx = load();
  const calls = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const fetchFn = async (url) => { calls.push(url); await gate; return { items: [{ id: 't1' }] }; };
  const a = fakeSelect('worker-3090');
  const b = fakeSelect('worker-tuner');
  const root = { querySelectorAll: () => [a, b] };
  const done = [];
  ctx.wireWorkerAssignableOpen(root, fetchFn, (id) => done.push(id));
  a.handlers.pointerdown[0]();
  a.handlers.touchstart[0]();
  a.handlers.focus[0]();
  assert.deepEqual(calls, ['/api/instances/worker-3090/assignable-tasks']);
  assert.equal(ctx.workerAssignableState('worker-3090').loading, true);
  release();
  await ctx.loadWorkerAssignable('worker-3090', fetchFn);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1, 'the later call joined the in-flight fetch');
  assert.deepEqual(done, ['worker-3090']);
  const st = ctx.workerAssignableState('worker-3090');
  assert.equal(st.loading, false);
  assert.equal(st.loaded, true);
  assert.deepEqual(JSON.parse(JSON.stringify(st.items)), [{ id: 't1' }]);
  assert.equal(ctx.workerAssignableState('worker-tuner').loaded, false, 'the other lane was not fetched');
});

test('wireWorkerAssignableOpen is exported as a (root, fetchFn, onDone) function, and one select fires one fetch for all three events', async () => {
  const mod = require('./worker-assignable-loader.js');
  assert.equal(typeof mod.wireWorkerAssignableOpen, 'function');
  assert.equal(mod.wireWorkerAssignableOpen.length, 3);
  const ctx = load();
  const calls = [];
  const sel = fakeSelect('worker-single');
  ctx.wireWorkerAssignableOpen({ querySelectorAll: () => [sel] }, async (url) => { calls.push(url); return { items: [] }; });
  sel.handlers.pointerdown[0]();
  sel.handlers.touchstart[0]();
  sel.handlers.focus[0]();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1);
});

test('opening the picker again fetches the list again', async () => {
  const ctx = load();
  let n = 0;
  const fetchFn = async () => { n += 1; return { items: [{ id: 'v' + n }] }; };
  await ctx.loadWorkerAssignable('worker-3090', fetchFn);
  await ctx.loadWorkerAssignable('worker-3090', fetchFn);
  assert.equal(n, 2);
  assert.equal(ctx.workerAssignableState('worker-3090').items[0].id, 'v2');
});

test('a failed fetch keeps the last list, marks failed, and the next open retries', async () => {
  const ctx = load();
  await ctx.loadWorkerAssignable('worker-3090', async () => ({ items: [{ id: 'old' }] }));
  await ctx.loadWorkerAssignable('worker-3090', async () => { throw new Error('timeout'); });
  let st = ctx.workerAssignableState('worker-3090');
  assert.equal(st.failed, true);
  assert.equal(st.items[0].id, 'old');
  await ctx.loadWorkerAssignable('worker-3090', async () => ({ items: [] }));
  st = ctx.workerAssignableState('worker-3090');
  assert.equal(st.failed, false);
  assert.equal(st.items.length, 0);
});

test('renderWorkers makes no assignable-tasks request on render or poll; it reads the loader cache and wires the open handler', () => {
  const tab = fs.readFileSync(path.join(__dirname, 'workers-tab.js'), 'utf8');
  assert.ok(!/fetchJson\([^)]*assignable-tasks/.test(tab), 'workers-tab.js must not fetch assignable-tasks');
  assert.match(tab, /workerAssignableState\(inst\.instanceId\)/);
  assert.match(tab, /wireWorkerAssignableOpen\(main, fetchJson, onWorkerAssignableLoaded\)/);
});

test('index.html loads the loader before workers-tab.js', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'index.html'), 'utf8');
  const a = html.indexOf('/static/js/worker-assignable-loader.js');
  const b = html.indexOf('/static/js/workers-tab.js');
  assert.ok(a > 0 && b > a);
});

test('the picker says it is loading while the first list is on its way', () => {
  const { buildTaskPickerHtml } = require('./worker-task-picker.js');
  global.escapeAttr = (s) => String(s); global.escapeHtml = (s) => String(s);
  assert.match(buildTaskPickerHtml({ instanceId: 'w' }, [], '', false, true), /\(loading tasks…\)/);
  assert.match(buildTaskPickerHtml({ instanceId: 'w' }, [], '', true, false), /couldn't load tasks, open again to retry/);
  assert.match(buildTaskPickerHtml({ instanceId: 'w' }, [], '', false, false), /\(assign a task…\)/);
});
