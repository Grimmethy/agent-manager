'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { actionRoutes } = require('./manager-action-routes.js');
const { takeAction } = require('./manager-action.js');

// Each call returns the next scripted reply; an Error reply is thrown (a rejected request).
function fakeRequest(...replies) {
  const calls = [];
  const fn = async (method, path, body) => {
    calls.push({ method, path, body });
    const r = replies.length ? replies.shift() : { status: 200, json: {} };
    if (r instanceof Error) throw r;
    return r;
  };
  fn.calls = calls;
  return fn;
}

// The record reports the folder it sits in (state) to find, as the real find does.
function fakeQueue(records, state = 'blocked') {
  const map = new Map(Object.entries(records));
  return {
    map,
    find: (id) => (map.has(id) ? { data: map.get(id), state, path: `x/${id}.json` } : null),
    update: (id, patch) => {
      if (!map.has(id)) return { updated: false, reason: 'gone' };
      map.set(id, { ...map.get(id), ...patch });
      return { updated: true };
    },
  };
}

function routesWith(request, text = 'hello', queue = fakeQueue({ 'T-1': { id: 'T-1', history: [] } })) {
  return actionRoutes({ text, project: 'P', pipelineDir: 'pd', request, find: queue.find, update: queue.update });
}

test('each of the five actions sends the method, path and body the dashboard routes take', async () => {
  const request = fakeRequest();
  const task = { id: 'T-1' };
  // The answer route needs the record in needs-clarification; the correction route needs it in blocked.
  const asked = routesWith(request, 'hello', fakeQueue({ 'T-1': { id: 'T-1', history: [] } }, 'needs-clarification'));
  const blocked = routesWith(request);
  assert.deepStrictEqual(await asked.answer(task, { reason: 'r', by: 'dm' }), { ok: true });
  assert.deepStrictEqual(await blocked.correction(task, { reason: 'r', by: 'dm' }), { ok: true });
  assert.deepStrictEqual(await blocked.pin(task, { reason: 'r', by: 'dm' }), { ok: true });
  assert.deepStrictEqual(await blocked['give-to-idle-lane'](task, { reason: 'r', by: 'dm' }), { ok: true });
  assert.deepStrictEqual(await blocked.premium(task, { reason: 'r', by: 'dm' }), { ok: true });
  assert.deepStrictEqual(request.calls, [
    { method: 'POST', path: '/api/task/needs-clarification/T-1/answer', body: { project: 'P', answer: 'hello' } },
    { method: 'POST', path: '/api/task/blocked/T-1/requeue', body: { project: 'P', feedback: 'hello', causeFixed: 'r' } },
    { method: 'POST', path: '/api/work-queue/pin', body: { id: 'T-1', number: 1, note: 'r' } },
    { method: 'POST', path: '/api/work-queue/pin', body: { id: 'T-1', number: 1, note: 'r' } },
    { method: 'POST', path: '/api/task-anywhere/T-1/premium-priority', body: { project: 'P', premium: true } },
  ]);
});

test('no action ever requests an assign-task path', async () => {
  const request = fakeRequest();
  const asked = routesWith(request, 'hello', fakeQueue({ 'T-1': { id: 'T-1', history: [] } }, 'needs-clarification'));
  const routes = routesWith(request);
  const task = { id: 'T-1' };
  await asked.answer(task, { reason: 'r', by: 'dm' });
  await routes.correction(task, { reason: 'r', by: 'dm' });
  for (const name of ['pin', 'give-to-idle-lane', 'premium']) await routes[name](task, { reason: 'r', by: 'dm' });
  assert.strictEqual(request.calls.length, 5);
  assert.ok(request.calls.every((c) => !c.path.includes('assign-task')));
});

test('a correction on a blocked record posts the requeue route', async () => {
  const request = fakeRequest();
  const routes = routesWith(request);
  assert.deepStrictEqual(await routes.correction({ id: 'T-1' }, { reason: 'r', by: 'dm' }), { ok: true });
  assert.deepStrictEqual(request.calls, [
    { method: 'POST', path: '/api/task/blocked/T-1/requeue', body: { project: 'P', feedback: 'hello', causeFixed: 'r' } },
  ]);
});

test('a correction on a needs-clarification record posts the answer route', async () => {
  const request = fakeRequest();
  const routes = routesWith(request, 'hello', fakeQueue({ 'T-1': { id: 'T-1', history: [] } }, 'needs-clarification'));
  assert.deepStrictEqual(await routes.correction({ id: 'T-1' }, { reason: 'r', by: 'dm' }), { ok: true });
  assert.deepStrictEqual(request.calls, [
    { method: 'POST', path: '/api/task/needs-clarification/T-1/answer', body: { project: 'P', answer: 'hello' } },
  ]);
});

