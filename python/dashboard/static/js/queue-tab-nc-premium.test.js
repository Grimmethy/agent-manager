const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// queue-tab.js is a browser <script>; load it into a sandbox with the few globals it reads.
const src = fs.readFileSync(path.join(__dirname, 'queue-tab.js'), 'utf8');
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
const toasts = [];
const ctx = {
  DESIGN_DECISION_REASONS: [],
  escapeHtml: esc,
  escapeAttr: esc,
  QueueView: {
    ncRowSummary: (nc) => ({ question: (nc && nc.question) || '', options: (nc && nc.options) || 0 }),
    ncOwnerStatus: (t) => t.ownerStatus || '',
  },
  showToast: (msg, kind) => toasts.push([msg, kind]),
  fetch: null,
};
vm.createContext(ctx);
vm.runInContext(src, ctx);
const { ncQuestionRowHtml, wireNcPremium } = ctx;

function fakeButton(id, project) {
  const errEl = { textContent: '' };
  const btn = { dataset: { id, project }, disabled: false };
  btn.parentElement = { querySelector: (sel) => (sel === '.nc-premium-error' ? errEl : null) };
  return { btn, errEl };
}

test('renders question text, footer and premium button for tasks 7, 8, 9', () => {
  const rows = {
    'HUB1332-07': ncQuestionRowHtml({ id: 'HUB1332-07', project: 'alpha', hiddenRepeats: 2, needsClarification: { question: 'Which path for task seven?', options: 2 } }),
    'HUB1332-08': ncQuestionRowHtml({ id: 'HUB1332-08', project: 'alpha', hiddenRepeats: 0, needsClarification: { question: 'Keep both for task eight?' } }),
    'HUB1332-09': ncQuestionRowHtml({ id: 'HUB1332-09', project: 'beta', needsClarification: { question: 'Ship task nine now?' } }),
  };
  const questions = { 'HUB1332-07': 'Which path for task seven?', 'HUB1332-08': 'Keep both for task eight?', 'HUB1332-09': 'Ship task nine now?' };
  for (const id of Object.keys(rows)) {
    assert.ok(rows[id].includes(`data-id="${id}"`), `row ${id} present`);
    assert.ok(rows[id].includes(questions[id]), `row ${id} shows its question`);
    assert.ok(rows[id].includes('nc-premium-btn'), `row ${id} has Set premium button`);
    assert.ok(rows[id].includes('Set premium'), `row ${id} button label`);
  }
  assert.ok(rows['HUB1332-07'].includes('+2 repeats hidden'), 'task 7 footer shows hidden repeats');
  assert.ok(!rows['HUB1332-08'].includes('repeats hidden'), 'task 8 has no footer');
  assert.ok(!rows['HUB1332-09'].includes('repeats hidden'), 'task 9 has no footer');
});

test('fetch rejects: row stays, error beside button, button re-enabled, fetch called once', async () => {
  const { btn, errEl } = fakeButton('HUB1332-07', 'alpha');
  let calls = 0;
  ctx.fetch = async () => { calls++; throw new TypeError('network down'); };
  wireNcPremium({ querySelectorAll: () => [btn] });
  const pending = btn.onclick({ stopPropagation() {} });
  assert.equal(btn.disabled, true, 'disabled while pending');
  await pending;
  assert.equal(calls, 1, 'fetch called exactly once');
  assert.equal(btn.disabled, false, 'button re-enabled');
  assert.match(errEl.textContent, /network down/, 'error shown beside button');
});

test('non-2xx response shows HTTP status beside button and re-enables it', async () => {
  const { btn, errEl } = fakeButton('HUB1332-08', 'alpha');
  ctx.fetch = async () => ({ ok: false, status: 500 });
  wireNcPremium({ querySelectorAll: () => [btn] });
  await btn.onclick({ stopPropagation() {} });
  assert.match(errEl.textContent, /HTTP 500/);
  assert.equal(btn.disabled, false);
});

test('success posts enabled true to the premium-priority route', async () => {
  const { btn, errEl } = fakeButton('HUB1332-09', 'beta');
  const seen = [];
  ctx.fetch = async (url, opts) => { seen.push({ url, opts }); return { ok: true, status: 200 }; };
  wireNcPremium({ querySelectorAll: () => [btn] });
  await btn.onclick({ stopPropagation() {} });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, '/api/task-anywhere/HUB1332-09/premium-priority');
  assert.equal(seen[0].opts.method, 'POST');
  assert.deepEqual(JSON.parse(seen[0].opts.body), { enabled: true });
  assert.equal(errEl.textContent, '');
});

test('premium button carries the task project as data-project', () => {
  const html = ncQuestionRowHtml({ id: 'HUB1332-11', project: 'alpha-proj', needsClarification: { question: 'Q?' } });
  assert.ok(html.includes('data-project="alpha-proj"'), 'data-project equals the task project');
});

test('premium button data-project is empty when the task has no project', () => {
  const html = ncQuestionRowHtml({ id: 'HUB1332-12', needsClarification: { question: 'Q?' } });
  assert.ok(html.includes('data-project=""'), 'empty data-project fallback');
});

test('escapes openQuestions HTML', () => {
  const html = ncQuestionRowHtml({ id: 'HUB1332-10', needsClarification: { question: '<img src=x onerror=alert(1)>' } });
  assert.ok(html.includes('&lt;img'), 'question is escaped');
  assert.ok(!html.includes('<img'), 'no raw img tag');
});

test('owner status line is rendered when QueueView supplies a status', () => {
  const html = ncQuestionRowHtml({ id: 'HUB1332-13', project: 'alpha', ownerStatus: 'waiting on owner since 2026-11-02', needsClarification: { question: 'Q?' } });
  assert.ok(html.includes('nc-owner-status'), 'status line element present');
  assert.ok(html.includes('waiting on owner since 2026-11-02'), 'status text shown');
});

test('no owner status line when QueueView supplies no status', () => {
  const html = ncQuestionRowHtml({ id: 'HUB1332-14', project: 'alpha', needsClarification: { question: 'Q?' } });
  assert.ok(!html.includes('nc-owner-status'), 'no status line');
});
