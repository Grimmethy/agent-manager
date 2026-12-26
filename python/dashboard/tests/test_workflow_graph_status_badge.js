// Node tests for the Graph view's status badge (HUB1200 2/3): wfStatusBadge passes the heartbeat's currentPass to statusLabel.
// Loads worker-status-helpers.js and workflow-graph-view.js into one bare vm context, the way test_worker_status_helpers.js loads the helpers.
// Run: node --test python/dashboard/tests/test_workflow_graph_status_badge.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const JS_DIR = path.join(__dirname, '..', 'static', 'js');

function load() {
  const ctx = vm.createContext({ console });
  for (const f of ['worker-status-helpers.js', 'workflow-graph-view.js']) {
    const file = path.join(JS_DIR, f);
    vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  }
  return ctx;
}

const ctx = load();

// The badge is '<span class="badge CLS">LABEL</span>'; return the LABEL text.
function badgeText(runtime) {
  const html = ctx.wfStatusBadge(runtime);
  const m = /^<span class="badge [^"]*">([^<]*)<\/span>$/.exec(html);
  assert.ok(m, `unexpected badge html: ${html}`);
  return m[1];
}

test('paused runtime with the memory-pressure pass renders "paused: memory pressure"', () => {
  assert.equal(badgeText({ status: 'paused', currentPass: 'ram', stale: false }), 'paused: memory pressure');
});

test('paused runtime with no pass field renders "paused: GPU session"', () => {
  assert.equal(badgeText({ status: 'paused', stale: false }), 'paused: GPU session');
  assert.equal(badgeText({ status: 'paused', currentPass: null, stale: false }), 'paused: GPU session');
});

test('stale runtime renders "STALE" whatever its pass field', () => {
  assert.equal(badgeText({ status: 'paused', currentPass: 'ram', stale: true }), 'STALE');
  assert.equal(badgeText({ status: 'paused', stale: true }), 'STALE');
  assert.equal(badgeText({ status: 'working', currentPass: 'eval 4/12', stale: true }), 'STALE');
});

test('a non-paused runtime ignores its pass field', () => {
  assert.equal(badgeText({ status: 'working', currentPass: 'ram', stale: false }), 'working');
});

test('a missing runtime renders nothing', () => {
  assert.equal(ctx.wfStatusBadge(null), '');
});
