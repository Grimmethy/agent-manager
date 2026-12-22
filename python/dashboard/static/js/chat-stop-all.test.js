'use strict';

// Stop all on the host page: the list, the confirm line, and one call to the chat plugin's existing per-chat stop route for each listed chat.
// Fakes only: a tiny fake DOM and a fake fetch; nothing here reaches a network or stops a real chat.
// Run: node --test python/dashboard/static/js/chat-stop-all.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'chat-layout-controls.js'), 'utf8');
const HTML = fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'index.html'), 'utf8');

function mkEl(tag) {
  const cls = new Set();
  const el = { tag, children: [], dataset: {}, disabled: false, hidden: false, textContent: '',
    classList: { contains: (c) => cls.has(c), toggle: (c, f) => { const on = f === undefined ? !cls.has(c) : f; on ? cls.add(c) : cls.delete(c); return on; } },
    appendChild(c) { el.children.push(c); return c; }, remove() {}, querySelector: () => null, querySelectorAll: () => [] };
  Object.defineProperty(el, 'className', { get: () => [...cls].join(' '), set: (v) => { cls.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => cls.add(c)); } });
  return el;
}
const doc = { createElement: mkEl };
const ctx = () => vm.createContext({ console });
function pure() { const c = ctx(); vm.runInContext(SRC, c); return c; }
const J = (v) => JSON.parse(JSON.stringify(v));
const STATE = (toStop) => ({ flags: { showAllChats: true, showMinis: true }, source: 'saved', warning: null, toStop, stopCount: toStop.length });

test('ids: only a 200 with a toStop array is trusted; non-string entries are dropped; anything else says why and lists nothing', () => {
  const c = pure();
  const f = (s, b) => J(vm.runInContext('chatStopAllIds(' + JSON.stringify(s) + ',' + JSON.stringify(b) + ')', c));
  assert.deepEqual(f(200, STATE(['a', 'b'])), { ids: ['a', 'b'], note: null });
  assert.deepEqual(f(200, STATE([])), { ids: [], note: null });
  assert.deepEqual(f(200, { toStop: ['a', 3, '', null, 'b'] }).ids, ['a', 'b']);
  for (const [s, b, why] of [[503, null, 'HTTP 503'], [0, null, 'no answer from the chat plugin'], [200, {}, 'HTTP 200'], [200, { toStop: 'a' }, 'HTTP 200'], [500, STATE(['a']), 'HTTP 500']]) {
    assert.deepEqual(f(s, b), { ids: null, note: 'Could not list the running chats (' + why + ').' });
  }
});

test('text: names the count and every listed chat; none running says so', () => {
  const c = pure();
  const t = (ids) => vm.runInContext('chatStopAllText(' + JSON.stringify(ids) + ')', c);
  assert.equal(t([]), 'No chat is running.');
  assert.equal(t(['a']), 'Stop 1 running chat? a.');
  assert.equal(t(['a', 'b']), 'Stop 2 running chats? a, b.');
});

test('summary: counts stopping and already-finished chats and names each one that could not be stopped', () => {
  const c = pure();
  const s = (r) => vm.runInContext('chatStopAllSummary(' + JSON.stringify(r) + ')', c);
  assert.equal(s([{ id: 'a', status: 200 }]), 'Stopping 1 chat.');
  assert.equal(s([{ id: 'a', status: 200 }, { id: 'b', status: 200 }, { id: 'c', status: 404 }]), 'Stopping 2 chats; 1 had already finished.');
  assert.equal(s([{ id: 'a', status: 500 }, { id: 'b', status: 0 }]), 'could not stop a (HTTP 500); could not stop b (no answer from the chat plugin).');
  assert.equal(s([]), 'Nothing to stop.');
});

// ---- the bar ----

function world({ toStop = ['a', 'b'], getStatus = 200, stopAnswers = {} } = {}) {
  const c = ctx(); vm.runInContext(SRC, c);
  const calls = []; const live = { toStop };
  const fetchFn = async (url, opts) => {
    calls.push({ url, method: opts.method });
    if (opts.method === 'GET') return { status: getStatus, json: async () => STATE(live.toStop) };
    const id = decodeURIComponent(url.split('/api/chat/')[1].replace('/stop', ''));
    const a = stopAnswers[id];
    if (a === 'throw') throw new Error('down');
    return { status: a === undefined ? 200 : a, json: async () => ({}) };
  };
  const aside = mkEl('aside');
  const bar = vm.runInContext('mountChatLayoutControls', c)(aside, { proxyBase: '/api/plugins/p/proxy', doc, fetchFn, getFrame: () => null });
  const [chatsBtn, minisBtn, note, stopBtn, confirmBox] = bar.bar.children;
  const [confirmText, yesBtn, noBtn] = confirmBox.children;
  const settle = () => new Promise((r) => setImmediate(r));
  const stops = () => calls.filter((x) => x.method === 'POST').map((x) => x.url);
  return { bar, chatsBtn, minisBtn, note, stopBtn, confirmBox, confirmText, yesBtn, noBtn, calls, settle, stops, live };
}

