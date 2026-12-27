'use strict';
// Run: node --test python/dashboard/static/js/nav-usage.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createNavUsage, NAV_TAB_OPEN_EVENT } = require('./nav-usage.js');

// A fake DOM event target: addEventListener + a fire() helper.
function fakeTarget(extra) {
  const em = new EventEmitter();
  return Object.assign({
    addEventListener: (type, fn) => em.on(type, fn),
    fire: (type, ev) => em.emit(type, ev || {}),
  }, extra || {});
}

function setup(opts) {
  const clock = { t: 1000 };
  const sent = [];
  const o = opts || {};
  const doc = fakeTarget({ visibilityState: 'visible', focused: true });
  doc.hasFocus = () => doc.focused;
  const win = fakeTarget();
  const send = o.send || ((items, meta) => { sent.push({ items, hiding: meta.hiding }); return true; });
  const u = createNavUsage({ now: () => clock.t, send, doc, win, initialTab: o.initialTab });
  u.attach();
  return { clock, sent, doc, win, u };
}
const open = (doc, tabKey) => doc.fire(NAV_TAB_OPEN_EVENT, { detail: { tabKey } });
const total = (sent, key, field) => sent.flatMap((s) => s.items).filter((i) => i.tabKey === key).reduce((n, i) => n + i[field], 0);

test('each dashboard:tab-open counts exactly one open', () => {
  const { doc, sent } = setup();
  open(doc, 'workers');
  open(doc, 'models');
  open(doc, 'workers');
  assert.equal(total(sent, 'workers', 'opens'), 2);
  assert.equal(total(sent, 'models', 'opens'), 1);
});

test('switching tab flushes the old tab\'s visible ms', () => {
  const { doc, sent, clock } = setup();
  open(doc, 'workers');
  clock.t += 1500;
  open(doc, 'models');
  const last = sent[sent.length - 1].items;
  assert.deepEqual(last.find((i) => i.tabKey === 'workers'), { tabKey: 'workers', opens: 0, visibleMs: 1500 });
  assert.equal(last.find((i) => i.tabKey === 'models').opens, 1);
});

test('visible ms accumulates across focus / blur / focus and skips the unfocused gap', () => {
  const { doc, win, sent, clock } = setup();
  open(doc, 'joblist');
  clock.t += 200;
  doc.focused = false; win.fire('blur');
  clock.t += 5000;                          // not visible: must not count
  doc.focused = true; win.fire('focus');
  clock.t += 300;
  doc.focused = false; win.fire('blur');
  assert.equal(total(sent, 'joblist', 'visibleMs'), 500);
});

test('hiding the page flushes via the beacon path', () => {
  const { doc, win, sent, clock } = setup();
  open(doc, 'project');
  clock.t += 700;
  doc.visibilityState = 'hidden'; doc.fire('visibilitychange');
  const last = sent[sent.length - 1];
  assert.equal(last.hiding, true);
  assert.deepEqual(last.items, [{ tabKey: 'project', opens: 0, visibleMs: 700 }]);
  clock.t += 9000;                          // hidden time does not count
  doc.visibilityState = 'visible'; doc.fire('visibilitychange');
  clock.t += 100;
  win.fire('pagehide');
  assert.deepEqual(sent[sent.length - 1].items, [{ tabKey: 'project', opens: 0, visibleMs: 100 }]);
});

test('the initial tab is tracked for visible time without counting an open', () => {
  const { win, sent, clock, doc } = setup({ initialTab: 'project' });
  clock.t += 400;
  doc.focused = false; win.fire('blur');
  assert.deepEqual(sent[0].items, [{ tabKey: 'project', opens: 0, visibleMs: 400 }]);
});

test('a failed send keeps the counts and merges them into the next flush', () => {
  let fail = true;
  const sent = [];
  const { doc } = setup({ send: (items) => { if (fail) return false; sent.push(items); return true; } });
  open(doc, 'workers');
  open(doc, 'workers');
  fail = false;
  open(doc, 'workers');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].find((i) => i.tabKey === 'workers').opens, 3);
});

test('a rejected async send also keeps the counts', async () => {
  let fail = true;
  const sent = [];
  const { u } = setup({ send: (items) => (fail ? Promise.reject(new Error('offline')) : (sent.push(items), Promise.resolve(true))) });
  assert.equal(await u.onTabOpen('models'), false);
  assert.equal(u.pending().models.opens, 1, 'the rejected batch is pending again');
  fail = false;
  await u.onHide();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].find((i) => i.tabKey === 'models').opens, 1);
});

test('nothing to send means no request', () => {
  const { sent, u } = setup();
  assert.equal(u.flush(true), null);
  assert.equal(sent.length, 0);
});

test('the counter uses no timers or polls', () => {
  const src = fs.readFileSync(path.join(__dirname, 'nav-usage.js'), 'utf8');
  assert.doesNotMatch(src, /setInterval|setTimeout|requestAnimationFrame/);
});

test('core-ui.js switchToTab dispatches dashboard:tab-open', () => {
  const src = fs.readFileSync(path.join(__dirname, 'core-ui.js'), 'utf8');
  const body = src.slice(src.indexOf('function switchToTab('), src.indexOf('\n}\n', src.indexOf('function switchToTab(')));
  assert.match(body, /dispatchEvent\(new CustomEvent\('dashboard:tab-open'/);
});