test('a correction on a pending record posts no request and reports that the task moved on', async () => {
  const request = fakeRequest();
  const routes = routesWith(request, 'hello', fakeQueue({ 'T-1': { id: 'T-1', history: [] } }, 'pending'));
  assert.deepStrictEqual(await routes.correction({ id: 'T-1' }, { reason: 'r', by: 'dm' }), {
    ok: false,
    movedOn: true,
    folder: 'pending',
    reason: 'the task is now in pending',
    text: 'hello',
  });
  assert.strictEqual(request.calls.length, 0);
});

test('task ids are encoded in the path', async () => {
  const request = fakeRequest();
  const routes = routesWith(request, 'hello', fakeQueue({}));
  await routes.answer({ id: 'T 1' }, { reason: 'r', by: 'dm' });
  assert.strictEqual(request.calls[0].path, '/api/task/needs-clarification/T%201/answer');
});

test('a 409 with an error, a 400 with a description, a 500 with no body and a rejected request each give ok false with that reason', async () => {
  const cases = [
    [{ status: 409, json: { error: 'lane is busy' } }, 'lane is busy'],
    [{ status: 400, json: { description: 'bad id' } }, 'bad id'],
    [new Error('connect ECONNREFUSED'), 'connect ECONNREFUSED'],
    [{ status: 500, json: null }, 'HTTP 500'],
  ];
  for (const [reply, reason] of cases) {
    const routes = routesWith(fakeRequest(reply));
    assert.deepStrictEqual(await routes.pin({ id: 'T-1' }, { reason: 'r', by: 'dm' }), { ok: false, reason });
  }
});

test('a body with ok false is a refusal even on status 200', async () => {
  const routes = routesWith(fakeRequest({ status: 200, json: { ok: false, error: 'not pinned' } }));
  assert.deepStrictEqual(await routes.pin({ id: 'T-1' }, { reason: 'r', by: 'dm' }), { ok: false, reason: 'not pinned' });
});

test('a blank answer or correction sends nothing', async () => {
  for (const text of ['', '   ']) {
    const request = fakeRequest();
    const routes = routesWith(request, text);
    assert.deepStrictEqual(await routes.answer({ id: 'T-1' }, { reason: 'r', by: 'dm' }), { ok: false, reason: 'no text to send' });
    assert.deepStrictEqual(await routes.correction({ id: 'T-1' }, { reason: 'r', by: 'dm' }), { ok: false, reason: 'no text to send' });
    assert.strictEqual(request.calls.length, 0);
  }
});

test('appendHistory adds one entry and keeps the old ones', () => {
  const queue = fakeQueue({ 'T-1': { id: 'T-1', history: [{ stage: 'draft-done', at: '2026-12-01T00:00:00.000Z', detail: 'old' }] } });
  const routes = routesWith(fakeRequest(), 'hi', queue);
  assert.strictEqual(routes.appendHistory('T-1', 'manager-action', { by: 'dm', action: 'pin', reason: 'why', result: 'ok' }), true);
  const h = queue.map.get('T-1').history;
  assert.strictEqual(h.length, 2);
  assert.strictEqual(h[0].detail, 'old');
  assert.strictEqual(h[1].stage, 'manager-action');
  assert.strictEqual(h[1].detail, 'dm: pin: why');
});

test('appendHistory puts the refusal in the detail', () => {
  const queue = fakeQueue({ 'T-1': { id: 'T-1', history: [] } });
  const routes = routesWith(fakeRequest(), 'hi', queue);
  routes.appendHistory('T-1', 'manager-action-refused', { by: 'dm', action: 'pin', reason: 'why', refusal: 'busy' });
  assert.strictEqual(queue.map.get('T-1').history[0].detail, 'dm: pin: why; busy');
});

test('appendHistory returns false for a missing record', () => {
  const routes = routesWith(fakeRequest());
  assert.strictEqual(routes.appendHistory('nope', 'manager-action', { by: 'dm', action: 'pin', reason: 'why' }), false);
});

test('rewrite posts once to the amend route with rawText and acceptanceCriteria, and never sends dropped', async () => {
  const request = fakeRequest();
  const routes = actionRoutes({ text: 'hello', project: 'other-repo', pipelineDir: 'pd', request, find: fakeQueue({ 'T-1': { id: 'T-1', history: [] } }).find, update: fakeQueue({}).update });
  const out = await routes.rewrite({ id: 'T-1' }, {
    reason: 'contradiction',
    rawText: 'new text',
    acceptanceCriteria: ['a', 'b'],
    dropped: [{ line: 'old line', shownBy: 'x.md:3' }],
  });
  assert.deepStrictEqual(out, { ok: true });
  assert.strictEqual(request.calls.length, 1);
  assert.strictEqual(request.calls[0].method, 'POST');
  assert.strictEqual(request.calls[0].path, '/api/task/blocked/T-1/amend');
  assert.deepStrictEqual(request.calls[0].body, {
    project: 'other-repo',
    reason: 'contradiction',
    rawText: 'new text',
    acceptanceCriteria: ['a', 'b'],
    acceptanceReason: 'contradiction',
    causeFixed: 'contradiction',
  });
  assert.ok(!('dropped' in request.calls[0].body));
});

