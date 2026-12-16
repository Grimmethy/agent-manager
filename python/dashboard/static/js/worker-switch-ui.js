// Workers tab on/off switch: the Turn on / Turn off button on each worker card, the note shown while a switched-off worker finishes its task, and the POST that flips it
// (POST /api/instances/<id>/enabled; docs/agents/lanes.md "Switching a worker off"). A plain global <script> (no require/module.exports) loaded by index.html right
// after workers-tab.js, whose renderWorkers() calls buildWorkerSwitchHtml(inst) and workerCardOffClass(inst) while building a card and wireWorkerSwitchButtons(main)
// afterwards. The builders are pure string functions (no DOM), so they load into a bare vm context for tests.

function workerSwitchEsc(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// null (no switch on this card) | 'on' | 'off' | 'going-off-working' | 'going-off-idle'. A worker switched off that is still on a task keeps its real status until it finishes;
// once idle its heartbeat status becomes disabled.
function workerSwitchState(inst) {
  if (!inst || inst.switchable !== true) return null;
  if (!inst.disabled) return 'on';
  if (inst.status === 'disabled' || inst.status === 'offline') return 'off';
  if (inst.status === 'working' || inst.status === 'queued') return 'going-off-working';
  return 'going-off-idle';
}

// Host name shown in switch tooltips and the Workers header: the page's own hostname, '' when unknown.
function workerSwitchHostName() {
  return (typeof location !== 'undefined' && location.hostname) ? location.hostname : '';
}

// Returns RAW (unescaped) text; the caller escapes it once. Falls back to 'this machine' when the host is unknown.
function workerSwitchHostLabel(host) {
  return host ? String(host) : 'this machine';
}

function workerSwitchTitle(turningOn, host) {
  const where = 'this lane on ' + workerSwitchHostLabel(host) + ' only';
  return turningOn
    ? 'Turns on ' + where + ': it starts claiming tasks again within about one tick (30 seconds).'
    : 'Turns off ' + where + ': it finishes the task it is on, then claims nothing until you turn it back on. The process keeps running.';
}

function workersHeaderLine(host) {
  return 'Switches here control ' + workerSwitchHostLabel(host) + ' only; node lanes are listed read-only.';
}

function buildWorkerSwitchHtml(inst, host) {
  const state = workerSwitchState(inst);
  if (!state) return '';
  const turningOn = state !== 'on';
  const title = workerSwitchTitle(turningOn, host);
  const notes = {
    'going-off-working': '<span class="badge warn" title="Switched off: it finishes its current task, then claims nothing">turning off after this task</span>',
    'going-off-idle': '<span class="badge warn" title="Switched off: it stops claiming at its next tick">turning off…</span>',
  };
  const id = workerSwitchEsc(inst.instanceId);
  const untilPassed = inst.disabled === true && !!inst.onUntil && new Date(inst.onUntil).getTime() <= Date.now();
  const until = untilPassed ? 'switched off: on-until time passed' : onUntilText(inst.onUntil, new Date());
  const options = WORKER_ON_FOR_CHOICES.map((c, i) => '<option value="' + c.value + '"' + (i === 0 ? ' selected' : '') + '>' + c.label + '</option>').join(' ');
  const control = '<span class="worker-switch-limit-wrap" style="margin-left:6px">on for '
    + '<select class="worker-switch-limit" data-instance-id="' + id + '" title="How long the lane stays on before it switches itself off"> ' + options + ' </select> '
    + '<input type="number" class="worker-switch-other" min="0" step="any" placeholder="hours" style="display:none;width:5em"> '
    + (state === 'on' ? '<button type="button" class="secondary worker-switch-btn" data-instance-id="' + id + '" data-next-enabled="true" data-set-limit="true" title="Give this lane the chosen limit">Set</button> ' : '')
    + '<span class="worker-switch-msg" style="color:#c0392b"> </span></span>';
  return '<span class="worker-switch-box" data-instance-id="' + id + '"> '
    + '<button type="button" class="secondary worker-switch-btn" data-instance-id="' + id
    + '" data-next-enabled="' + (turningOn ? 'true' : 'false') + '" title="' + workerSwitchEsc(title) + '" style="margin-top:4px">'
    + (turningOn ? '⏻ Turn on' : '⏻ Turn off') + '</button>' + (notes[state] ? ' ' + notes[state] : '')
    + (until ? ' <span class="worker-switch-until">' + workerSwitchEsc(until) + '</span>' : '')
    + control + '</span>';
}

const WORKER_ON_FOR_CHOICES = [
  { value: 'none', label: 'no limit' },
  { value: '1', label: '1 hour' },
  { value: '4', label: '4 hours' },
  { value: '8', label: '8 hours' },
  { value: '12', label: '12 hours' },
  { value: '24', label: '24 hours' },
  { value: 'other', label: 'other' },
];
const WORKER_OTHER_HOURS_MSG = 'Enter a number of hours above 0';

// Request body for switching a lane on: no limit -> exactly {enabled:true}; a preset or a valid 'other' adds hours. null when 'other' is not a positive number.
function enableBody(choice, otherHours) {
  if (choice === undefined || choice === null || choice === 'none' || choice === '') return { enabled: true };
  let hours;
  if (choice === 'other') {
    if (typeof otherHours === 'string' && otherHours.trim() === '') return null;
    if (typeof otherHours !== 'number' && typeof otherHours !== 'string') return null;
    hours = Number(otherHours);
  } else {
    hours = Number(choice);
  }
  if (!Number.isFinite(hours) || hours <= 0) return null;
  return { enabled: true, hours };
}

function workerPad2(n) {
  return (n < 10 ? '0' : '') + n;
}

// 'on until HH:MM (in 11 h 20 min)' in local time, with the date when not today; '' when there is no limit.
function onUntilText(iso, now) {
  if (iso === undefined || iso === null || iso === '') return '';
  const end = new Date(iso);
  const endMs = end.getTime();
  if (Number.isNaN(endMs)) return '';
  const start = now ? new Date(now) : new Date();
  const hm = workerPad2(end.getHours()) + ':' + workerPad2(end.getMinutes());
  const sameDay = end.getFullYear() === start.getFullYear() && end.getMonth() === start.getMonth() && end.getDate() === start.getDate();
  const date = end.getFullYear() + '-' + workerPad2(end.getMonth() + 1) + '-' + workerPad2(end.getDate());
  const mins = Math.max(0, Math.round((endMs - start.getTime()) / 60000));
  const left = mins >= 60 ? Math.floor(mins / 60) + ' h ' + (mins % 60) + ' min' : mins + ' min';
  return 'on until ' + (sameDay ? '' : date + ' ') + hm + ' (in ' + left + ')';
}

function workerCardOffClass(inst) {
  return inst && inst.switchable === true && inst.disabled ? ' worker-off' : '';
}

async function setWorkerEnabled(instanceId, enabled, body) {
  const verb = enabled ? 'on' : 'off';
  let res;
  try {
    res = await fetch('/api/instances/' + encodeURIComponent(instanceId) + '/enabled', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || { enabled }),
    });
  } catch (e) {
    showToast('Could not switch ' + instanceId + ' ' + verb + ': ' + e.message);
    return false;
  }
  if (!res.ok) {
    let why = 'HTTP ' + res.status;
    try {
      const body = await res.json();
      why = body.description || body.error || why;
    } catch (e) {
      // keep the HTTP status
    }
    showToast('Could not switch ' + instanceId + ' ' + verb + ': ' + why);
    return false;
  }
  await renderWorkers();
  return true;
}