test('the bar has a Stop all button and a hidden confirm row, and the existing buttons keep their places', async () => {
  const w = world(); await w.settle();
  assert.equal(w.chatsBtn.className, 'secondary layout-chats'); assert.equal(w.minisBtn.className, 'secondary layout-minis');
  assert.equal(w.stopBtn.textContent, 'Stop all'); assert.equal(w.confirmBox.hidden, true);
  assert.equal(w.noBtn.textContent, 'Cancel');
});

test('tapping Stop all lists the running chats and asks on the page; nothing is stopped yet', async () => {
  const w = world({ toStop: ['a', 'b'] }); await w.settle();
  await w.stopBtn.onclick();
  assert.equal(w.confirmBox.hidden, false);
  assert.equal(w.confirmText.textContent, 'Stop 2 running chats? a, b.');
  assert.equal(w.yesBtn.textContent, 'Stop 2');
  assert.deepEqual(w.stops(), []);
  assert.equal(w.stopBtn.disabled, false);
});

test('Confirm calls the per-chat stop route once for each listed chat, in order, and reports the answer', async () => {
  const w = world({ toStop: ['a', 'b c'] }); await w.settle();
  await w.stopBtn.onclick(); await w.yesBtn.onclick();
  assert.deepEqual(w.stops(), ['/api/plugins/p/proxy/api/chat/a/stop', '/api/plugins/p/proxy/api/chat/b%20c/stop']);
  assert.ok(w.calls.filter((x) => x.method === 'POST').every((x) => x.method === 'POST'));
  assert.equal(w.note.textContent, 'Stopping 2 chats.');
  assert.equal(w.confirmBox.hidden, true); assert.equal(w.yesBtn.disabled, false);
});

test('Cancel stops nothing and closes the row', async () => {
  const w = world(); await w.settle();
  await w.stopBtn.onclick(); w.noBtn.onclick();
  assert.equal(w.confirmBox.hidden, true); assert.deepEqual(w.stops(), []);
});

test('a chat that already finished (404) and one with no answer do not stop the loop; each is named', async () => {
  const w = world({ toStop: ['a', 'b', 'c'], stopAnswers: { a: 404, b: 'throw' } }); await w.settle();
  await w.stopBtn.onclick(); await w.yesBtn.onclick();
  assert.equal(w.stops().length, 3);
  assert.equal(w.note.textContent, 'Stopping 1 chat; 1 had already finished; could not stop b (no answer from the chat plugin).');
});

test('nothing running says so and shows no confirm row; an unreadable list says why and stops nothing', async () => {
  const w = world({ toStop: [] }); await w.settle();
  await w.stopBtn.onclick();
  assert.equal(w.note.textContent, 'No chat is running.'); assert.equal(w.confirmBox.hidden, true);
  const u = world({ getStatus: 503 }); await u.settle();
  await u.stopBtn.onclick();
  assert.equal(u.note.textContent, 'Could not list the running chats (HTTP 503).');
  assert.equal(u.confirmBox.hidden, true); assert.deepEqual(u.stops(), []);
});

test('only the chats listed when the row was shown are stopped, and the buttons are off while it runs', async () => {
  const w = world({ toStop: ['a'] }); await w.settle();
  await w.stopBtn.onclick();
  const p = w.yesBtn.onclick();
  assert.equal(w.stopBtn.disabled, true); assert.equal(w.chatsBtn.disabled, true); assert.equal(w.yesBtn.disabled, true); assert.equal(w.noBtn.disabled, true);
  await p;
  assert.deepEqual(w.stops(), ['/api/plugins/p/proxy/api/chat/a/stop']);
  assert.equal(w.stopBtn.disabled, false);
});

test('a second tap that finds nothing running removes the old list from the screen instead of leaving it to be confirmed', async () => {
  const w = world({ toStop: ['a', 'b'] }); await w.settle();
  await w.stopBtn.onclick();
  assert.equal(w.confirmBox.hidden, false);
  w.live.toStop = [];
  await w.stopBtn.onclick();
  assert.equal(w.confirmBox.hidden, true);
  assert.equal(w.note.textContent, 'No chat is running.');
  await w.yesBtn.onclick();
  assert.deepEqual(w.stops(), []);
});

test('the page hides the confirm row when hidden and puts the note last', () => {
  assert.match(HTML, /\.stopall-confirm\[hidden\]\s*\{\s*display:\s*none/);
  assert.match(HTML, /\.layout-note\s*\{\s*order:\s*9/);
});

test('the file has no native dialog and no second stop path: the only stop URL is the plugin route', () => {
  assert.doesNotMatch(SRC, /\b(confirm|alert|prompt)\s*\(/);
  assert.equal((SRC.match(/\/stop'/g) || []).length, 1);
});
