'use strict';

// worker-switch-ui.js: the Workers tab Turn on / Turn off button. A plain global <script> holding only declarations, so it loads into a bare vm context
// (same approach as cloud-spend-panel.test.js). fetch, showToast and renderWorkers are injected as fakes.
// Run: node --test python/dashboard/static/js/worker-switch-ui.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function load(extra = {}) {
  const calls = { fetch: [], toasts: [], renders: 0 };
  const ctx = vm.createContext({
    showToast: (m) => calls.toasts.push(m),
    renderWorkers: async () => { calls.renders += 1; },
    fetch: async (url, init) => { calls.fetch.push({ url, init }); return { ok: true, status: 200, json: async () => ({}) }; },
    ...extra,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'worker-switch-ui.js'), 'utf8'), ctx, { filename: 'worker-switch-ui.js' });
  return { ctx, calls };
}
const call = (ctx, expr, arg) => { ctx.__arg = arg; return vm.runInContext(`${expr}(__arg)`, ctx); };

const on = { instanceId: 'worker-cloud', switchable: true, disabled: false, status: 'working' };

test('workerSwitchState: null without a switch, otherwise on, off, or going off (working or idle)', () => {
  const { ctx } = load();
  const s = (inst) => call(ctx, 'workerSwitchState', inst);
  assert.equal(s(null), null);
  assert.equal(s({ instanceId: 'reviewer', status: 'idle' }), null);
  assert.equal(s({ instanceId: 'worker-cloud', switchable: false, disabled: true }), null);
  assert.equal(s({ ...on }), 'on');
  assert.equal(s({ ...on, disabled: false, status: 'offline' }), 'on');
  assert.equal(s({ ...on, disabled: true, status: 'disabled' }), 'off');
  assert.equal(s({ ...on, disabled: true, status: 'offline' }), 'off');
  assert.equal(s({ ...on, disabled: true, status: 'working' }), 'going-off-working');
  assert.equal(s({ ...on, disabled: true, status: 'queued' }), 'going-off-working');
  assert.equal(s({ ...on, disabled: true, status: 'idle' }), 'going-off-idle');
});

test('buildWorkerSwitchHtml: a worker that is on offers Turn off and sends enabled false', () => {
  const { ctx } = load();
  const html = call(ctx, 'buildWorkerSwitchHtml', on);
  assert.match(html, /class="secondary worker-switch-btn"/);
  assert.match(html, /data-instance-id="worker-cloud"/);
  assert.match(html, /data-next-enabled="false"/);
  assert.match(html, /⏻ Turn off<\/button>/);
  assert.match(html, /finishes the task it is on, then claims nothing/);
  assert.doesNotMatch(html, /badge/);
});

test('buildWorkerSwitchHtml: an off worker offers Turn on (enabled true) with no note; a worker still on a task shows turning off after this task; an idle one turning off', () => {
  const { ctx } = load();
  const off = call(ctx, 'buildWorkerSwitchHtml', { ...on, disabled: true, status: 'disabled' });
  assert.match(off, /data-next-enabled="true"/);
  assert.match(off, /⏻ Turn on<\/button>/);
  assert.doesNotMatch(off, /badge/);
  const working = call(ctx, 'buildWorkerSwitchHtml', { ...on, disabled: true, status: 'working' });
  assert.match(working, /data-next-enabled="true"/);
  assert.match(working, /<span class="badge warn"[^>]*>turning off after this task<\/span>/);
  const idle = call(ctx, 'buildWorkerSwitchHtml', { ...on, disabled: true, status: 'idle' });
  assert.match(idle, /<span class="badge warn"[^>]*>turning off…<\/span>/);
  assert.doesNotMatch(idle, /after this task/);
});

test('buildWorkerSwitchHtml: nothing for a reviewer, the watchdog or an instance without the flag, and a hostile id is escaped', () => {
  const { ctx } = load();
  for (const inst of [{ instanceId: 'reviewer', status: 'idle' }, { instanceId: 'watchdog', status: 'idle' }, { instanceId: 'worker-x', status: 'idle' }, null, undefined]) {
    assert.equal(call(ctx, 'buildWorkerSwitchHtml', inst), '');
  }
  const html = call(ctx, 'buildWorkerSwitchHtml', { ...on, instanceId: 'worker-"><img src=x onerror=alert(1)>' });
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('"><'));
  assert.match(html, /&quot;&gt;&lt;img/);
});

