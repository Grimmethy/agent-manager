'use strict';

// The Workers tab reviewer row (worker-switch-ui.js): a Restart reviewer button that opens the SAME inline confirm row as Stop
// (span.worker-stop-confirm), POSTs once to /api/instances/reviewer/restart, and shows the refusal text in the card's note line.
// Run: node --test python/dashboard/static/js/worker-switch-ui-reviewer.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function load(fetchImpl) {
  const calls = { fetch: [], toasts: [], renders: 0 };
  const ctx = vm.createContext({
    showToast: (m) => calls.toasts.push(m),
    renderWorkers: async () => { calls.renders += 1; },
    fetch: fetchImpl || (async (url, init) => { calls.fetch.push({ url, init }); return { ok: true, status: 200, json: async () => ({ ok: true, pid: 42, note: 'the reviewer restarts after its current review; the dead-process loop starts it again' }) }; }),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'worker-switch-ui.js'), 'utf8'), ctx, { filename: 'worker-switch-ui.js' });
  return { ctx, calls };
}

const reviewerIdle = '{ instanceId: "reviewer", status: "idle", currentTaskId: null }';

test('reviewer row: an idle reviewer shows the Restart reviewer button and no confirm', () => {
  const { ctx } = load();
  const html = vm.runInContext(`buildWorkerStopHtml(${reviewerIdle}, {})`, ctx);
  assert.match(html, /worker-restart-reviewer-btn/);
  assert.match(html, /Restart reviewer/);
  assert.doesNotMatch(html, /worker-stop-confirm/);
});

test('reviewer row: the restart confirm is the same worker-stop-confirm row, with the restart text and no archive choice', () => {
  const { ctx } = load();
  const html = vm.runInContext(`buildWorkerStopHtml(${reviewerIdle}, { reviewer: { confirm: true, mode: 'restart' } })`, ctx);
  assert.match(html, /class="worker-stop-confirm"/);
  assert.match(html, /restarts after its current review/);
  assert.match(html, /data-mode="restart"/);
  assert.doesNotMatch(html, /Stop and archive/);
});

test('reviewer row: confirm sends exactly one POST to /api/instances/reviewer/restart', async () => {
  const { ctx, calls } = load();
  await vm.runInContext(`restartReviewer('reviewer')`, ctx);
  assert.equal(calls.fetch.length, 1);
  assert.equal(calls.fetch[0].url, '/api/instances/reviewer/restart');
  assert.equal(calls.fetch[0].init.method, 'POST');
});

test('reviewer row: cancelling the confirm sends no request', () => {
  const { ctx, calls } = load();
  // Cancel only clears the confirm state; it never calls restartReviewer, so nothing is fetched.
  vm.runInContext(`buildWorkerStopHtml(${reviewerIdle}, { reviewer: { confirm: false, mode: 'restart' } })`, ctx);
  assert.equal(calls.fetch.length, 0);
});

test('reviewer row: a 409 refusal shows its error text in the note line', async () => {
  const refused = 'refused: no reviewer pid file for \'reviewer\' (/x/review-runner.pid)';
  const { ctx } = load(async () => ({ ok: false, status: 409, json: async () => ({ ok: false, error: refused }) }));
  await vm.runInContext(`restartReviewer('reviewer')`, ctx);
  const html = vm.runInContext(`buildWorkerStopHtml(${reviewerIdle}, workerStopUi)`, ctx);
  assert.match(html, /worker-stop-note/);
  assert.ok(html.includes('refused: no reviewer pid file'), html);
});
