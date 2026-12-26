'use strict';
// Run: node --test python/dashboard/static/js/project-tab-status-stale.test.js
// refreshPipelineStatus waits for /api/pipeline/status and then draws on the Project page. When the person left the Project tab during that wait the page is gone;
// the old code then read the missing ".path-row" and threw "Cannot read properties of null (reading 'appendChild')" (seen on every dashboard load at 375 px, 2026-12-17).
// Loads the REAL project-tab.js; the page, the network and the helpers around it are stubs the test settles by hand.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load({ connected }) {
  const pending = [];
  const calls = { querySelector: 0, created: 0, appended: 0 };
  const panel = { innerHTML: '', isConnected: connected };
  const row = { appendChild() { calls.appended += 1; } };
  const ctx = vm.createContext({
    console,
    localStorage: { getItem: () => null, setItem() {} },
    document: {
      getElementById: (id) => (id === 'pipeline-panel' ? panel : null),
      querySelector: (sel) => { calls.querySelector += 1; return panel.isConnected && sel === '.path-row' ? row : null; },
      createElement: () => { calls.created += 1; return { style: {}, insertAdjacentElement() {}, remove() {} }; },
    },
    escapeHtml: (s) => String(s), escapeAttr: (s) => String(s),
    stopControls: () => ({ disabled: false, label: 'Stop', showForce: false }),
    projectPath: '', startPipeline() {}, renderProjectSwitchNoticeHtml: () => '',
    pipelineStarting: false, pipelineStartedAt: 0, PIPELINE_START_GRACE_MS: 1,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'project-tab.js'), 'utf8'), ctx, { filename: 'project-tab.js' });
  ctx.fetchJson = () => new Promise((resolve) => pending.push(resolve));
  return { ctx, panel, pending, calls };
}

test('a status that answers after the Project tab was left draws nothing and does not throw', async () => {
  const { ctx, panel, pending, calls } = load({ connected: true });
  const refreshing = ctx.refreshPipelineStatus();
  panel.isConnected = false;                       // the person tapped another tab while the status was loading
  pending[0]({ running: false, activeRepoRoot: '' });
  await refreshing;                                // the old code rejected here with the null appendChild error
  assert.equal(panel.innerHTML, '');
  assert.equal(calls.querySelector, 0);
  assert.equal(calls.created, 0);
});

test('with the Project tab still open the status is drawn and the start button is added to the path row', async () => {
  const { ctx, panel, pending, calls } = load({ connected: true });
  const refreshing = ctx.refreshPipelineStatus();
  pending[0]({ running: false, activeRepoRoot: '' });
  await refreshing;
  assert.match(panel.innerHTML, /No project configured yet/);
  assert.equal(calls.created, 1);
  assert.equal(calls.appended, 1);
});

test('the guard sits right after the status request, before the page is drawn on', () => {
  const src = fs.readFileSync(path.join(__dirname, 'project-tab.js'), 'utf8');
  assert.match(src, /status = await fetchJson\('\/api\/pipeline\/status'\);[\s\S]{0,260}\n  if \(!panel\.isConnected\) return;[^\n]*\n  if \(status\.running\) \{/);
});
