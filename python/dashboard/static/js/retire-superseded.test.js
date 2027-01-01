// Retire as superseded (queue-tab.js): the replacement field gates the submit, the POST body carries the replacement unchanged,
// and a refusal shows the server's message and changes nothing client-side. queue-tab.js is a browser script, so it runs in a vm sandbox.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadQueueTab(respond) {
  const toasts = [];
  const renders = [];
  const fetchCalls = [];
  const sb = {
    DESIGN_DECISION_REASONS: [],
    escapeAttr: (s) => String(s),
    escapeHtml: (s) => String(s),
    escapeHtmlBright: (s) => String(s),
    showToast: (msg, kind) => toasts.push({ msg, kind }),
    renderQueueTab: async (state) => { renders.push(state); },
    renderMain: async () => { renders.push('main'); },
    activeTab: 'needs-clarification',
    fetch: async (url, opts) => {
      fetchCalls.push({ url, opts });
      const r = respond(url, opts);
      if (r.throw) throw r.throw;
      return { ok: r.status >= 200 && r.status < 300, status: r.status, statusText: r.statusText || '', json: async () => r.body };
    },
  };
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'queue-tab.js'), 'utf8'), sb);
  // queue-tab.js declares its own renderQueueTab, which replaces the stub above when the file loads; re-point the renders to the recording stubs.
  sb.renderQueueTab = async (state) => { renders.push(state); };
  sb.renderMain = async () => { renders.push('main'); };
  return { sb, toasts, renders, fetchCalls };
}

test('the submit control is disabled while the replacement field is empty', () => {
  const { sb } = loadQueueTab(() => ({ status: 200, body: { ok: true } }));
  for (const v of ['', '   ', null]) assert.equal(sb.retireSupersededSubmitEnabled(v), false);
  for (const v of ['TASK-42', 'feature/merged-thing']) assert.equal(sb.retireSupersededSubmitEnabled(v), true);
  // The rendered Send control starts disabled, so an empty field cannot be submitted.
  assert.match(sb.retireBoxHtml('T1'), /class="secondary retire-send-btn" style="min-height:44px" disabled>Send</);
});

test('a 200 success re-renders from the server for the retired task, with the branch replacement sent unchanged', async () => {
  const { sb, toasts, renders, fetchCalls } = loadQueueTab(() => ({
    status: 200, body: { ok: true, task_id: 'T1', replacement: 'feature/merged-thing' },
  }));
  await sb.retireSuperseded('needs-clarification', 'T1', 'feature/merged-thing', 'p');
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, '/tasks/T1/retire-superseded?project=p');
  assert.equal(fetchCalls[0].opts.method, 'POST');
  assert.deepEqual(JSON.parse(fetchCalls[0].opts.body), { replacement: 'feature/merged-thing' });
  assert.deepEqual(renders, ['needs-clarification']);
  assert.equal(toasts[0].kind, 'info');
});

test('a 400 refusal shows the server error and does not re-render, so the task stays listed', async () => {
  const { sb, toasts, renders } = loadQueueTab(() => ({
    status: 400, body: { ok: false, error: 'replacement not found' },
  }));
  await sb.retireSuperseded('blocked', 'T1', 'TASK-99', 'p');
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].kind, 'error');
  assert.match(toasts[0].msg, /replacement not found/);
  assert.deepEqual(renders, []);
});

test('a rejected request shows an error and does not re-render, so the task stays listed', async () => {
  const { sb, toasts, renders } = loadQueueTab(() => ({ throw: new Error('network down') }));
  await sb.retireSuperseded('blocked', 'T1', 'TASK-99', 'p');
  assert.equal(toasts[0].kind, 'error');
  assert.match(toasts[0].msg, /network down/);
  assert.deepEqual(renders, []);
});

test('the retire path starts no timer', () => {
  const { sb } = loadQueueTab(() => ({ status: 200, body: { ok: true } }));
  for (const fn of [sb.retireSuperseded, sb.retireBoxHtml, sb.retireSupersededSubmitEnabled]) {
    assert.doesNotMatch(fn.toString(), /setTimeout|setInterval|setImmediate/);
  }
});
