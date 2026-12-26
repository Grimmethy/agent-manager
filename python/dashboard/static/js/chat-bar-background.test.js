'use strict';

// The chat sidebar's control bar must cover what is behind it: at phone width the aside is fixed over the dashboard page, so a transparent bar drew its note and
// the Stop all confirm line over the page's own buttons. The bar takes the page's panel colour, a theme variable that exists in :root.
// Run: node --test python/dashboard/static/js/chat-bar-background.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const HTML = fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'index.html'), 'utf8');
const ruleOf = (selector) => {
  const at = HTML.indexOf('  ' + selector + ' {');
  assert.ok(at >= 0, 'rule not found: ' + selector);
  return HTML.slice(at, HTML.indexOf('}', at) + 1);
};

test('the control bar has an opaque background that is a theme variable defined in :root', () => {
  const rule = ruleOf('.plugin-sidebar-controls');
  const m = /background:\s*var\((--[a-z-]+)\)\s*;/.exec(rule);
  assert.ok(m, 'the bar rule sets no background from a theme variable: ' + rule);
  const root = HTML.slice(HTML.indexOf(':root'), HTML.indexOf('}', HTML.indexOf(':root')));
  const def = new RegExp(m[1] + ':\\s*(#[0-9a-fA-F]{3,8})\\s*;').exec(root);
  assert.ok(def, m[1] + ' is not defined in :root with a solid colour');
  assert.ok(def[1].length === 4 || def[1].length === 7, 'the colour must have no alpha: ' + def[1]);
});

test('the bar keeps its layout: still a wrapping flex row with the bottom border, and the notes and confirm line are inside it', () => {
  const rule = ruleOf('.plugin-sidebar-controls');
  for (const part of ['display: flex', 'flex-wrap: wrap', 'border-bottom: 2px solid var(--border)', 'flex-shrink: 0']) assert.ok(rule.includes(part), part);
  assert.ok(HTML.includes('.plugin-sidebar-controls .layout-note'));
  assert.ok(HTML.includes('.plugin-sidebar-controls .stopall-confirm'));
});

test('the page theme defines the panel colour once, solid', () => {
  assert.match(HTML, /--panel:\s*#171a21;/);
});
