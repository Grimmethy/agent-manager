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
