// Tests for the in-page project-switch confirmation in brain-dump-and-second-brain.js
// (confirmProjectSwitch + handleSetActiveProject). Run: node --test python/dashboard/static/js/switch-confirm.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('./brain-dump-and-second-brain.js', import.meta.url), 'utf8');
const start = src.indexOf('function confirmProjectSwitch(');
const end = src.indexOf('// "Create GitHub Project" action');
assert.ok(start > 0 && end > start, 'switch handler region found');
const region = src.slice(start, end);

function makeEl(tag) {
  const el = {
    tag, children: [], listeners: {}, style: {}, parent: null, attrs: {},
    appendChild(c) { c.parent = el; el.children.push(c); return c; },
    addEventListener(t, f) { (el.listeners[t] = el.listeners[t] || []).push(f); },
    setAttribute(k, v) { el.attrs[k] = v; },
    remove() { if (el.parent) el.parent.children = el.parent.children.filter((c) => c !== el); el.parent = null; },
    focus() {},
  };
  return el;
}

function setup() {
  const body = makeEl('body');
  const docListeners = {};
  const document = {
    body,
    createElement: makeEl,
    addEventListener(t, f) { (docListeners[t] = docListeners[t] || []).push(f); },
    removeEventListener(t, f) { docListeners[t] = (docListeners[t] || []).filter((x) => x !== f); },
  };
  const find = (id, n = body) => {
    if (n.id === id) return n;
    for (const c of n.children) { const r = find(id, c); if (r) return r; }
    return null;
  };
  const calls = [];
  let confirmCalls = 0;
  const noConfirm = () => { confirmCalls++; throw new Error('native confirm used'); };
  const ctx = {
    document,
    window: { confirm: noConfirm },
    confirm: noConfirm,
    alert() {},
    loadSecondBrainBrowser: async () => {},
    fetch: async (url, opts) => {
      calls.push({ url, body: opts && opts.body ? JSON.parse(opts.body) : null });
      return { ok: true, json: async () => ({}) };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(region, ctx);
  const click = (el) => (el.listeners.click || []).forEach((f) => f({ target: el }));
  const key = (k) => (docListeners.keydown || []).slice().forEach((f) => f({ key: k }));
  return { ctx, find, calls, click, key, body, docListeners, getConfirmCalls: () => confirmCalls };
}

const btn = () => ({ disabled: false, textContent: '' });

test('confirm ticked: stop then start with includeApply true, skipPush false', async () => {
  const t = setup();
  const p = t.ctx.handleSetActiveProject(btn(), '/repos/x');
  assert.equal(t.find('switch-confirm-path').textContent, '/repos/x');
  assert.equal(t.find('switch-apply-checkbox').checked, true);
  t.click(t.find('switch-confirm-ok'));
  await p;
  assert.deepEqual(t.calls.map((c) => c.url), ['/api/pipeline/stop', '/api/pipeline/start']);
  assert.equal(t.calls[1].body.includeApply, true);
  assert.equal(t.calls[1].body.skipPush, false);
  assert.equal(t.calls[1].body.path, '/repos/x');
  assert.equal(t.getConfirmCalls(), 0);
  assert.equal(t.find('switch-confirm-overlay'), null);
});

test('confirm unticked: includeApply false', async () => {
  const t = setup();
  const p = t.ctx.handleSetActiveProject(btn(), '/repos/x');
  t.find('switch-apply-checkbox').checked = false;
  t.click(t.find('switch-confirm-ok'));
  await p;
  assert.equal(t.calls[1].url, '/api/pipeline/start');
  assert.equal(t.calls[1].body.includeApply, false);
  assert.equal(t.calls[1].body.skipPush, true);
});

test('cancel, backdrop and Escape post nothing and clean up', async () => {
  for (const how of ['cancel', 'backdrop', 'escape']) {
    const t = setup();
    const p = t.ctx.handleSetActiveProject(btn(), '/repos/x');
    if (how === 'cancel') t.click(t.find('switch-confirm-cancel'));
    else if (how === 'backdrop') t.click(t.find('switch-confirm-overlay'));
    else t.key('Escape');
    await p;
    assert.equal(t.calls.length, 0, how);
    assert.equal(t.find('switch-confirm-overlay'), null, how);
    assert.equal((t.docListeners.keydown || []).length, 0, how);
    assert.equal(t.getConfirmCalls(), 0, how);
  }
});

test('handler no longer calls native confirm(', () => {
  assert.doesNotMatch(region, /(^|[^A-Za-z.])confirm\(/m);
});