function wireWorkerSwitchButtons(root) {
  root.querySelectorAll('.worker-switch-btn').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation(); // the card itself expands on click
      const enabling = btn.dataset.nextEnabled === 'true';
      let body = null;
      if (enabling) {
        const box = btn.closest ? btn.closest('.worker-switch-box') : null;
        const sel = box ? box.querySelector('.worker-switch-limit') : null;
        const inp = box ? box.querySelector('.worker-switch-other') : null;
        const msg = box ? box.querySelector('.worker-switch-msg') : null;
        body = enableBody(sel ? sel.value : 'none', inp ? inp.value : '');
        if (!body) {
          if (msg) msg.textContent = WORKER_OTHER_HOURS_MSG;
          else showToast(WORKER_OTHER_HOURS_MSG);
          return;
        }
        if (msg) msg.textContent = '';
      }
      btn.disabled = true;
      setWorkerEnabled(btn.dataset.instanceId, enabling, body);
    };
  });
  root.querySelectorAll('.worker-switch-limit').forEach((sel) => {
    sel.onclick = (e) => e.stopPropagation();
    sel.onchange = () => {
      const box = sel.closest ? sel.closest('.worker-switch-box') : null;
      const inp = box ? box.querySelector('.worker-switch-other') : null;
      if (inp) inp.style.display = sel.value === 'other' ? '' : 'none';
    };
  });
  root.querySelectorAll('.worker-switch-other').forEach((inp) => {
    inp.onclick = (e) => e.stopPropagation();
  });
  wireWorkerRestartButtons(root);
  if (typeof renderMachinePauseBar === 'function') renderMachinePauseBar(root); // machine-pause-bar.js, when loaded
}

