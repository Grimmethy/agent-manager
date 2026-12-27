'use strict';

// Run: node --test python/dashboard/static/js/work-queue-triage.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { planBulk, runBulk, foldItem, triagePanel } = require('./work-queue-triage.js');

const task = (id, state, extra) => Object.assign({ id, state, project: 'p', title: 'Title ' + id, adhocShaped: false, dependents: 0 }, extra);

// A stand-in server: every call is recorded; `fail` names urls (by substring) that are refused.
function server(fail = {}, answers = {}) {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ url, method: (options && options.method) || 'GET', body: options && options.body ? JSON.parse(options.body) : undefined });
    const bad = Object.keys(fail).find((k) => url.includes(k));
    if (bad) return { ok: false, status: 409, json: async () => ({ error: fail[bad] }) };
    const key = Object.keys(answers).find((k) => url.startsWith(k));
    return { ok: true, status: 200, json: async () => (key ? answers[key] : { ok: true }) };
  };
  return { calls, fetch, posts: () => calls.filter((c) => c.method === 'POST') };
}

test('the plan says which tasks an action touches and why the others are left alone', () => {
  const tasks = [task('b', 'blocked'), task('n', 'needs-clarification', { adhocShaped: true }), task('p', 'pending'), task('h', 'coordinating'), task('r', 'review')];
  const ids = (plan) => [plan.eligible.map((t) => t.id), plan.skipped.map((s) => s.task.id)];
  assert.deepEqual(ids(planBulk('requeue', tasks)), [['b'], ['n', 'p', 'h', 'r']]);
  assert.deepEqual(ids(planBulk('close', tasks)), [['b', 'n', 'p'], ['h', 'r']]);
  assert.deepEqual(ids(planBulk('fold', tasks)), [['b', 'n', 'p'], ['h', 'r']]);
  assert.match(planBulk('requeue', tasks).skipped[0].why, /answer in the task panel/);
});

test('each task goes through the dashboard route on its own project; one that fails is reported and the others go on', async () => {
  const s = server({ '/api/task/blocked/two/archive': 'held by a lane' });
  const results = await runBulk('close', [task('one', 'blocked'), task('two', 'blocked'), task('three', 'pending')], { fetch: s.fetch });
  assert.deepEqual(results.map((r) => [r.id, r.ok]), [['one', true], ['two', false], ['three', true]]);
  assert.equal(results[1].message, 'held by a lane');
  assert.deepEqual(s.posts().map((c) => c.url), ['/api/task/blocked/one/archive?project=p', '/api/task/blocked/two/archive?project=p', '/api/task/pending/three/archive?project=p']);
  assert.deepEqual(s.posts()[0].body, { reason: 'Closed as superseded from the Work queue triage.' });
  const again = server();
  await runBulk('requeue', [task('one', 'blocked')], { fetch: again.fetch });
  assert.deepEqual(again.posts().map((c) => c.url), ['/api/task/blocked/one/requeue?project=p']);
});

test('a task that moved since the list was shown is left alone, and so is one the action does not apply to', async () => {
  const s = server({ '/api/task/blocked/gone?': 'not found' });
  const results = await runBulk('close', [task('gone', 'blocked'), task('r', 'review')], { fetch: s.fetch });
  assert.deepEqual(results.map((r) => r.ok), [false, false]);
  assert.match(results[0].message, /not where the list showed it \(not found\); left alone/);
  assert.equal(s.posts().length, 0);
});

test('fold adds an item with the task text, then archives the task; an item that cannot be added leaves the task', async () => {
  const s = server({}, { '/api/task/pending/a': { promptContext: { rawText: 'do <!-- this -->' }, title: 'A thing' }, '/api/work-queue/feature-item': { ok: true, id: 'FF-7' } });
  const results = await runBulk('fold', [task('a', 'pending')], { fetch: s.fetch, slug: 'my-entry' });
  assert.deepEqual(results, [{ id: 'a', ok: true, message: 'added to the entry as FF-7' }]);
  const [add, archive] = s.posts();
  assert.deepEqual([add.url, add.body.slug, add.body.title], ['/api/work-queue/feature-item', 'my-entry', 'A thing']);
  assert.equal(add.body.body, 'Folded from task a (p) in the Work queue triage.\n\ndo < !-- this -- >');
  assert.equal(archive.body.reason, 'Folded into feature entry my-entry as item FF-7 (Work queue triage).');

  const refused = server({ 'feature-item': 'title is empty' });
  assert.equal((await runBulk('fold', [task('a', 'pending')], { fetch: refused.fetch, slug: 'e' }))[0].message, 'title is empty');
  assert.deepEqual(refused.posts().map((c) => c.url), ['/api/work-queue/feature-item']);
  const half = server({ '/archive': 'nope' }, { '/api/work-queue/feature-item': { ok: true, id: 'FF-2' } });
  assert.equal((await runBulk('fold', [task('a', 'pending')], { fetch: half.fetch, slug: 'e' }))[0].message, 'added to the entry as FF-2, but not archived: nope');
});

