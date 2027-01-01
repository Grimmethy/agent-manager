'use strict';

// Drives the inline script of python/dashboard/templates/dirty_repo_card.html through a stub DOM and a stub fetch,
// so the branches that the five surviving mutants change are observed through what the card shows.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const TEMPLATE = path.join(__dirname, '..', 'python', 'dashboard', 'templates', 'dirty_repo_card.html');

function inlineScript() {
  const html = fs.readFileSync(TEMPLATE, 'utf8');
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m && m[1].trim().length > 0, 'dirty_repo_card.html has no non-empty inline <script> block');
  return m[1];
}

function makeNode(tag, log) {
  return {
    tag,
    children: [],
    className: '',
    type: '',
    listeners: {},
    _text: undefined,
    get textContent() { return this._text; },
    set textContent(v) { log.push(v); this._text = v; this.children = []; },
    appendChild(c) { this.children.push(c); return c; },
    addEventListener(ev, fn) { this.listeners[ev] = fn; },
  };
}

// reply(url, opts) returns the JSON body the stub fetch resolves with.
function start(reply) {
  const log = [];
  const nodes = {};
  const calls = [];
  const byId = (id) => nodes[id] || (nodes[id] = makeNode('div', log));
  const document = {
    getElementById: byId,
    createElement: (tag) => makeNode(tag, log),
  };
  const fetch = (url, opts) => {
    calls.push({ url, opts });
    const body = reply(url, opts);
    return Promise.resolve({ json: () => Promise.resolve(body) });
  };
  vm.runInNewContext(inlineScript(), { document, fetch });
  return { log, calls, cards: byId('cards'), notice: byId('notice') };
}

async function flush() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

function walk(node, pred, out = []) {
  if (pred(node)) out.push(node);
  node.children.forEach((c) => walk(c, pred, out));
  return out;
}

function allText(node) {
  return walk(node, () => true).map((n) => n._text).filter((t) => typeof t === 'string');
}

async function clickButton(ui, label) {
  const button = walk(ui.cards, (n) => n.tag === 'button' && n._text === label)[0];
  assert.ok(button, 'button ' + label + ' is rendered');
  button.listeners.click();
  await flush();
}

const REPO = {
  repoId: '/r', name: 'repo-r', at: '2026-01-02T03:04:05Z', reason: 'runtime-data-dirt',
  files: ['a.txt'], lastWriter: 'worker-7',
};

function listOnly(repos) {
  return (url) => (url === '/api/dirty-repos' ? { ok: true, repos } : { ok: true, message: 'done' });
}

test('the inline script is present and renders the card text', async () => {
  const ui = start(listOnly([REPO]));
  await flush();
  const text = allText(ui.cards);
  assert.ok(text.includes('repo-r'));
  assert.ok(text.includes('Last writer: worker-7'));
  assert.ok(text.includes('a.txt'));
  assert.ok(text.includes('Held since ' + new Date(REPO.at).toLocaleString() + ' (runtime-data-dirt)'));
  // el() must not assign undefined to textContent when no text is given.
  assert.ok(!ui.log.includes(undefined), 'no textContent was set to undefined');
});

test('a repo with no last writer says unknown, not undefined', async () => {
  const { lastWriter, ...noWriter } = REPO;
  const ui = start(listOnly([noWriter]));
  await flush();
  const text = allText(ui.cards);
  assert.ok(text.includes('Last writer: unknown'));
  assert.ok(!text.some((t) => t.includes('undefined')));
});

test('a missing hold time says unknown; an unparseable one is shown as written', async () => {
  const { at, ...noAt } = REPO;
  const ui = start(listOnly([noAt]));
  await flush();
  assert.ok(allText(ui.cards).includes('Held since unknown (runtime-data-dirt)'));

  const bad = start(listOnly([{ ...REPO, at: 'not a date' }]));
  await flush();
  assert.ok(allText(bad.cards).includes('Held since not a date (runtime-data-dirt)'));
});

test('a failed list read shows its error as a bad notice', async () => {
  const ui = start(() => ({ ok: false, error: 'nope' }));
  await flush();
  assert.strictEqual(ui.notice.children.length, 1);
  assert.strictEqual(ui.notice.children[0].textContent, 'nope');
  assert.strictEqual(ui.notice.children[0].className, 'bad');
});

test('a successful action shows its message as an ok notice', async () => {
  const ui = start(listOnly([REPO]));
  await flush();
  await clickButton(ui, 'Stash');
  const action = ui.calls.find((c) => c.url === '/api/dirty-repos/stash');
  assert.ok(action, 'stash was posted');
  assert.deepStrictEqual(JSON.parse(action.opts.body), { repoId: '/r' });
  assert.strictEqual(ui.notice.children.length, 1);
  assert.strictEqual(ui.notice.children[0].textContent, 'Stash: done');
  assert.strictEqual(ui.notice.children[0].className, 'ok');
});

test('a refused action shows its error as a bad notice', async () => {
  const ui = start((url) => (url === '/api/dirty-repos'
    ? { ok: true, repos: [REPO] }
    : { ok: false, error: 'dirty' }));
  await flush();
  await clickButton(ui, 'Stash');
  assert.strictEqual(ui.notice.children.length, 1);
  assert.strictEqual(ui.notice.children[0].textContent, 'Stash failed: dirty');
  assert.strictEqual(ui.notice.children[0].className, 'bad');
});

module.exports = { start, flush };
