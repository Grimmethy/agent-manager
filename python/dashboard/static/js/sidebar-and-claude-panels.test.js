'use strict';

// newTaskErrorText(response) in sidebar-and-claude-panels.js: the text the new-task dialog shows for a 400 response.
// The behaviour tests load the REAL script into a vm with minimal document/window/localStorage stubs (it is a plain global <script> in the browser).
// Fake repo roots only (/example/a).
//
// Run: node --test python/dashboard/static/js/sidebar-and-claude-panels.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'sidebar-and-claude-panels.js'), 'utf8');

function loadScript() {
  const sandbox = {
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({ classList: { toggle() {}, add() {}, remove() {} }, style: {} }),
      body: { appendChild() {} },
    },
    window: { matchMedia: () => ({ matches: false }) },
    localStorage: { getItem: () => null, setItem() {} },
    console,
  };
  vm.runInNewContext(SRC, sandbox);
  return sandbox;
}

test('a JSON 400 body yields its message field', async () => {
  const { newTaskErrorText } = loadScript();
  const response = new Response(JSON.stringify({ message: 'Repo /example/a is not registered.' }), { status: 400 });
  assert.equal(await newTaskErrorText(response), 'Repo /example/a is not registered.');
});

test('an HTML 400 body yields the text of the paragraph after the heading', async () => {
  const { newTaskErrorText } = loadScript();
  const html = '<html><body><h1>Bad Request</h1><p>Title is required.</p></body></html>';
  const response = new Response(html, { status: 400, headers: { 'Content-Type': 'text/html' } });
  assert.equal(await newTaskErrorText(response), 'Title is required.');
});

test('an empty 400 body falls back to HTTP 400', async () => {
  const { newTaskErrorText } = loadScript();
  const response = new Response('', { status: 400 });
  assert.equal(await newTaskErrorText(response), 'HTTP 400');
});
