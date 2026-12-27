'use strict';

// renderLaneIdlePanel / renderLaneIdleError (lane-idle-panel.js): a plain global <script> of pure string builders, loaded into a bare vm context like stalled-worker-panel.test.js. Run: node --test python/dashboard/static/js/lane-idle-panel.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function load() {
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'lane-idle-panel.js'), 'utf8'), ctx, { filename: 'lane-idle-panel.js' });
  return ctx;
}
function render(rows) {
  const ctx = load();
  ctx.rows = rows;
  return vm.runInContext('renderLaneIdlePanel(rows)', ctx);
}
// The HTML for one lane: from its own section open tag to its close tag.
function laneChunk(html, lane) {
  const chunk = html.split('<section class="lane-idle-lane" data-lane="').find((c) => c.startsWith(lane + '"'));
  return chunk ? chunk.split('</section>')[0] : '';
}

const DAYS = ['2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03'];
function dailyRows(lane, shares) {
  return shares.map((s, i) => ({ lane, day: DAYS[i], onHours: 10, busyHours: 10 * s, busyShare: s, idle: { noWork: 10 * (1 - s), budgetHold: 0, gpuWait: 0, unknown: 0 } }));
}
const worker = [
  ...dailyRows('worker-1', [0.5, 0.4, 0.6, 0.5, 0.3, 0.7, 0.5]),
  { lane: 'worker-1', day: 'total', onHours: 70, busyHours: 35, busyShare: 0.5, idle: { noWork: 35, budgetHold: 0, gpuWait: 0, unknown: 0 }, costPerBusyHour: 0.8 },
];
const reviewer = [
  ...dailyRows('reviewer', [0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1]),
  { lane: 'reviewer', day: 'total', onHours: 70, busyHours: 7, busyShare: 0.1, idle: { noWork: 63, budgetHold: 0, gpuWait: 0, unknown: 0 } },
];

test('empty rows show no data yet', () => {
  const html = render([]);
  assert.match(html, /no data yet/);
  assert.doesNotMatch(html, /lane-idle-bar/);
});

test('fixture rows become the table cells for each lane', () => {
  const html = render([...worker, ...reviewer]);
  const w = laneChunk(html, 'worker-1');
  for (const cell of ['<td>worker-1</td>', '<td>35.0</td>', '<td>70.0</td>', '<td>50%</td>', '<td>0.0</td>', '<td class="lane-idle-cost">$0.80</td>']) assert.ok(w.includes(cell), cell);
  const r = laneChunk(html, 'reviewer');
  for (const cell of ['<td>reviewer</td>', '<td>7.0</td>', '<td>10%</td>', '<td>63.0</td>']) assert.ok(r.includes(cell), cell);
});

test('each lane gets exactly seven day bars', () => {
  const html = render([...worker, ...reviewer]);
  assert.equal((laneChunk(html, 'worker-1').match(/class="lane-idle-bar"/g) || []).length, 7);
  assert.equal((laneChunk(html, 'reviewer').match(/class="lane-idle-bar"/g) || []).length, 7);
});

test('a node without a price shows no cost cell', () => {
  const html = render([...worker, ...reviewer]);
  assert.doesNotMatch(laneChunk(html, 'reviewer'), /lane-idle-cost/);
  assert.match(laneChunk(html, 'worker-1'), /lane-idle-cost/);
});

test('the route error is one line', () => {
  const line = vm.runInContext('renderLaneIdleError()', load());
  assert.match(line, /Lane idle data unavailable/);
  assert.equal(line.includes('\n'), false);
});

test('lane names are escaped', () => {
  const html = render([{ lane: '<b>x', day: 'total', onHours: 1, busyHours: 0, busyShare: 0, idle: { noWork: 1, budgetHold: 0, gpuWait: 0, unknown: 0 } }]);
  assert.doesNotMatch(html, /<b>x/);
  assert.match(html, /&lt;b&gt;x/);
});

const casesHtml = (state) => { const ctx = load(); ctx.s = state; return vm.runInContext('buildDeveloperCasesHtml(s)', ctx); };

test('developer solve rate: the line as given, escaped; no cases says which setting opens them; a failure says so', () => {
  assert.match(casesHtml({ line: 'Developer cases 3/5 solved · design-gap 0/1' }), />Developer cases 3\/5 solved · design-gap 0\/1<\/div>$/);
  assert.match(casesHtml({ line: 'Developer cases: none logged' }), /none logged \(a case is opened only when AGENT_MANAGER_DEVELOPER_TURNS is dry-run or on\)/);
  assert.match(casesHtml({ error: '<b>x' }), /could not be read \(&lt;b&gt;x\)/);
  assert.match(casesHtml(null), /checking/);
});

test('refreshDeveloperCasesLine fetches once, fills the line on the page and is kept for the next redraw', async () => {
  const ctx = load(); const calls = []; const el = { outerHTML: '' };
  ctx.fetchJson = async (u) => { calls.push(u); return { line: 'Developer cases 1/1 solved' }; };
  ctx.document = { getElementById: (id) => (id === 'developer-cases-line' ? el : null) };
  await vm.runInContext('refreshDeveloperCasesLine()', ctx);
  assert.deepEqual(calls, ['/api/developer-cases']);
  assert.match(el.outerHTML, /1\/1 solved/);
  assert.match(vm.runInContext('renderDeveloperCasesLine()', ctx), /1\/1 solved/);
  ctx.fetchJson = async () => { throw new Error('timed out'); };
  await vm.runInContext('refreshDeveloperCasesLine()', ctx);
  assert.match(el.outerHTML, /could not be read \(timed out\)/);
});

test('the Workers tab shows the line and fetches it only when the tab is opened, not on the poll', () => {
  const src = fs.readFileSync(path.join(__dirname, 'workers-tab.js'), 'utf8');
  assert.match(src, /if \(opening && typeof refreshDeveloperCasesLine === 'function'\) refreshDeveloperCasesLine\(\);/);
  assert.equal(src.match(/refreshDeveloperCasesLine\(\)/g).length, 1);
  assert.match(src, /\? renderDeveloperCasesLine\(\) : ''/);
});

test('what loads when the Workers tab opens: the first render after opening and every action redraw, never the poll; leaving the tab arms it again', () => {
  const src = fs.readFileSync(path.join(__dirname, 'workers-tab.js'), 'utf8');
  const part = src.slice(src.indexOf('let workersOpenLoaded'), src.indexOf('async function renderWorkers(isPoll)'));
  const c = require('node:vm').createContext({});
  require('node:vm').runInContext(part, c);
  assert.deepEqual([true, true, true, false, true].map((poll) => c.workersOpening(poll)), [true, false, false, true, false]);
  c.workersTabLeft();
  assert.deepEqual([true, true].map((poll) => c.workersOpening(poll)), [true, false]);
  const main = fs.readFileSync(path.join(__dirname, 'branches-joblist-hardware-tabs.js'), 'utf8');
  assert.match(main.slice(main.indexOf('async function renderMain()')), /if \(activeTab !== 'workers' && typeof workersTabLeft === 'function'\) workersTabLeft\(\);/);
});
