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

// Weekly pace block of renderClaudeSettingsPanel(). Gap being closed: no assertion in this file checked the two pace values,
// their labels, the message lines, or that each value lands in its own input (the values are distinct, so a swap is visible).
// fetchJson, escapeHtml and escapeAttr live in other scripts, so the sandbox supplies minimal stand-ins for them.

const PACE_FIXTURE = {
  model: 'sonnet', modelChoices: ['sonnet'], effort: 'high', effortChoices: ['high'],
  tokenConfigured: true,
  chatRoundsAheadHours: 12, chatRoundsFreePercent: 30,
  weeklyPaceMessages: { chatRoundsAheadHours: 'AHEAD-MSG', chatRoundsFreePercent: 'FREE-MSG' },
  weeklyUsageLine: 'USAGE-LINE',
};

async function renderPanel(settings) {
  const sandbox = loadScript();
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  sandbox.fetchJson = async () => settings;
  sandbox.escapeHtml = esc;
  sandbox.escapeAttr = esc;
  return sandbox.renderClaudeSettingsPanel();
}

function inputTag(html, id) {
  const m = html.match(new RegExp('<input[^>]*id="' + id + '"[^>]*>'));
  return m ? m[0] : '';
}

function attrValue(tag) {
  const m = tag.match(/ value="([^"]*)"/);
  return m ? m[1] : null;
}

function textOfId(html, id) {
  const m = html.match(new RegExp('id="' + id + '"[^>]*>([^<]*)<'));
  return m ? m[1] : null;
}

test('weekly pace: each value is rendered in its own input, not swapped', async () => {
  const html = await renderPanel(PACE_FIXTURE);
  assert.equal(attrValue(inputTag(html, 'claude-weekly-hours')), '12');
  assert.equal(attrValue(inputTag(html, 'claude-weekly-percent')), '30');
});

test('weekly pace: each label sits before its own input', async () => {
  const html = await renderPanel(PACE_FIXTURE);
  const hoursLabel = html.indexOf('Hours ahead of an even spread');
  const hoursInput = html.indexOf('id="claude-weekly-hours"');
  const percentLabel = html.indexOf('Percent of week kept free');
  const percentInput = html.indexOf('id="claude-weekly-percent"');
  assert.ok(hoursLabel >= 0 && percentLabel >= 0, 'both labels are rendered');
  assert.ok(hoursLabel < hoursInput && hoursInput < percentLabel && percentLabel < percentInput,
    'hours label, hours input, percent label, percent input, in that order');
});

test('weekly pace: each message and the usage line show their own text', async () => {
  const html = await renderPanel(PACE_FIXTURE);
  assert.equal(textOfId(html, 'claude-weekly-hours-msg'), 'AHEAD-MSG');
  assert.equal(textOfId(html, 'claude-weekly-percent-msg'), 'FREE-MSG');
  assert.equal(textOfId(html, 'claude-weekly-usage-line'), 'USAGE-LINE');
});

test('weekly pace: an unset value renders an empty input and a missing usage line falls back', async () => {
  const html = await renderPanel({ ...PACE_FIXTURE, chatRoundsAheadHours: null, chatRoundsFreePercent: null,
    weeklyPaceMessages: undefined, weeklyUsageLine: undefined });
  assert.equal(attrValue(inputTag(html, 'claude-weekly-hours')), '');
  assert.equal(attrValue(inputTag(html, 'claude-weekly-percent')), '');
  assert.equal(textOfId(html, 'claude-weekly-usage-line'), 'no current reading');
});
