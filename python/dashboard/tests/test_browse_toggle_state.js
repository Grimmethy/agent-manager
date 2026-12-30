// Node test (friction 679): the Project tab's Browse toggle starts closed on every render, and the path box shows a Linux example.
// enterProjectTab is run from project-tab.js itself with a small fake document; nothing is re-implemented here.
'use strict';
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'static', 'js', 'project-tab.js'), 'utf8');
const startAt = src.indexOf('async function enterProjectTab()');
const endAt = src.indexOf('\nasync function ', startAt + 10);
assert.ok(startAt >= 0 && endAt > startAt, 'enterProjectTab found');
const body = src.slice(startAt, endAt);

const html = [];
const fakeEl = () => ({ style: {}, addEventListener() {}, value: '', set innerHTML(v) { html.push(v); }, get innerHTML() { return ''; }, querySelector: () => fakeEl(), appendChild() {} });
const document = { getElementById: () => fakeEl(), createElement: () => fakeEl(), querySelector: () => fakeEl(), addEventListener() {} };
const noop = async () => ({});
const state = { browserOpen: true, projectPath: '', lastSyncedActiveRepoRoot: '' };
const run = new Function('document', 'state', 'fetchJson', 'localStorage', 'escapeAttr', 'escapeHtml', `
  let browserOpen = state.browserOpen, projectPath = '', lastSyncedActiveRepoRoot = '', grepDirs = '', includeApply = false, skipPush = false;
  const setProjectPath = () => {};
  ${body.replace(/^async function enterProjectTab\(\)/, 'async function enterProjectTabUnderTest()')}
  return { go: () => enterProjectTabUnderTest().catch((e) => { state.error = e; }), open: () => browserOpen };
`);
const h = run(document, state, async () => ({}), { setItem() {}, getItem() { return null; } }, (x) => String(x), (x) => String(x));
h.go().then(() => {
  const page = html.join('\n');
  assert.ok(page.length > 0, `the page template was drawn (${state.error ? state.error.message : 'no error'})`);
  assert.strictEqual(h.open(), false, 'browserOpen is reset on render');
  assert.ok(!/C:\\/.test(page), 'no Windows path in the placeholder');
  assert.ok(/placeholder="\/home\//.test(page), 'a Linux example is shown');
  console.log('ok test_browse_toggle_state');
});
