'use strict';

// UI tests for plugins-tab.js restart button: visibility when restartNeeded is true,
// absent when false, tooltip text matching the spec, and confirmation that no polling
// (setInterval / setTimeout re-arm / while loop) was added.
//
// Run: node --test python/dashboard/static/js/plugins-tab.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadPluginsTab(overrides = {}) {
  const jsDir = __dirname;
  const main = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  const ctx = {
    console,
    document: { getElementById: () => main },
    window: {},
    escapeHtml: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    escapeAttr: (s) => String(s == null ? '' : s).replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    ...overrides,
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(jsDir, 'plugins-tab.js'), 'utf8'), ctx, { filename: 'plugins-tab.js' });
  return { ctx, main };
}

// Test A: restart button is present when restartNeeded is true
test('buildUnslottedRows: shows a restart button when restartNeeded is true', () => {
  const { ctx } = loadPluginsTab();
  const plugins = [
    { name: 'test-plugin', enabled: true, registerPath: '/x/register.js', restartNeeded: true, behindBy: 3 },
  ];
  const html = ctx.buildUnslottedRows(plugins);
  assert.match(html, /data-restart-for="test-plugin"/, 'button has data-restart-for attribute');
  assert.match(html, /restart needed: 3 commits behind/, 'button text contains behindBy count');
  assert.match(html, /title="restart needed: 3 commits behind"/, 'tooltip text matches spec');
});

// Test B: restart button is absent when restartNeeded is false
test('buildUnslottedRows: does not show a restart button when restartNeeded is false', () => {
  const { ctx } = loadPluginsTab();
  const plugins = [
    { name: 'test-plugin', enabled: true, registerPath: '/x/register.js', restartNeeded: false, behindBy: 0 },
  ];
  const html = ctx.buildUnslottedRows(plugins);
  assert.doesNotMatch(html, /data-restart-for=/, 'no restart button attribute present');
  assert.doesNotMatch(html, /restart needed:/, 'no restart text present');
});

// Test C: restart button is absent when restartNeeded is undefined (default)
test('buildUnslottedRows: does not show a restart button when restartNeeded is undefined', () => {
  const { ctx } = loadPluginsTab();
  const plugins = [
    { name: 'test-plugin', enabled: true, registerPath: '/x/register.js' },
  ];
  const html = ctx.buildUnslottedRows(plugins);
  assert.doesNotMatch(html, /data-restart-for=/, 'no restart button attribute present');
  assert.doesNotMatch(html, /restart needed:/, 'no restart text present');
});

// Test D: tooltip text matches the spec exactly
test('buildUnslottedRows: tooltip title matches "restart needed: N commits behind" format', () => {
  const { ctx } = loadPluginsTab();
  const plugins = [
    { name: 'test-plugin', enabled: true, registerPath: '/x/register.js', restartNeeded: true, behindBy: 7 },
  ];
  const html = ctx.buildUnslottedRows(plugins);
  const titleMatch = html.match(/title="([^"]+)"/);
  assert.ok(titleMatch, 'has a title attribute');
  assert.equal(titleMatch[1], 'restart needed: 7 commits behind', 'tooltip text matches spec exactly');
});

// Test E: no polling was added (setInterval, setTimeout re-arm, while loop)
test('no polling: grep plugins-tab.js for setInterval/setTimeout/while to confirm no polling added', () => {
  const jsDir = __dirname;
  const src = fs.readFileSync(path.join(jsDir, 'plugins-tab.js'), 'utf8');
  const setIntervalMatch = src.match(/setInterval\s*\(/g);
  const setTimeoutMatch = src.match(/setTimeout\s*\(/g);
  assert.equal(setIntervalMatch, null, 'no setInterval calls found');
  assert.equal(setTimeoutMatch, null, 'no setTimeout calls found');
  // Check for while loops (but not "while" in comments or strings)
  const lines = src.split('\n');
  const whileLines = lines.filter((line) => /^\s*while\s*\(/.test(line));
  assert.equal(whileLines.length, 0, 'no while loops found');
});

// Test F: behindBy value of 0 with restartNeeded true still shows button
test('buildUnslottedRows: shows restart button when restartNeeded is true even if behindBy is 0', () => {
  const { ctx } = loadPluginsTab();
  const plugins = [
    { name: 'test-plugin', enabled: true, registerPath: '/x/register.js', restartNeeded: true, behindBy: 0 },
  ];
  const html = ctx.buildUnslottedRows(plugins);
  assert.match(html, /data-restart-for="test-plugin"/, 'button present');
  assert.match(html, /restart needed: 0 commits behind/, 'text shows 0 commits');
});

// 2026-12-08: a plugin with a process block always gets a Restart button (the owner restarts servers from the phone,
// never with a shell kill); one without a process says it cannot be restarted.
test('buildUnslottedRows: a restartable plugin gets a plain Restart button and a running badge', () => {
  const { ctx } = loadPluginsTab();
  const html = ctx.buildUnslottedRows([
    { name: 'featureforge', enabled: true, registerPath: '/x/register.js', restartable: true, running: true },
  ]);
  assert.match(html, /data-restart-for="featureforge"/);
  assert.match(html, />Restart<\/button>/);
  assert.match(html, /data-restart-msg-for="featureforge"/);
  assert.match(html, /badge ok[^>]*>running</);
});

test('buildUnslottedRows: a plugin without a process says it cannot restart and has no button', () => {
  const { ctx } = loadPluginsTab();
  const html = ctx.buildUnslottedRows([
    { name: 'tabonly', enabled: true, registerPath: '/x/register.js', restartable: false },
  ]);
  assert.doesNotMatch(html, /data-restart-for=/);
  assert.match(html, /cannot restart \(no process\)/);
});

test('restart button: while the chat plugin waits, the button is the forced restart and posts ?force=true', async () => {
  const urls = [];
  const answers = [{ ok: true, body: { waiting: true, working: ['a'] } }, { ok: true, body: { pid: 2, health: true } }];
  const { ctx } = loadPluginsTab({ CSS: { escape: (s) => s }, fetch: async (url) => { urls.push(url); const a = answers.shift(); return { ok: a.ok, json: async () => a.body }; } });
  const btn = { dataset: { restartFor: 'chat', restartLabel: 'Restart' }, textContent: 'Restart' };
  const msg = { dataset: { restartMsgFor: 'chat' }, textContent: '' };
  const main = { querySelectorAll: (q) => (q === '[data-restart-for]' ? [btn] : [msg]), querySelector: () => msg };
  ctx.renderPluginsTab = async () => ctx.wireRestartButtons(main);
  ctx.wireRestartButtons(main);
  await btn.onclick();
  assert.equal(btn.textContent, 'Restart now (cuts running replies)');
  assert.match(msg.textContent, /waiting for 1 running chat/);
  await btn.onclick();
  assert.deepEqual(urls, ['/api/plugins/chat/restart', '/api/plugins/chat/restart?force=true']);
});
