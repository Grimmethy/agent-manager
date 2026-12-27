'use strict';
// Run: node --test python/dashboard/static/js/task-detail-modal-load-note.test.js
// openTaskAnywhere shows a failed load as a note inside the task modal and never calls a native alert/confirm/prompt.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, 'task-detail-modal.js'), 'utf8');
const code = src.slice(src.indexOf('async function openTaskAnywhere('), src.indexOf('function closeDetail()'));

function load(fetchJson) {
  const calls = { alert: 0, rendered: [] };
  const backdrop = { open: false, classList: { add: (c) => { if (c === 'open') backdrop.open = true; } } };
  const content = { innerHTML: '' };
  const ctx = {
    alert: () => { calls.alert += 1; },
    confirm: () => { calls.alert += 1; },
    prompt: () => { calls.alert += 1; },
    document: { getElementById: (id) => (id === 'modal-backdrop' ? backdrop : id === 'modal-content' ? content : null) },
    fetchJson,
    renderTaskDetailModal: (t) => calls.rendered.push(t),
    escapeHtml: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'),
    encodeURIComponent,
  };
  vm.createContext(ctx);
  vm.runInContext(code + '\nthis.open = openTaskAnywhere;', ctx);
  return { ctx, calls, backdrop, content };
}

test('a failed load shows an inline note in the modal and calls no alert', async () => {
  const { ctx, calls, backdrop, content } = load(async () => { throw new Error('/api/task-anywhere/x -> 404'); });
  await ctx.open('x');
  assert.equal(calls.alert, 0);
  assert.equal(backdrop.open, true);
  assert.match(content.innerHTML, /id="task-load-error"/);
  assert.match(content.innerHTML, /Could not load task details: \/api\/task-anywhere\/x -&gt;|Could not load task details: \/api\/task-anywhere\/x -> 404/);
  assert.deepEqual(calls.rendered, []);
});

test('a task id with markup is escaped in the note', async () => {
  const { ctx, content } = load(async () => { throw new Error('<b>bad</b>'); });
  await ctx.open('<i>x</i>');
  assert.doesNotMatch(content.innerHTML, /<b>bad/);
  assert.doesNotMatch(content.innerHTML, /<i>x/);
});

test('a successful load renders the task and shows no note', async () => {
  const { ctx, calls, content } = load(async () => ({ id: 't1' }));
  await ctx.open('t1');
  assert.deepEqual(calls.rendered, [{ id: 't1' }]);
  assert.equal(content.innerHTML, '');
  assert.equal(calls.alert, 0);
});
