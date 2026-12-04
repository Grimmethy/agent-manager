'use strict';

// Guards the browser load wiring of the dashboard's plain-<script> JS files (2026-10-01, the core-ui.js split).
// These files share one global scope with no module system, so a split is only correct if (a) every file in
// static/js is actually loaded by templates/index.html, and (b) every function the inline script reaches at
// load time is defined by a tag ABOVE that inline script. A node:test that require()s a file cannot see
// either failure -- an earlier pipeline split passed its tests while wiring the browser files with require(),
// which a <script src> page cannot run.
//
// Run: node --test python/dashboard/static/js/index-script-order.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const JS_DIR = __dirname;
const INDEX = path.join(JS_DIR, '..', '..', 'templates', 'index.html');
const html = fs.readFileSync(INDEX, 'utf8');

// Every <script ...> tag in document order: { src } for an external one, { inline: true } for an inline block.
function scriptTags(text) {
  const tags = [];
  const re = /<script\b([^>]*)>/gi;
  let m;
  while ((m = re.exec(text))) {
    const src = /\bsrc="([^"]+)"/.exec(m[1]);
    if (src) {
      const file = /(?:^|[\/'"])js\/([^"']+\.js)/.exec(src[1]);
      tags.push({ src: src[1], file: file ? file[1] : null });
    } else {
      tags.push({ inline: true, at: m.index });
    }
  }
  return tags;
}

const tags = scriptTags(html);
const firstInline = tags.findIndex((t) => t.inline);
const beforeInline = tags.slice(0, firstInline).filter((t) => t.file);

// Files in static/js that are deliberately NOT loaded by index.html. Each is an ES module (uses `export`), which a classic <script src> cannot run; each is imported only by its own node:test file. Every other file in static/js must be loaded.
const NOT_LOADED_BY_DESIGN = new Set([
  'branch-card-text.js', // ES module; used only by branch-card-text.test.js
  'branch-confirm-message.js', // ES module; used only by branch-confirm-message.test.js
  'hub-labels.js', // classic script, not wired into index.html; queue-tab.js calls resolveHubLabels only if it exists, so the family parent line is not shown in the browser
  'nav-diff.js', // classic pure helper, not wired into index.html; only its own test imports it
  'plugin-tab-state.js', // classic helper, not wired into index.html; no browser code reads window.PluginTabState
  'tab-stack.js', // classic pure registry, not wired into index.html; only its own test imports it
  'task-detail-deps.js', // classic script, not wired into index.html; no browser code reads TaskDetailDeps
]);

test('every non-test file in static/js is loaded by index.html, and every loaded file exists', () => {
  const loaded = new Set(tags.filter((t) => t.file).map((t) => t.file));
  const onDisk = fs.readdirSync(JS_DIR).filter((f) => f.endsWith('.js') && !f.endsWith('.test.js') && !NOT_LOADED_BY_DESIGN.has(f));
  // Collect every problem before asserting, so one run names all of them (not just the first).
  const problems = [];
  for (const f of NOT_LOADED_BY_DESIGN) if (!fs.existsSync(path.join(JS_DIR, f))) problems.push(`${f} is listed in NOT_LOADED_BY_DESIGN but does not exist`);
  for (const f of onDisk) if (!loaded.has(f)) problems.push(`${f} is in static/js but no <script src> in index.html loads it`);
  for (const f of loaded) if (!fs.existsSync(path.join(JS_DIR, f))) problems.push(`index.html loads ${f} but it does not exist in static/js`);
  assert.equal(problems.length, 0, problems.join('\n'));
});

test('every function the inline script uses at load time is defined by a script ABOVE the inline script', () => {
  assert.ok(firstInline > 0, 'expected an inline <script> after the external ones');
  // Load every external script above the inline block, in order, into ONE shared global scope (what a browser does).
  // The files hold only declarations at top level, so a bare sandbox is enough; a load-time reference to a missing
  // name would throw here.
  const ctx = vm.createContext({ console, setInterval: () => 0, setTimeout: () => 0, document: { getElementById: () => null }, window: {}, localStorage: {} });
  for (const t of beforeInline) {
    vm.runInContext(fs.readFileSync(path.join(JS_DIR, t.file), 'utf8'), ctx, { filename: t.file });
  }
  const mustExist = [
    'updateStaleTimers', 'renderWorkers', 'setWorkerModel', 'setWorkerTask', 'toggleWorkerExpand', 'renderCompletedTasksSection',
    'mountPersistentSidebarPlugins', 'sendTextToChat', 'renderClaudeSettingsPanel', 'wireClaudeSettingsPanel', 'renderClaudeUsagePanel', 'openGlobalBrainDumpModal',
    'fetchJson', 'renderNav', 'showToast', 'postTaskAction', 'renderQueueTab', 'renderPluginsTab', 'safeSourceNames', 'openNewTaskModal',
    'wireHubSort', 'setHubPriority', 'hubTag', 'hubProgressChip', 'wireQueueSourceFilter',
    'renderPluginsTab', 'pipelineFlagBadges',
    'renderModelsTab', 'buildBenchmarkPanelHtml', 'wireBenchmarkPanel', 'buildRadarChartSvg', 'buildResponseTable', 'renderDeepDiveTab', 'renderDiscoveryTab',
  ];
  for (const name of mustExist) assert.equal(vm.runInContext(`typeof ${name}`, ctx), 'function', `${name} is not defined by the scripts above the inline block`);
  // The inline block's own load-time schedule must reference only names that exist by then.
  const inline = html.slice(tags[firstInline].at);
  for (const m of inline.matchAll(/setInterval\(\s*([A-Za-z_$][\w$]*)\s*,/g)) {
    assert.equal(vm.runInContext(`typeof ${m[1]}`, ctx), 'function', `inline script schedules ${m[1]} but nothing above defines it`);
  }
});

test('index.html loads lane-idle-panel.js before the inline script (FF-6: the Workers tab idle panel)', () => {
  const idx = tags.findIndex((t) => t.file === 'lane-idle-panel.js');
  assert.ok(idx >= 0, 'index.html does not load /static/js/lane-idle-panel.js (FF-6: the Workers tab idle panel)');
  assert.ok(idx < firstInline, 'lane-idle-panel.js must be loaded before the inline script');
});

test('no browser-loaded file uses require() or an unguarded module.exports', () => {
  for (const t of tags.filter((x) => x.file)) {
    // full-line // comments are prose (the moved files' headers say "no require()"), not code
    const text = fs.readFileSync(path.join(JS_DIR, t.file), 'utf8').replace(/^[ \t]*\/\/.*$/gm, '');
    assert.doesNotMatch(text, /\brequire\s*\(/, `${t.file}: require() is not defined in a browser`);
    const unguarded = text.replace(/^[ \t]*if\s*\(\s*typeof\s+(?:module|exports)\b[^)]*\)[^\n]*$/gm, '');
    assert.doesNotMatch(unguarded, /\bmodule\.exports\b/, `${t.file}: module.exports outside a typeof-module guard`);
  }
});