test('a rewrite of a needs-clarification task sends causeFixed equal to the reason', async () => {
  const request = fakeRequest();
  const routes = routesWith(request, 'hello', fakeQueue({ 'T-1': { id: 'T-1', history: [] } }, 'needs-clarification'));
  assert.deepStrictEqual(
    await routes.rewrite({ id: 'T-1' }, { reason: 'why', rawText: 'new', acceptanceCriteria: [] }),
    { ok: true },
  );
  assert.strictEqual(request.calls[0].path, '/api/task/needs-clarification/T-1/amend');
  assert.strictEqual(request.calls[0].body.causeFixed, 'why');
});

test('a non-2xx amend response is a refusal carrying the server message', async () => {
  const request = fakeRequest({ status: 409, json: { error: 'task is being implemented' } });
  const routes = routesWith(request);
  assert.deepStrictEqual(
    await routes.rewrite({ id: 'T-1' }, { reason: 'r', rawText: 'x', acceptanceCriteria: [] }),
    { ok: false, reason: 'task is being implemented' },
  );
  assert.strictEqual(request.calls.length, 1);
});

test('takeAction ends ok for a 200 and refused for a 409', async () => {
  for (const [reply, want] of [[{ status: 200, json: {} }, true], [{ status: 409, json: { error: 'busy' } }, false]]) {
    const routes = routesWith(fakeRequest(reply));
    routes.readChain = () => ({ ownerOnlyKinds: [] });
    const out = await takeAction({ task: { id: 'T-1' }, action: 'pin', reason: 'r', by: 'dm' }, routes);
    assert.strictEqual(out.ok, want);
  }
});

test('takeAction does not report a bare ok when the audit history write returns false', async () => {
  const routes = { readChain: () => ({ ownerOnlyKinds: [] }), pin: async () => ({ ok: true }), appendHistory: () => false };
  const out = await takeAction({ task: { id: 'T-1' }, action: 'pin', reason: 'r', by: 'dm' }, routes);
  assert.notDeepStrictEqual(out, { ok: true });
  assert.strictEqual(out.ok, false);
  assert.strictEqual(out.historyWritten, false);
});

test('takeAction keeps the success result when the audit history write returns true', async () => {
  const routes = { readChain: () => ({ ownerOnlyKinds: [] }), pin: async () => ({ ok: true }), appendHistory: () => true };
  const out = await takeAction({ task: { id: 'T-1' }, action: 'pin', reason: 'r', by: 'dm' }, routes);
  assert.deepStrictEqual(out, { ok: true, action: 'pin', result: { ok: true } });
});

test('the default request throws in a test run, so an action without a request fails', { skip: !process.env.NODE_TEST_CONTEXT }, async () => {
  const routes = actionRoutes({ text: 'hi', project: 'P', pipelineDir: 'pd', find: fakeQueue({}).find, update: fakeQueue({}).update });
  const out = await routes.pin({ id: 'T-1' }, { reason: 'r', by: 'dm' });
  assert.strictEqual(out.ok, false);
  assert.match(out.reason, /test run/);
});

// Stub routes for takeAction only: pin records its calls, appendHistory returns the scripted value.
function stubRoutes({ historyReturns } = {}) {
  const calls = { pin: 0, appended: [] };
  return {
    calls,
    readChain: () => ({ ownerOnlyKinds: [] }),
    pin: async () => {
      calls.pin += 1;
      return { ok: true };
    },
    appendHistory: (taskId, event, fields) => {
      calls.appended.push({ taskId, event, fields });
      return historyReturns;
    },
  };
}

test('a failed history write on the success path is a failed action, not a bare ok', async () => {
  const routes = stubRoutes({ historyReturns: false });
  const out = await takeAction({ task: { id: 'T-H1' }, action: 'pin', reason: 'r', by: 'dm' }, routes);
  assert.strictEqual(out.ok, false);
  assert.strictEqual(out.refusedBy, 'history');
  assert.strictEqual(out.historyWritten, false);
  assert.match(out.reason, /audit history write failed/);
  assert.strictEqual(routes.calls.pin, 1);
});

test('a history write that returns true or undefined keeps the success result with no historyWritten key', async () => {
  for (const historyReturns of [true, undefined]) {
    const routes = stubRoutes({ historyReturns });
    const out = await takeAction({ task: { id: 'T-H2' }, action: 'pin', reason: 'r', by: 'dm' }, routes);
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.action, 'pin');
    assert.ok(!('historyWritten' in out));
  }
});

test('a refused name whose history write also fails keeps its name refusal and reports the line was not written', async () => {
  const routes = stubRoutes({ historyReturns: false });
  const out = await takeAction({ task: { id: 'T-H3' }, action: 'merge', reason: 'r', by: 'dm' }, routes);
  assert.strictEqual(out.ok, false);
  assert.strictEqual(out.refusedBy, 'name');
  assert.strictEqual(out.historyWritten, false);
  assert.strictEqual(routes.calls.pin, 0);
});
