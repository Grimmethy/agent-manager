'use strict';

// FF-46: runs the questions page's own script (python/dashboard/templates/questions.html) in node:vm, against a small fake document and a
// fake fetch, and checks the text it draws. A case with a usage entry that has no usage must read 'not recorded', never 'tokens 0'.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const TEMPLATE = path.join(__dirname, '..', 'python', 'dashboard', 'templates', 'questions.html');

function scriptOf(html) {
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'the page has a script tag');
  return match[1];
}

function fakeNode(tag) {
  return {
    tag,
    children: [],
    textContent: '',
    className: '',
    hidden: false,
    disabled: false,
    listeners: {},
    attributes: {},
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    addEventListener(type, fn) {
      (this.listeners[type] = this.listeners[type] || []).push(fn);
    },
    setAttribute(key, value) {
      this.attributes[key] = value;
    },
    querySelectorAll() {
      return [];
    },
    querySelector() {
      return fakeNode('div');
    },
  };
}

// Everything a node shows: its own text and the text of every node under it.
function shownText(node) {
  return [node.textContent, ...node.children.map(shownText)].join('\n');
}

function fakeDocument() {
  const byId = {};
  return {
    byId,
    getElementById(id) {
      if (!byId[id]) byId[id] = fakeNode('div');
      return byId[id];
    },
    createElement(tag) {
      return fakeNode(tag);
    },
  };
}

// Runs the page script once: its load() fetches /api/questions, which answers with the given cases. Waits until the cases are drawn.
async function drawPage(cases) {
  const html = fs.readFileSync(TEMPLATE, 'utf8');
  const doc = fakeDocument();
  const fetch = () => Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ questions: [], cases }),
  });
  const context = vm.createContext({
    document: doc,
    fetch,
    console,
    AbortController,
    window: { scrollTo() {} },
  });
  vm.runInContext(scriptOf(html), context, { filename: 'questions.html' });
  for (let i = 0; i < 500 && doc.getElementById('cases').children.length === 0; i += 1) {
    await new Promise((resolve) => process.nextTick(resolve));
  }
  return doc;
}

function caseWith(usageLog) {
  return {
    id: 'question-a',
    title: 'stalled question-a',
    stalledTask: { id: 'HUB1' },
    stage: 'pending',
    reason: 'refused',
    action: { action: 'set-status', text: 'set it', reason: 'stuck', evidence: 'line 4' },
    passes: [],
    usageLog,
    outcome: 'no outcome yet',
  };
}

test('a case with no usage is drawn as not recorded, never as tokens 0', async () => {
  const doc = await drawPage([caseWith([{ at: new Date().toISOString(), by: 'dev-manager', model: 'sonnet' }])]);
  const text = shownText(doc.getElementById('cases'));
  assert.ok(text.includes('not recorded'), `expected 'not recorded' in:\n${text}`);
  assert.ok(!text.includes('tokens 0'), `unexpected 'tokens 0' in:\n${text}`);
  assert.ok(text.includes('Outcome: no outcome yet'));
});

test('a case with usage shows its token total', async () => {
  const usage = { input_tokens: 10, output_tokens: 5 };
  const doc = await drawPage([caseWith([{ at: new Date().toISOString(), by: 'dev-manager', model: 'sonnet', usage }])]);
  const text = shownText(doc.getElementById('cases'));
  assert.ok(text.includes('tokens 15'), `expected 'tokens 15' in:\n${text}`);
});
