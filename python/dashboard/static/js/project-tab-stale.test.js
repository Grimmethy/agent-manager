'use strict';
// Run: node --test python/dashboard/static/js/project-tab-stale.test.js
// A tab left while the Project tab is still loading its status must not get the Project page drawn over it. Loads the REAL core-ui.js (switchToTab,
// renderStaleCheck) and the REAL project-tab.js into one vm context; the network is a promise the test settles by hand.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load() {
  const main = { innerHTML: 'WORK QUEUE PAGE' };
  const pending = [];
  const ctx = vm.createContext({
    console,
    localStorage: { getItem: () => null, setItem() {} },
    sessionStorage: { getItem: () => null, setItem() {} },
    document: { getElementById: (id) => (id === 'main' ? main : { style: {}, addEventListener() {}, closest: () => ({ style: {} }), value: '' }), createElement: () => ({}) },
    window: { matchMedia: () => ({ matches: false, addEventListener() {} }) },
    counts: {}, activeTab: 'workers', severityForTab: () => '', TAB_COUNT_SEVERITY_THRESHOLDS: {},
    lastSyncedActiveRepoRoot: '', projectPath: '', includeApply: false, skipPush: true, grepDirs: '',
    setProjectPath() {}, escapeAttr: (s) => String(s),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'core-ui.js'), 'utf8'), ctx, { filename: 'core-ui.js' });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'project-tab.js'), 'utf8'), ctx, { filename: 'project-tab.js' });
  // core-ui.js defines its own fetchJson; the network is replaced after it loads.
  ctx.fetchJson = () => new Promise((resolve) => pending.push(resolve));
  // Rendering and the other tabs' entry points are not under test; the project page's own follow-up loaders are stubbed out.
  vm.runInContext('renderNav = () => {}; renderMain = async () => {}; enterBrainDumpTab = async () => {}; enterBranchesTab = async () => {}; enterHygieneTab = async () => {};'
    + ' loadProjectHistory = async () => {}; renderProjectOptions = async () => {}; refreshPipelineStatus = async () => {}; refreshProjectStatus = async () => {};'
    + ' TABS = [{ key: "project", label: "Project" }, { key: "work-queue", label: "Work queue" }];', ctx);
  return { ctx, main, pending };
}

test('a tab chosen while the project status is loading keeps its page: the late project page is not drawn', async () => {
  const { ctx, main, pending } = load();
  const entering = ctx.enterProjectTab();            // the Project tab starts loading (its status request is pending)
  ctx.switchToTab('work-queue');                     // 500 ms later the person taps Work queue; renderMain is stubbed and leaves #main alone
  assert.equal(pending.length, 1);
  pending[0]({ activeRepoRoot: '/r', includeApply: false, skipPush: true });   // the status answers some seconds later
  await entering;
  assert.equal(main.innerHTML, 'WORK QUEUE PAGE');
});

test('with no other tab chosen the project page is drawn as before', async () => {
  const { ctx, main, pending } = load();
  const entering = ctx.enterProjectTab();
  pending[0]({ activeRepoRoot: '/r', includeApply: false, skipPush: true });
  await entering;
  assert.match(main.innerHTML, /id="project-select"/);
});

// The page's follow-up loaders run in this order; whichever one the person leaves during, the next must not run.
const ORDER = ['loadProjectHistory', 'renderProjectOptions', 'refreshPipelineStatus', 'refreshProjectStatus'];
// The apply-copy line in the toggles row: one element, three variants, set from the status without needing #pipeline-panel.
function applyCopyCtx() {
  const { ctx } = load();
  const el = { textContent: '' };
  ctx.document.getElementById = (id) => (id === 'pipeline-apply-copy' ? el : null);
  return { ctx, el };
}

test('apply-copy line: in-place and no applyRepoRoot shows the default line', () => {
  const { ctx, el } = applyCopyCtx();
  ctx.renderApplyCopyLine({ applyMode: 'in-place' });
  assert.equal(el.textContent, 'Apply copy: this checkout (the default). For its own copy, set applyMode to dedicated for this project in projects.json.');
  const absent = applyCopyCtx();
  absent.ctx.renderApplyCopyLine({});
  assert.equal(absent.el.textContent, 'Apply copy: this checkout (the default). For its own copy, set applyMode to dedicated for this project in projects.json.');
});

test('apply-copy line: dedicated and no applyRepoRoot shows its own clone', () => {
  const { ctx, el } = applyCopyCtx();
  ctx.renderApplyCopyLine({ applyMode: 'dedicated', applyRepoRoot: '' });
  assert.equal(el.textContent, 'Apply copy: its own clone (applyMode: dedicated).');
});

test('apply-copy line: a set applyRepoRoot is shown exactly as supplied', () => {
  const { ctx, el } = applyCopyCtx();
  ctx.renderApplyCopyLine({ applyMode: 'dedicated', applyRepoRoot: '/srv/<b>clone</b>' });
  assert.equal(el.textContent, '/srv/<b>clone</b>');
});

for (let k = 0; k < ORDER.length - 1; k += 1) {
  test(`switching away during ${ORDER[k]} stops ${ORDER[k + 1]}`, async () => {
    const { ctx, pending } = load();
    vm.runInContext(`globalThis.__ran = []; ${ORDER.map((n) => `${n} = async () => { globalThis.__ran.push('${n}'); ${n === ORDER[k] ? 'switchToTab("work-queue");' : ''} };`).join(' ')}`, ctx);
    const entering = ctx.enterProjectTab();
    pending[0]({});
    await entering;
    assert.deepEqual(Array.from(vm.runInContext('globalThis.__ran', ctx)), ORDER.slice(0, k + 1));
  });
}