test('workerCardOffClass: only a switchable disabled instance dims its card', () => {
  const { ctx } = load();
  assert.equal(call(ctx, 'workerCardOffClass', { ...on, disabled: true }), ' worker-off');
  assert.equal(call(ctx, 'workerCardOffClass', { ...on, disabled: true, status: 'working' }), ' worker-off');
  assert.equal(call(ctx, 'workerCardOffClass', on), '');
  assert.equal(call(ctx, 'workerCardOffClass', { instanceId: 'reviewer', disabled: true }), '');
  assert.equal(call(ctx, 'workerCardOffClass', null), '');
});

test('setWorkerEnabled: success posts the JSON body to the encoded url and re-renders once', async () => {
  const { ctx, calls } = load();
  const ok = await vm.runInContext("setWorkerEnabled('worker-cloud', false)", ctx);
  assert.equal(ok, true);
  assert.equal(calls.fetch.length, 1);
  assert.equal(calls.fetch[0].url, '/api/instances/worker-cloud/enabled');
  assert.equal(calls.fetch[0].init.method, 'POST');
  assert.equal(calls.fetch[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls.fetch[0].init.body), { enabled: false });
  assert.equal(calls.renders, 1);
  assert.deepEqual(calls.toasts, []);
  await vm.runInContext("setWorkerEnabled('worker-3090', true)", ctx);
  assert.deepEqual(JSON.parse(calls.fetch[1].init.body), { enabled: true });
});

test('setWorkerEnabled: an HTTP error shows the server description in a toast and does not re-render; so does a rejected fetch', async () => {
  const http = load({ fetch: async () => ({ ok: false, status: 404, json: async () => ({ description: "'worker-typo' is not a defined worker lane" }) }) });
  assert.equal(await vm.runInContext("setWorkerEnabled('worker-typo', false)", http.ctx), false);
  assert.equal(http.calls.renders, 0);
  assert.equal(http.calls.toasts.length, 1);
  assert.match(http.calls.toasts[0], /Could not switch worker-typo off: 'worker-typo' is not a defined worker lane/);
  const plain = load({ fetch: async () => ({ ok: false, status: 500, json: async () => { throw new Error('not json'); } }) });
  assert.equal(await vm.runInContext("setWorkerEnabled('worker-cloud', true)", plain.ctx), false);
  assert.match(plain.calls.toasts[0], /Could not switch worker-cloud on: HTTP 500/);
  const down = load({ fetch: async () => { throw new Error('network down'); } });
  assert.equal(await vm.runInContext("setWorkerEnabled('worker-cloud', false)", down.ctx), false);
  assert.match(down.calls.toasts[0], /Could not switch worker-cloud off: network down/);
  assert.equal(down.calls.renders, 0);
});

test('wireWorkerSwitchButtons: a click stops the card from expanding, disables the button and posts the right value', async () => {
  const { ctx, calls } = load();
  const mkBtn = (id, next) => ({ dataset: { instanceId: id, nextEnabled: next }, disabled: false, onclick: null });
  const offBtn = mkBtn('worker-cloud', 'false');
  const onBtn = mkBtn('worker-3090', 'true');
  ctx.__root = { querySelectorAll: (sel) => (sel === '.worker-switch-btn' ? [offBtn, onBtn] : []) };
  vm.runInContext('wireWorkerSwitchButtons(__root)', ctx);
  let stopped = 0;
  offBtn.onclick({ stopPropagation: () => { stopped += 1; } });
  onBtn.onclick({ stopPropagation: () => { stopped += 1; } });
  await new Promise((r) => setImmediate(r));
  assert.equal(stopped, 2);
  assert.equal(offBtn.disabled, true);
  assert.equal(onBtn.disabled, true);
  assert.deepEqual(calls.fetch.map((f) => [f.url, JSON.parse(f.init.body).enabled]), [['/api/instances/worker-cloud/enabled', false], ['/api/instances/worker-3090/enabled', true]]);
});

