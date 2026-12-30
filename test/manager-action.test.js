'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { takeAction, ACTIONS, REFUSED_NAMES } = require('../src/manager-action');
const { readChain } = require('../src/chain');

// Fake routes and a history recorder. No live system is reached: every route is a local function.
function fakeRoutes(overrides = {}) {
  const calls = [];
  const history = [];
  const ok = (name) => (task, args) => { calls.push({ name, task, args }); return { ok: true }; };
  const routes = {
    answer: ok('answer'),
    correction: ok('correction'),
    pin: ok('pin'),
    'give-to-idle-lane': ok('give-to-idle-lane'),
    premium: ok('premium'),
    appendHistory: (taskId, event, fields) => history.push({ taskId, event, fields }),
    ...overrides,
  };
  return { routes, calls, history };
}

const task = (extra = {}) => ({ id: 'HUB0001', ...extra });

test('an owner-only question is refused and no route is called', async () => {
  const { routes, calls, history } = fakeRoutes();
  const res = await takeAction({ task: task({ question: { kind: 'money' } }), action: 'answer', reason: 'stall', by: 'dev-manager' }, routes);
  assert.equal(res.ok, false);
  assert.equal(res.refusedBy, 'owner-only');
  assert.match(res.reason, /owner-only:money/);
  assert.equal(calls.length, 0);
  assert.equal(history[0].event, 'manager-action-refused');
});

test('a correction that asks for a smaller cut goes through the route', async () => {
  const { routes, calls, history } = fakeRoutes();
  const res = await takeAction({ task: task(), action: 'correction', reason: 'smaller cut: split into two pieces', by: 'dev-manager' }, routes);
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'correction');
  assert.equal(calls[0].args.reason, 'smaller cut: split into two pieces');
  assert.equal(history[0].event, 'manager-action');
});

test('each refused name is refused with its name in the reason and calls no route', async () => {
  const { ownerOnlyKinds } = readChain();
  const names = [...REFUSED_NAMES, ...ownerOnlyKinds];
  for (const name of names) {
    const { routes, calls } = fakeRoutes();
    const res = await takeAction({ task: task(), action: name, reason: 'r', by: 'dev-manager' }, routes);
    assert.equal(res.ok, false, name);
    assert.ok(res.reason.includes(name), `reason should name ${name}: ${res.reason}`);
    assert.equal(calls.length, 0, name);
  }
  for (const name of ['merge', 'discard', 'archive', 'switch-lane-on']) assert.ok(REFUSED_NAMES.includes(name));
});

test('the closed list has exactly the five dev-manager actions', async () => {
  assert.deepEqual(ACTIONS, ['answer', 'correction', 'pin', 'give-to-idle-lane', 'premium']);
});

test('a route refusal is returned to the caller and recorded in the same call', async () => {
  const { routes, history } = fakeRoutes({ pin: () => ({ ok: false, reason: 'task is not in the pinnable state' }) });
  const res = await takeAction({ task: task(), action: 'pin', reason: 'front of queue', by: 'dev-manager' }, routes);
  assert.equal(res.ok, false);
  assert.equal(res.refusedBy, 'route');
  assert.equal(res.reason, 'task is not in the pinnable state');
  assert.equal(history.length, 1);
  assert.equal(history[0].event, 'manager-action-refused');
  assert.equal(history[0].fields.reason, 'front of queue');
  assert.equal(history[0].fields.by, 'dev-manager');
});

test('a route that throws is recorded as an error and not retried', async () => {
  let n = 0;
  const { routes, history } = fakeRoutes({ premium: () => { n += 1; throw new Error('boom'); } });
  const res = await takeAction({ task: task(), action: 'premium', reason: 'set premium', by: 'dev-manager' }, routes);
  assert.equal(res.ok, false);
  assert.equal(res.refusedBy, 'error');
  assert.equal(n, 1);
  assert.equal(history[0].event, 'manager-action-error');
  assert.equal(history[0].fields.action, 'premium');
  assert.equal(history[0].fields.by, 'dev-manager');
});

test('missing reason or by is refused before any route is called', async () => {
  const { routes, calls } = fakeRoutes();
  assert.equal((await takeAction({ task: task(), action: 'pin', reason: '', by: 'dev-manager' }, routes)).ok, false);
  assert.equal((await takeAction({ task: task(), action: 'pin', reason: 'x', by: '' }, routes)).ok, false);
  assert.equal(calls.length, 0);
});

test('an unreadable chain fails closed and no route is called', async () => {
  const { routes, calls } = fakeRoutes({ readChain: () => { throw new Error('missing'); } });
  const res = await takeAction({ task: task(), action: 'answer', reason: 'r', by: 'dev-manager' }, routes);
  assert.equal(res.ok, false);
  assert.equal(res.refusedBy, 'chain');
  assert.equal(calls.length, 0);
});

test('every refusal and route error records action, reason, and by in history', async () => {
  const { routes, history } = fakeRoutes();
  await takeAction({ task: task(), action: 'merge', reason: 'why', by: 'dev-manager' }, routes);
  await takeAction({ task: task({ question: { kind: 'money' } }), action: 'answer', reason: 'why2', by: 'dev-manager' }, routes);
  assert.equal(history.length, 2);
  for (const h of history) {
    assert.equal(h.event, 'manager-action-refused');
    assert.ok('action' in h.fields && 'reason' in h.fields && 'by' in h.fields);
  }
});

test('an async route resolving ok true is recorded as manager-action', async () => {
  const { routes, history } = fakeRoutes({ pin: async () => ({ ok: true }) });
  const res = await takeAction({ task: task(), action: 'pin', reason: 'front of queue', by: 'dev-manager' }, routes);
  assert.equal(res.ok, true);
  assert.equal(history.length, 1);
  assert.equal(history[0].event, 'manager-action');
});

test('an async route resolving ok false is refused and records no success', async () => {
  const { routes, history } = fakeRoutes({ pin: async () => ({ ok: false, reason: 'not pinnable' }) });
  const res = await takeAction({ task: task(), action: 'pin', reason: 'front of queue', by: 'dev-manager' }, routes);
  assert.equal(res.ok, false);
  assert.equal(res.refusedBy, 'route');
  assert.equal(res.reason, 'not pinnable');
  assert.equal(history.length, 1);
  assert.equal(history[0].event, 'manager-action-refused');
  assert.equal(history.some((h) => h.event === 'manager-action'), false);
});

test('an async route that rejects is recorded as manager-action-error', async () => {
  const { routes, history } = fakeRoutes({ pin: async () => { throw new Error('down'); } });
  const res = await takeAction({ task: task(), action: 'pin', reason: 'front of queue', by: 'dev-manager' }, routes);
  assert.equal(res.ok, false);
  assert.equal(res.refusedBy, 'error');
  assert.equal(history.length, 1);
  assert.equal(history[0].event, 'manager-action-error');
  assert.equal(history.some((h) => h.event === 'manager-action'), false);
});

test('an async route resolving undefined is refused, not recorded as success', async () => {
  const { routes, history } = fakeRoutes({ pin: async () => undefined });
  const res = await takeAction({ task: task(), action: 'pin', reason: 'front of queue', by: 'dev-manager' }, routes);
  assert.equal(res.ok, false);
  assert.equal(res.refusedBy, 'route');
  assert.equal(history.some((h) => h.event === 'manager-action'), false);
});
