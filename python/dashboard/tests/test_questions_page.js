'use strict';

// The waiting questions page script (templates/questions.html), run against a small stand-in page: what a failed send keeps, the 5 second limit,
// a question a lane holds, the one tap suggested answer, and the way the dashboard menu reaches the page.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const SCRIPT = read('templates/questions.html').match(/<script>([\s\S]*)<\/script>/)[1];

function node(tag) {
  const listeners = {};
  let text = '';
  const self = {
    tag,
    children: [],
    className: '',
    hidden: false,
    disabled: false,
    value: '',
    get textContent() {
      return text + self.children.map((c) => c.textContent).join('\n');
    },
    set textContent(value) {
      text = String(value);
      self.children = [];
    },
    setAttribute() {},
    appendChild(child) {
      self.children.push(child);
      return child;
    },
    addEventListener(event, fn) {
      listeners[event] = fn;
    },
    fire(event) {
      listeners[event]();
    },
    all() {
      return self.children.flatMap((c) => [c, ...c.all()]);
    },
    querySelector(selector) {
      return self.all().find((c) => c.className.split(' ').includes(selector.slice(1)));
    },
    querySelectorAll(tagName) {
      return self.all().filter((c) => c.tag === tagName);
    },
  };
  return self;
}

const question = (extra) => ({
  id: 'question-a',
  title: 'Which port',
  body: 'Which one?',
  fromRole: 'developer',
  holder: 'ceo',
  filedAt: '2026-12-20T10:00:00.000Z',
  since: '2026-12-20T11:00:00.000Z',
  passes: [{ at: '2026-12-20T11:00:00.000Z', from: 'dev-manager', to: 'ceo', reason: 'no rule', recommendation: 'Use 7420.' }],
  where: 'pending',
  stuck: '',
  ...extra,
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function page(questions, post) {
  const ids = {};
  for (const id of ['list', 'done', 'error', 'refresh']) ids[id] = node('div');
  const posts = [];
  const timers = [];
  const context = {
    document: { createElement: node, getElementById: (id) => ids[id] },
    window: { scrollTo() {} },
    AbortController,
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
    clearTimeout() {},
    fetch: (url, options) => {
      if (!options) return Promise.resolve({ ok: true, json: async () => ({ questions }) });
      posts.push({ url, body: JSON.parse(options.body) });
      return post(options);
    },
  };
  vm.runInNewContext(SCRIPT, context);
  await settle();
  const cards = () => ids.list.all().filter((c) => c.className.split(' ').includes('card'));
  const card = () => cards()[0];
  const button = (label) => card().querySelectorAll('button').find((b) => b.textContent === label);
  const box = () => card().querySelectorAll('textarea')[0];
  const problem = () => card().querySelector('.problem');
  return { ids, posts, timers, card, button, box, problem };
}

const ok = () => Promise.resolve({ ok: true, json: async () => ({}) });
const refused = (message) => () => Promise.resolve({ ok: false, status: 409, json: async () => ({ error: message }) });

function type(box, value) {
  box.value = value;
  box.fire('input');
}

test('a card says who holds the question, since when, the earlier pass and the suggested answer', async () => {
  const p = await page([question()], ok);
  const text = p.card().textContent;
  assert.match(text, /Held by CEO since/);
  assert.match(text, /Dev manager passed it to CEO/);
  assert.match(text, /Why: no rule/);
  assert.match(text, /Suggested by Dev manager:\nUse 7420\./);
});

test('one tap sends the suggested answer', async () => {
  const p = await page([question()], ok);
  p.button('Accept this answer').fire('click');
  await settle();
  assert.deepStrictEqual(p.posts, [{ url: '/api/questions/question-a/answer', body: { answer: 'Use 7420.' } }]);
});

test('a typed answer is sent as typed', async () => {
  const p = await page([question()], ok);
  type(p.box(), 'Use 9000.');
  p.button('Send answer').fire('click');
  await settle();
  assert.deepStrictEqual(p.posts[0].body, { answer: 'Use 9000.' });
  assert.equal(p.box().value, '', 'a sent draft is cleared');
});

test('a refused send keeps the typed answer and shows the reason, also after a refresh', async () => {
  const p = await page([question()], refused('question: a lane may have it'));
  type(p.box(), 'Use 9000.');
  p.button('Send answer').fire('click');
  await settle();
  assert.equal(p.box().value, 'Use 9000.');
  assert.match(p.problem().textContent, /Not sent\. question: a lane may have it/);
  assert.equal(p.problem().hidden, false);
  assert.equal(p.button('Send answer').disabled, false);
  p.ids.refresh.fire('click');
  await settle();
  assert.equal(p.box().value, 'Use 9000.');
});

test('a send with no reply is given up at 5 seconds with the answer kept', async () => {
  const silent = (options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  const p = await page([question()], silent);
  type(p.box(), 'Use 9000.');
  p.button('Send answer').fire('click');
  assert.deepStrictEqual(p.timers.map((t) => t.ms), [5000]);
  p.timers[0].fn();
  await settle();
  assert.equal(p.box().value, 'Use 9000.');
  assert.match(p.problem().textContent, /No reply within 5 seconds/);
});

test('a question a lane holds says why and takes no action', async () => {
  const p = await page([question({ where: 'working' })], ok);
  assert.match(p.card().textContent, /A lane is working on this question now/);
  assert.deepStrictEqual(p.card().querySelectorAll('button').map((b) => b.disabled), [true, true, true, true]);
});

test('the owner is at the top, so a question the owner holds has no pass up', async () => {
  const p = await page([question({ holder: 'owner' })], ok);
  assert.equal(p.button('Pass up'), undefined);
  assert.match(p.card().textContent, /Held by you since/);
});

test('the dashboard menu opens the page and a refresh never redraws it', () => {
  assert.match(read('templates/index.html'), /\{ key: 'questions', label: '❓ Waiting questions'/);
  assert.match(read('static/js/branches-joblist-hardware-tabs.js'), /activeTab === 'questions'\) renderQuestionsTab\(\)/);
  assert.match(read('static/js/branches-joblist-hardware-tabs.js'), /src="\/api\/questions\/page"/);
  const live = read('static/js/live-updates.js');
  for (const list of ['SELF_RENDERING_TABS', 'NON_QUEUE_TABS']) {
    assert.match(live, new RegExp(`const ${list} = \\[[^\\]]*'questions'`));
  }
});

test('an answer the chat did not get is listed with the reason and takes no answer', async () => {
  const p = await page([question({ holder: 'owner', where: 'done', undelivered: 'the chat plugin did not answer' })], ok);
  const text = p.ids.list.textContent;
  assert.match(text, /Answer not delivered to the chat \(1\)/);
  assert.match(text, /Answered, but the chat has not got the answer: the chat plugin did not answer/);
  assert.doesNotMatch(text, /Waiting on you/);
  assert.equal(p.button('Send answer'), undefined);
});

test('a question the owner holds can be closed with a typed reason', async () => {
  const p = await page([question({ holder: 'owner' })], ok);
  const reason = p.card().all().find((c) => c.tag === 'input' && c.placeholder === 'Why it is closed');
  type(reason, 'a test question');
  p.button('Close question').fire('click');
  await settle();
  assert.deepStrictEqual(p.posts, [{ url: '/api/questions/question-a/close', body: { reason: 'a test question' } }]);
  assert.match(p.ids.done.textContent, /Closed: Which port/);
});

test('a refused close keeps the typed reason and says why', async () => {
  const p = await page([question({ holder: 'owner' })], refused('question: reason is required'));
  const field = () => p.card().all().find((c) => c.tag === 'input' && c.placeholder === 'Why it is closed');
  p.button('Close question').fire('click');
  await settle();
  assert.deepStrictEqual(p.posts[0].body, { reason: '' });
  assert.match(p.problem().textContent, /Not sent\. question: reason is required/);
  assert.equal(p.button('Close question').disabled, false);
  type(field(), 'duplicate');
  p.ids.refresh.fire('click');
  await settle();
  assert.equal(field().value, 'duplicate');
});