test('wiring: workers-tab.js has the three guarded hooks and index.html loads worker-switch-ui.js after workers-tab.js with the dimming rule', () => {
  const tab = fs.readFileSync(path.join(__dirname, 'workers-tab.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'index.html'), 'utf8');
  assert.match(tab, /worker-card clickable\$\{typeof workerCardOffClass === 'function' \? workerCardOffClass\(inst\) : ''\}/);
  assert.match(tab, /\$\{typeof buildWorkerSwitchHtml === 'function' \? buildWorkerSwitchHtml\(inst, typeof workerSwitchHostName === 'function' \? workerSwitchHostName\(\) : ''\) : ''\}/);
  assert.match(tab, /if \(typeof wireWorkerSwitchButtons === 'function'\) wireWorkerSwitchButtons\(main\);/);
  const a = html.indexOf('static/js/workers-tab.js');
  const b = html.indexOf('static/js/worker-switch-ui.js');
  assert.ok(a > -1 && b > a, 'worker-switch-ui.js is loaded after workers-tab.js');
  assert.match(html, /\.worker-card\.worker-off \{ opacity: \.65; \}/);
});

test('wireWorkerSwitchButtons asks the machine pause bar to draw when machine-pause-bar.js is loaded, and works without it', () => {
  const seen = [];
  const { ctx } = load({ renderMachinePauseBar: (root) => seen.push(root) });
  ctx.__root = { querySelectorAll: () => [] };
  vm.runInContext('wireWorkerSwitchButtons(__root)', ctx);
  assert.deepEqual(seen, [ctx.__root]);
  const bare = load();
  bare.ctx.__root = { querySelectorAll: () => [] };
  assert.doesNotThrow(() => vm.runInContext('wireWorkerSwitchButtons(__root)', bare.ctx));
});

test('enableBody: no limit sends exactly {enabled:true}; 12 and other 36 add hours; other 0, negative or text gives null', () => {
  const { ctx } = load();
  const b = (c, o) => { ctx.__c = c; ctx.__o = o; return vm.runInContext('enableBody(__c, __o)', ctx); };
  const plain = (v) => JSON.parse(JSON.stringify(v));
  assert.deepEqual(plain(b('none')), { enabled: true });
  assert.deepEqual(plain(b('12')), { enabled: true, hours: 12 });
  assert.deepEqual(plain(b('other', 36)), { enabled: true, hours: 36 });
  assert.deepEqual(plain(b('other', '36.5')), { enabled: true, hours: 36.5 });
  for (const bad of [0, -1, 'abc', '', undefined]) assert.equal(b('other', bad), null);
});

test('a past on-until lane renders as switched off, never as on until', () => {
  const { ctx } = load();
  ctx.__i = { instanceId: 'worker-cloud', status: 'idle', switchable: true, disabled: true, onUntil: '2020-01-01T00:00:00Z' };
  const html = vm.runInContext('buildWorkerSwitchHtml(__i, "")', ctx);
  assert.ok(html.includes('switched off: on-until time passed'), html);
  assert.ok(!html.includes('on until'), html);
});

test('onUntilText: today, tomorrow and null', () => {
  const { ctx } = load();
  const t = (iso, now) => { ctx.__i = iso; ctx.__n = now; return vm.runInContext('onUntilText(__i, __n)', ctx); };
  const now = new Date(2026, 10, 30, 10, 0);
  assert.equal(t(new Date(2026, 10, 30, 21, 20).toISOString(), now), 'on until 21:20 (in 11 h 20 min)');
  assert.equal(t(new Date(2026, 11, 1, 3, 15).toISOString(), now), 'on until 2026-12-01 03:15 (in 17 h 15 min)');
  assert.equal(t(null, now), '');
  assert.equal(t('garbage', now), '');
});

test('buildWorkerSwitchHtml: on-for select with no limit first and selected; on-until text only when onUntil is set', () => {
  const { ctx } = load();
  const html = call(ctx, 'buildWorkerSwitchHtml', on);
  assert.match(html, /<option value="none" selected>no limit<\/option>/);
  for (const v of ['1', '4', '8', '12', '24', 'other']) assert.ok(html.includes('<option value="' + v + '"'));
  assert.match(html, /type="number"/);
  assert.match(html, /data-set-limit="true"/);
  assert.doesNotMatch(html, /on until/);
  const soon = call(ctx, 'buildWorkerSwitchHtml', { ...on, onUntil: new Date(Date.now() + 3600000).toISOString() });
  assert.match(soon, /on until \d\d:\d\d|on until \d{4}-/);
});

test('click on Turn on with other and an invalid number posts nothing and shows the message; a valid one posts hours', async () => {
  const { ctx, calls } = load();
  const msg = { textContent: '' };
  const sel = { value: 'other' };
  const inp = { value: '0' };
  const box = { querySelector: (s) => ({ '.worker-switch-limit': sel, '.worker-switch-other': inp, '.worker-switch-msg': msg })[s] };
  const btn = { dataset: { instanceId: 'worker-cloud', nextEnabled: 'true' }, disabled: false, onclick: null, closest: () => box };
  ctx.__root = { querySelectorAll: (s) => (s === '.worker-switch-btn' ? [btn] : []) };
  vm.runInContext('wireWorkerSwitchButtons(__root)', ctx);
  btn.onclick({ stopPropagation() {} });
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.fetch.length, 0);
  assert.equal(btn.disabled, false);
  assert.match(msg.textContent, /hours above 0/);
  inp.value = '36';
  btn.onclick({ stopPropagation() {} });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(JSON.parse(calls.fetch[0].init.body), { enabled: true, hours: 36 });
});

// HUB1316 (2026-12-08): the Restart button on each local lane card.
test('buildWorkerRestartHtml: a Restart button on a switchable worker lane, none on other cards', () => {
  const { ctx } = load();
  const html = vm.runInContext('buildWorkerRestartHtml({ instanceId: "worker-tuner", switchable: true, status: "idle", pid: 5 }, {})', ctx);
  assert.match(html, /class="secondary worker-restart-btn" data-instance-id="worker-tuner"/);
  assert.match(html, /↻ Restart/);
  assert.doesNotMatch(html, /disabled/);
  assert.equal(vm.runInContext('buildWorkerRestartHtml({ instanceId: "watchdog", switchable: true }, {})', ctx), '');
  assert.equal(vm.runInContext('buildWorkerRestartHtml({ instanceId: "worker-node", switchable: false }, {})', ctx), '');
  const busy = vm.runInContext('buildWorkerRestartHtml({ instanceId: "worker-3090", switchable: true, status: "working" }, {})', ctx);
  assert.match(busy, /the draft in flight stops now and the task resumes after the restart/);
});

test('buildWorkerRestartHtml: no Restart button on a script lane (not a local-worker.sh daemon), one on local and cloud lanes', () => {
  const { ctx } = load();
  assert.equal(vm.runInContext('buildWorkerRestartHtml({ instanceId: "worker-uiconf", switchable: true, provider: "script" }, {})', ctx), '');
  for (const provider of ['local', 'cloud']) {
    assert.match(vm.runInContext(`buildWorkerRestartHtml({ instanceId: "worker-x", switchable: true, provider: "${provider}", stale: true, processAlive: false }, {})`, ctx), /worker-restart-btn/);
  }
});

test('buildWorkerRestartHtml: restarting while the pid is the old one, restarted with the new pid after', () => {
  const { ctx } = load();
  const pending = '{ "worker-tuner": { oldPid: 5 } }';
  const waiting = vm.runInContext(`buildWorkerRestartHtml({ instanceId: "worker-tuner", switchable: true, status: "restarting", pid: 5, daemonPid: 5 }, ${pending})`, ctx);
  assert.match(waiting, /restarting \(was pid 5\)/);
  assert.match(waiting, / disabled>/);
  // right after the click the old heartbeat (old pid, still idle) has not changed yet: still restarting, not restarted
  const notYet = vm.runInContext(`buildWorkerRestartHtml({ instanceId: "worker-tuner", switchable: true, status: "idle", pid: 5, daemonPid: 5 }, ${pending})`, ctx);
  assert.match(notYet, /restarting \(was pid 5\)/);
  const done = vm.runInContext(`buildWorkerRestartHtml({ instanceId: "worker-tuner", switchable: true, status: "idle", pid: 77, daemonPid: 77 }, ${pending})`, ctx);
  assert.match(done, /restarted: pid 77/);
  assert.doesNotMatch(done, / disabled>/);
});

test('restartWorkerLane: POSTs the restart route, remembers the old pid and redraws; a refusal is shown as a toast', async () => {
  const ok = load({ fetch: async (url, init) => ({ ok: true, status: 200, json: async () => ({ ok: true, pid: 42 }) }) });
  ok.ctx.fetchLog = [];
  const res = await vm.runInContext('restartWorkerLane("worker-tuner")', ok.ctx);
  assert.equal(res, true);
  assert.equal(vm.runInContext('workerRestartPending["worker-tuner"].oldPid', ok.ctx), 42);
  assert.equal(ok.calls.renders, 1);
  const refused = load({ fetch: async () => ({ ok: false, status: 409, json: async () => ({ ok: false, error: 'pid 1 is not local-worker.sh worker-tuner' }) }) });
  assert.equal(await vm.runInContext('restartWorkerLane("worker-tuner")', refused.ctx), false);
  assert.match(refused.calls.toasts[0], /is not local-worker.sh worker-tuner/);
});

// 2026-12-20: the Stop button on a lane card (POST /api/instances/<id>/stop-task), with an inline confirm row and no native dialog.
const working = '{ instanceId: "worker-3090", status: "working", currentTaskId: "t-1" }';

test('buildWorkerStopHtml: a Stop button only on a working worker lane or the reviewer, none when idle or on other cards', () => {
  const { ctx } = load();
  const html = vm.runInContext(`buildWorkerStopHtml(${working}, {})`, ctx);
  assert.match(html, /class="secondary worker-stop-btn" data-instance-id="worker-3090" data-task-id="t-1"/);
  assert.match(html, /■ Stop/);
  assert.match(vm.runInContext('buildWorkerStopHtml({ instanceId: "reviewer", status: "working", currentTaskId: "r-1" }, {})', ctx), /worker-stop-btn/);
  assert.equal(vm.runInContext('buildWorkerStopHtml({ instanceId: "worker-3090", status: "idle", currentTaskId: null }, {})', ctx), '');
  assert.equal(vm.runInContext('buildWorkerStopHtml({ instanceId: "worker-3090", status: "idle", currentTaskId: "t-1" }, {})', ctx), '');
  assert.equal(vm.runInContext('buildWorkerStopHtml({ instanceId: "watchdog", status: "working", currentTaskId: "t-1" }, {})', ctx), '');
  assert.equal(vm.runInContext('buildWorkerStopHtml(null, {})', ctx), '');
});

test('buildWorkerStopHtml: the confirm row is inline (stop, stop and archive, cancel); the reviewer has no archive choice; the row wraps for 375 px', () => {
  const { ctx } = load();
  const html = vm.runInContext(`buildWorkerStopHtml(${working}, { "worker-3090": { confirm: true, taskId: "t-1" } })`, ctx);
  assert.match(html, /Stop t-1\?/);
  assert.match(html, /worker-stop-go" data-instance-id="worker-3090" data-archive="false"/);
  assert.match(html, /worker-stop-go" data-instance-id="worker-3090" data-archive="true"/);
  assert.match(html, /worker-stop-cancel/);
  assert.doesNotMatch(html, /worker-stop-btn/);
  assert.match(html, /flex-wrap:wrap/);
  const rev = vm.runInContext('buildWorkerStopHtml({ instanceId: "reviewer", status: "working", currentTaskId: "r-1" }, { reviewer: { confirm: true, taskId: "r-1" } })', ctx);
  assert.doesNotMatch(rev, /data-archive="true"/);
  const busy = vm.runInContext(`buildWorkerStopHtml(${working}, { "worker-3090": { confirm: true, busy: true, taskId: "t-1" } })`, ctx);
  assert.match(busy, /worker-stop-go"[^>]* disabled/);
});

test('buildWorkerStopHtml: the last answer shows as a note, even after the lane went idle, and is escaped', () => {
  const { ctx } = load();
  const html = vm.runInContext('buildWorkerStopHtml({ instanceId: "worker-3090", status: "idle", currentTaskId: null }, { "worker-3090": { msg: "stopped <b>t-1</b>", ok: true } })', ctx);
  assert.match(html, /badge ok worker-stop-note/);
  assert.match(html, /stopped &lt;b&gt;t-1&lt;\/b&gt;/);
  assert.match(vm.runInContext('buildWorkerStopHtml({ instanceId: "worker-3090", status: "idle" }, { "worker-3090": { msg: "Not stopped: x", ok: false } })', ctx), /badge warn worker-stop-note/);
});

test('stopWorkerLane: POSTs stop-task with the shown task id and the archive choice, shows the answer and redraws', async () => {
  const seen = [];
  const { ctx, calls } = load({ fetch: async (url, init) => { seen.push({ url, init }); return { ok: true, status: 200, json: async () => ({ killed: true, taskId: 't-1', message: 'stopped t-1 on worker-3090; the task is back in the queue' }) }; } });
  vm.runInContext('workerStopUi["worker-3090"] = { confirm: true, taskId: "t-1" }', ctx);
  const ok = await vm.runInContext('stopWorkerLane("worker-3090", true)', ctx);
  assert.equal(ok, true);
  assert.equal(seen[0].url, '/api/instances/worker-3090/stop-task');
  assert.equal(seen[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(seen[0].init.body), { taskId: 't-1', archive: true });
  assert.equal(calls.renders, 1);
  assert.match(calls.toasts[0], /stopped t-1/);
  const ui = JSON.parse(vm.runInContext('JSON.stringify(workerStopUi["worker-3090"])', ctx));
  assert.equal(ui.confirm, false);
  assert.equal(ui.ok, true);
});

test('stopWorkerLane: killed false (idle lane), a 409 and a network error are shown as not stopped', async () => {
  const cases = [
    [async () => ({ ok: true, status: 200, json: async () => ({ killed: false, message: "'worker-3090' has no model call in flight to stop (it is idle)" }) }), /Not stopped: 'worker-3090' has no model call/],
    [async () => ({ ok: false, status: 409, json: async () => ({ killed: false, message: "'worker-3090' is running t-9, not 't-1' -- nothing was stopped" }) }), /Not stopped: .*running t-9/],
    [async () => ({ ok: false, status: 404, json: async () => ({ description: 'not a worker lane' }) }), /Not stopped: not a worker lane/],
    [async () => { throw new Error('offline'); }, /Could not stop worker-3090: offline/],
  ];
  for (const [fetchFn, want] of cases) {
    const { ctx, calls } = load({ fetch: fetchFn });
    vm.runInContext('workerStopUi["worker-3090"] = { confirm: true, taskId: "t-1" }', ctx);
    const ok = await vm.runInContext('stopWorkerLane("worker-3090", false)', ctx);
    assert.equal(ok, false);
    assert.match(vm.runInContext('workerStopUi["worker-3090"].msg', ctx), want);
    assert.equal(vm.runInContext('workerStopUi["worker-3090"].ok', ctx), false);
    assert.equal(calls.renders, 1);
  }
});

test('wireWorkerStopButtons: Stop opens the confirm row without a request, Cancel closes it, a go button sends the request; no native dialog is used', async () => {
  const seen = [];
  const { ctx, calls } = load({
    fetch: async (url, init) => { seen.push(url); return { ok: true, status: 200, json: async () => ({ killed: true, message: 'ok' }) }; },
    confirm: () => { throw new Error('native confirm used'); }, alert: () => { throw new Error('native alert used'); }, prompt: () => { throw new Error('native prompt used'); },
  });
  const stop = { dataset: { instanceId: 'worker-3090', taskId: 't-1' }, onclick: null };
  const cancel = { dataset: { instanceId: 'worker-3090' }, onclick: null };
  const go = { dataset: { instanceId: 'worker-3090', archive: 'false' }, disabled: false, onclick: null };
  ctx.__root = { querySelectorAll: (sel) => ({ '.worker-stop-btn': [stop], '.worker-stop-cancel': [cancel], '.worker-stop-go': [go] }[sel] || []) };
  vm.runInContext('wireWorkerStopButtons(__root)', ctx);
  stop.onclick({ stopPropagation() {} });
  await new Promise((r) => setImmediate(r));
  assert.equal(seen.length, 0);
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(workerStopUi["worker-3090"])', ctx)), { confirm: true, taskId: 't-1', msg: '' });
  cancel.onclick({ stopPropagation() {} });
  await new Promise((r) => setImmediate(r));
  assert.equal(vm.runInContext('workerStopUi["worker-3090"].confirm', ctx), false);
  assert.equal(seen.length, 0);
  go.onclick({ stopPropagation() {} });
  await new Promise((r) => setImmediate(r));
  assert.equal(go.disabled, true);
  assert.deepEqual(seen, ['/api/instances/worker-3090/stop-task']);
  assert.ok(calls.renders >= 2);
});

test('the Workers tab card draws the Stop control beside Restart, and the redraw signature includes its state', () => {
  const src = fs.readFileSync(path.join(__dirname, 'workers-tab.js'), 'utf8');
  assert.match(src, /buildWorkerRestartHtml\(inst\) : ''\}\n\s+\$\{typeof buildWorkerStopHtml === 'function' \? buildWorkerStopHtml\(inst\) : ''\}/);
  assert.match(src, /stop: \(typeof workerStopUi !== 'undefined' \? workerStopUi : null\)/);
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, 'worker-switch-ui.js'), 'utf8'), /\b(confirm|alert|prompt)\(/);
});

test('wireWorkerSwitchButtons also wires the Stop buttons of the redrawn cards', async () => {
  const { ctx } = load();
  const stop = { dataset: { instanceId: 'worker-3090', taskId: 't-1' }, onclick: null };
  ctx.__root = { querySelectorAll: (sel) => (sel === '.worker-stop-btn' ? [stop] : []) };
  vm.runInContext('wireWorkerSwitchButtons(__root)', ctx);
  assert.equal(typeof stop.onclick, 'function');
});

test('the reviewer card has a Restart button although it has no switch', () => {
  const vm = require('node:vm');
  const box = {};
  vm.createContext(box);
  vm.runInContext(require('node:fs').readFileSync(require('node:path').join(__dirname, 'worker-switch-ui.js'), 'utf8'), box);
  for (const id of ['reviewer', 'reviewer-2']) assert.match(box.buildWorkerRestartHtml({ instanceId: id, status: 'idle' }, {}), /worker-restart-btn/);
  assert.equal(box.buildWorkerRestartHtml({ instanceId: 'watchdog', status: 'idle' }, {}), '');
});

test('restartWorkerLane on the reviewer: a refusal (ok false) is a failure toast with no pending restart', async () => {
  const refused = load({ fetch: async () => ({ ok: false, status: 409, json: async () => ({ ok: false, error: 'pid 9 is not scripts/review-runner.sh; nothing was signalled' }) }) });
  assert.equal(await vm.runInContext('restartWorkerLane("reviewer")', refused.ctx), false);
  assert.match(refused.calls.toasts[0], /Could not restart reviewer: pid 9 is not scripts\/review-runner.sh/);
  assert.equal(vm.runInContext('workerRestartPending["reviewer"]', refused.ctx), undefined);
  assert.equal(refused.calls.renders, 0);
});

test('restartWorkerLane on the reviewer: ok true without a pid shows the reviewer toast and writes no pending entry', async () => {
  const sent = load({ fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, reviewer: 'reviewer', note: 'the reviewer restarts after its current review' }) }) });
  assert.equal(await vm.runInContext('restartWorkerLane("reviewer")', sent.ctx), true);
  assert.equal(vm.runInContext('workerRestartPending["reviewer"]', sent.ctx), undefined);
  assert.match(sent.calls.toasts[0], /reviewer: the reviewer restarts after its current review/);
  assert.equal(sent.calls.renders, 1);
});

test('restartWorkerLane on the reviewer: missing body.note falls back to the default wording (kills the || -> && mutant at line 235)', async () => {
  const noNote = load({ fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, reviewer: 'reviewer' }) }) });
  assert.equal(await vm.runInContext('restartWorkerLane("reviewer")', noNote.ctx), true);
  assert.match(noNote.calls.toasts[0], /reviewer: the reviewer restarts after its current review/);
  assert.equal(noNote.calls.renders, 1);
});