test('a long title and text are cut to what Feature Forge takes, and say so', () => {
  const item = foldItem(task('a', 'pending'), { title: 'x'.repeat(200), promptContext: { rawText: 'y'.repeat(9000) } });
  assert.deepEqual([item.title.length, item.body.length], [120, 6000]);
  assert.match(item.body, /\[cut here: the archived record has the whole text\]$/);
});

function element(tag) {
  const el = {
    tag, children: [], className: '', attrs: {}, _text: '',
    get textContent() { return el._text || el.children.map((c) => c.textContent).join('\n'); },
    set textContent(v) { el._text = v; el.children = []; },
    setAttribute(n, v) { el.attrs[n] = v; },
    appendChild(c) { el.children.push(c); return c; },
  };
  return el;
}

function panelWith(group, s, extra = {}) {
  const chosen = [];
  let done = 0;
  const view = triagePanel(Object.assign({ document: { createElement: element }, fetch: s.fetch, group, project: 'all', choose: (k) => chosen.push(k), done: () => { done += 1; }, log: () => {} }, extra));
  const [picker, bar, panel, hint] = view.box.children;
  return { view, picker, bar, panel, hint, chosen, done: () => done };
}

test('the picker lists every group with its count; without a group the actions are off', () => {
  const w = panelWith('', server());
  w.view.update({ total: 5, groups: [{ key: '2026-10|empty-diff', month: '2026-10', cause: 'empty-diff', count: 3 }] });
  assert.deepEqual(w.picker.children.map((o) => [o.value, o._text]), [['', 'All groups (5)'], ['2026-10|empty-diff', '2026-10 · empty-diff (3)']]);
  assert.deepEqual(w.bar.children.map((b) => b.disabled), [true, true, true]);
  w.picker.value = '2026-10|empty-diff';
  w.picker.onchange();
  assert.deepEqual(w.chosen, ['2026-10|empty-diff']);
});

test('an action first lists the exact tasks and changes nothing; only the confirm acts, on the ticked ones', async () => {
  const tasks = [task('a', 'blocked', { dependents: 2 }), task('b', 'blocked'), task('r', 'review')];
  const s = server({}, { '/api/work-queue/triage': { ok: true, tasks } });
  const w = panelWith('2026-10|empty-diff', s);
  await w.bar.children[1].onclick();
  assert.equal(s.calls[0].url, '/api/work-queue/triage?group=2026-10%7Cempty-diff');
  assert.equal(s.posts().length, 0);
  const [head, list, confirm, cancel] = w.panel.children;
  assert.match(head._text, /^Close as superseded: 2 of 3 tasks/);
  assert.match(list.textContent, /Title a \[blocked\] a · closing it releases 2 waiting task\(s\)[\s\S]*Title b \[blocked\] b[\s\S]*Left alone: Title r r \(it is review\)/);
  assert.equal(confirm.textContent, 'Close as superseded 2 tasks');
  const tickOfB = list.children[1].children[0];
  tickOfB.checked = false;
  tickOfB.onchange();
  assert.equal(confirm.textContent, 'Close as superseded 1 tasks');
  cancel.onclick();
  assert.equal(s.posts().length, 0);
  assert.equal(w.panel.children.length, 0);

  await w.bar.children[1].onclick();
  await w.panel.children[2].onclick();
  assert.deepEqual(s.posts().map((c) => c.url), ['/api/task/blocked/a/archive?project=p', '/api/task/blocked/b/archive?project=p']);
  assert.equal(w.panel.children[0]._text, '2 done, 0 failed.');
  assert.equal(w.done(), 1);
});

test('a task that was unticked is not touched by the confirm', async () => {
  const s = server({}, { '/api/work-queue/triage': { ok: true, tasks: [task('a', 'blocked'), task('b', 'blocked')] } });
  const w = panelWith('g|c', s);
  await w.bar.children[0].onclick();
  const [, list, confirm] = w.panel.children;
  const tick = list.children[0].children[0];
  tick.checked = false;
  tick.onchange();
  await confirm.onclick();
  assert.deepEqual(s.posts().map((c) => c.url), ['/api/task/blocked/b/requeue?project=p']);
});

test('fold needs a chosen entry before its confirm does anything', async () => {
  const s = server({}, { '/api/work-queue/triage': { ok: true, tasks: [task('a', 'pending')] }, '/api/work-queue/feature-order': { ok: true, order: ['one', 'two'] } });
  const w = panelWith('g|c', s);
  await w.bar.children[2].onclick();
  const [, , target, confirm] = w.panel.children;
  assert.deepEqual(target.children.map((o) => o.value), ['', 'one', 'two']);
  assert.equal(confirm.disabled, true);
  await confirm.onclick();
  assert.equal(s.posts().length, 0);
});

test('a list that cannot be read says so and offers nothing to confirm', async () => {
  const w = panelWith('g|c', server({ '/api/work-queue/triage': 'order file missing' }));
  await w.bar.children[0].onclick();
  assert.equal(w.panel.children.length, 1);
  assert.match(w.panel.textContent, /Nothing was changed\. The list could not be read: order file missing/);
});
