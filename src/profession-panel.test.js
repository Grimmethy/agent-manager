'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { renderProfessionRow, mountProfessionRows } = require('./profession-panel.js');
const state = require('./profession-state.js');

const SRC = fs.readFileSync(path.join(__dirname, 'profession-panel.js'), 'utf8');

function fakeContainer() {
  return {
    innerHTML: '',
    handler: null,
    addEventListener(type, fn) {
      if (type === 'click') this.handler = fn;
    },
  };
}

function clickOn(container, action, profession) {
  const attrs = { 'data-action': action, 'data-profession': profession };
  container.handler({ target: { getAttribute: (k) => (k in attrs ? attrs[k] : null) } });
}

function fakeWatch() {
  const made = [];
  const watch = (target, listener) => {
    const w = {
      target,
      listener,
      handlers: {},
      closed: false,
      on(ev, fn) {
        this.handlers[ev] = fn;
      },
      close() {
        this.closed = true;
      },
    };
    made.push(w);
    return w;
  };
  return { watch, made };
}

test('row markup keeps the count box on one line at 375px', () => {
  const html = renderProfessionRow({ profession: 'coder', on: true, count: 2, lastGoodCount: 2 }, false);
  assert.ok(html.includes('flex-wrap: nowrap'));
  assert.ok(html.includes('>+</button>'));
  assert.ok(html.includes('>-</button>'));
});

test('default count is 0 when absent', () => {
  const html = renderProfessionRow({ profession: 'coder', on: true }, false);
  assert.ok(html.includes('>0</span>'));
});

test('lane still on note appears only when laneStill is true', () => {
  const s = { profession: 'coder', on: false, count: 0, lastGoodCount: 0, updatedAt: 1700000000000 };
  assert.ok(renderProfessionRow(s, true).includes('lane still on since'));
  assert.ok(!renderProfessionRow(s, false).includes('lane still on since'));
});

test('refused state shows reason and lastGoodCount', () => {
  const s = {
    profession: 'coder',
    on: true,
    count: 2,
    lastGoodCount: 2,
    reason: 'could not write profession state: EACCES',
  };
  const html = renderProfessionRow(s, false);
  assert.ok(html.includes('EACCES'));
  assert.ok(html.includes('last good count 2'));
});

test('panel source has no timers, polling loops, or local model calls', () => {
  const banned = ['set' + 'Interval', 'set' + 'Timeout', 'while' + '(true)', 'local' + '-client', '/api/' + 'generate', '/api/' + 'chat'];
  for (const b of banned) assert.ok(!SRC.includes(b), `found ${b}`);
});

test('state module exposes laneStillOn for the mount', () => {
  assert.strictEqual(typeof state.laneStillOn, 'function');
});

test('cost confirm holds the write until confirm', () => {
  const writes = [];
  const store = { coder: { profession: 'coder', on: true, count: 3, lastGoodCount: 3, updatedAt: null } };
  const container = fakeContainer();
  const { watch, made } = fakeWatch();
  mountProfessionRows(container, {
    registry: [{ profession: 'coder' }],
    getState: (p) => store[p],
    setProfessionSwitch: () => ({ ok: true }),
    setProfessionCount: (p, n) => {
      writes.push(n);
      return { ok: true };
    },
    laneStillOn: () => false,
    statePath: '/tmp/panel-test-state.json',
    heartbeatDir: '/tmp/panel-test-heartbeats',
    watch,
  });
  clickOn(container, 'plus', 'coder');
  assert.deepStrictEqual(writes, []);
  assert.ok(container.innerHTML.includes(`data-action='confirm'`));
  clickOn(container, 'confirm', 'coder');
  assert.deepStrictEqual(writes, [4]);
  assert.strictEqual(made.length, 2);
  assert.strictEqual(made[0].target, '/tmp/panel-test-state.json');
});

test('cancel keeps the last good count and writes nothing', () => {
  const writes = [];
  const store = { coder: { profession: 'coder', on: true, count: 3, lastGoodCount: 3, updatedAt: null } };
  const container = fakeContainer();
  const { watch } = fakeWatch();
  mountProfessionRows(container, {
    registry: [{ profession: 'coder' }],
    getState: (p) => store[p],
    setProfessionSwitch: () => ({ ok: true }),
    setProfessionCount: (p, n) => {
      writes.push(n);
      return { ok: true };
    },
    laneStillOn: () => false,
    watch,
  });
  clickOn(container, 'plus', 'coder');
  clickOn(container, 'cancel', 'coder');
  assert.deepStrictEqual(writes, []);
  assert.ok(!container.innerHTML.includes(`data-action='confirm'`));
});

test('watcher error closes that watcher, logs, and keeps user refresh working', () => {
  const logs = [];
  const writes = [];
  const container = fakeContainer();
  const { watch, made } = fakeWatch();
  const panel = mountProfessionRows(container, {
    registry: [{ profession: 'coder' }],
    getState: () => ({ on: true, count: 1, lastGoodCount: 1 }),
    setProfessionSwitch: () => ({ ok: true }),
    setProfessionCount: (p, n) => {
      writes.push(n);
      return { ok: true };
    },
    laneStillOn: () => false,
    statePath: '/tmp/panel-test-state.json',
    watch,
    log: (m) => logs.push(m),
  });
  made[0].handlers.error(new Error('boom'));
  assert.ok(made[0].closed);
  assert.strictEqual(logs.length, 1);
  clickOn(container, 'plus', 'coder');
  assert.deepStrictEqual(writes, [2]);
  panel.close();
});

const BROWSER_PATH = path.join(__dirname, '..', 'python', 'dashboard', 'static', 'js', 'profession-panel.js');

test('browser copy is byte-identical to the src module', () => {
  const browserSrc = fs.readFileSync(BROWSER_PATH, 'utf8');
  assert.strictEqual(browserSrc, SRC);
});

test('browser copy evaluates with no require or module and mounts', () => {
  const vm = require('node:vm');
  const code = fs.readFileSync(BROWSER_PATH, 'utf8');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'profession-panel.js' });
  assert.strictEqual(typeof sandbox.mountProfessionRows, 'function');
  const container = fakeContainer();
  const panel = sandbox.mountProfessionRows(container, {
    registry: [{ profession: 'coder' }],
    getState: () => ({ on: true, count: 1, lastGoodCount: 1 }),
    setProfessionSwitch: () => ({ ok: true }),
    setProfessionCount: () => ({ ok: true }),
    laneStillOn: () => false,
    watch: () => null,
  });
  assert.strictEqual(typeof panel.refresh, 'function');
  panel.refresh();
});