// Restart button (HUB1316, 2026-12-08): a planned restart of one lane through POST /api/instances/<id>/restart, so merged lane code goes live from the
// phone without anyone running `kill`. workerRestartPending remembers the old pid per lane until a heartbeat with a different pid arrives.
const workerRestartPending = {};

function workerRestartState(inst, pending) {
  const p = pending && inst ? pending[inst.instanceId] : null;
  if (!p) return null;
  const pid = inst.daemonPid != null ? inst.daemonPid : inst.pid;
  if (pid != null && String(pid) !== String(p.oldPid) && inst.status !== 'restarting' && inst.status !== 'offline') return { done: true, pid };
  return { done: false, oldPid: p.oldPid };
}

function buildWorkerRestartHtml(inst, pending) {
  if (!inst || inst.switchable !== true || !String(inst.instanceId || '').startsWith('worker-')) return '';
  if (inst.provider === 'script') return ''; // a script lane is not a local-worker.sh daemon: the restart route would refuse it
  const id = workerSwitchEsc(inst.instanceId);
  const state = workerRestartState(inst, pending === undefined ? workerRestartPending : pending);
  const busy = inst.status === 'working';
  const title = 'Restarts this lane onto the current code: the watchdog starts it again within about a minute.'
    + (busy ? ' It is working: the draft in flight stops now and the task resumes after the restart.' : '');
  const note = state
    ? (state.done ? '<span class="badge ok worker-restart-note">restarted: pid ' + workerSwitchEsc(state.pid) + '</span>'
      : '<span class="badge warn worker-restart-note">restarting (was pid ' + workerSwitchEsc(state.oldPid) + ')…</span>')
    : '';
  return '<span class="worker-restart-box" data-instance-id="' + id + '"> <button type="button" class="secondary worker-restart-btn" data-instance-id="' + id
    + '" title="' + workerSwitchEsc(title) + '" style="margin-top:4px"' + (state && !state.done ? ' disabled' : '') + '>↻ Restart</button>'
    + (note ? ' ' + note : '') + '</span>';
}

async function restartWorkerLane(instanceId) {
  let res;
  let body = {};
  try {
    res = await fetch('/api/instances/' + encodeURIComponent(instanceId) + '/restart', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    body = await res.json().catch(() => ({}));
  } catch (e) {
    showToast('Could not restart ' + instanceId + ': ' + e.message);
    return false;
  }
  if (!res.ok || !body.ok) {
    showToast('Could not restart ' + instanceId + ': ' + (body.error || body.description || 'HTTP ' + res.status));
    return false;
  }
  workerRestartPending[instanceId] = { oldPid: body.pid, at: Date.now() };
  showToast(instanceId + ': restart sent (was pid ' + body.pid + '); the watchdog starts it within about a minute', 'success');
  await renderWorkers();
  return true;
}

function wireWorkerRestartButtons(root) {
  root.querySelectorAll('.worker-restart-btn').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation(); // the card itself expands on click
      btn.disabled = true;
      restartWorkerLane(btn.dataset.instanceId).then((ok) => { if (!ok) btn.disabled = false; });
    };
  });
}
