// Cloud agents panel for the Workers tab (feature cloud-agent-pool, FF-4/4a): a control and a monitor for the cloud-agent dial.
// A plain global <script> (no require/module.exports), loaded by index.html after cloud-spend-panel.js. Data is the GET /api/cloud-dial payload
// (routes/cloud_dial.py): {available, requested, mode, lanes, counts: {active, idle, dialOff, switchedOff, heldForRam, limited, stale},
// rates: {callsPerHour, tokensPerHour}, unavailable, limit, error}. POST /api/cloud-dial takes exactly one of {count: integer >= 0 | null} or
// {mode: 'manual' | 'auto'} and answers with the same payload.
//
// The Workers tab rebuilds #main with innerHTML on every refresh, which made it stutter (entry workers-tab-stutter). So this panel is ONE persistent
// element: renderWorkers() writes only an empty host div (cloudDialHostHtml) and then mounts the same element into it (mountCloudDialPanel). Values
// are written in place, only when they changed (cloudDialSignature), and the number input is never rewritten while it has focus.
// The pure builders (no DOM, no fetch) are unit-tested in a bare vm context (cloud-dial-panel.test.js).

function cloudDialEsc(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Cloud agents estimate line (FF-5/5b): the API-equivalent cost estimate from GET /api/cloud-cost. One line:
// "API-equivalent estimate: $X.XX per hour, $Y today, $Z this month (not billed)", with a dash for any figure that is null or missing. Display only.
// renderCloudEstimateLine is pure: no DOM, no fetch. The caller fetches /api/cloud-cost on each render of the Workers tab and passes the payload in.

function cloudEstimateUsd(n) {
  return typeof n === 'number' && isFinite(n) ? '$' + n.toFixed(2) : '—';
}

function renderCloudEstimateLine(cost) {
  const c = cost || {};
  const usdOf = (block) => (block && typeof block === 'object' ? block.usd : null);
  const line = 'API-equivalent estimate: ' + cloudEstimateUsd(c.perHour) + ' per hour, '
    + cloudEstimateUsd(usdOf(c.today)) + ' today, '
    + cloudEstimateUsd(usdOf(c.monthToDate)) + ' this month (not billed)';
  return '<div class="meta" style="margin-top:4px">' + cloudDialEsc(line) + '</div>';
}

// A count or rate, or a dash while it is null/undefined (rates are null until the route has two meter readings).
function cloudDialDash(n) {
  if (n === null || n === undefined || n === '' || !Number.isFinite(Number(n))) return '–';
  return String(Math.round(Number(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// HH:MM (local time) of the limit's end: `limit` is an ISO string, or an object carrying it as until / resetAt / resetsAt.
function cloudDialLimitUntil(limit) {
  if (!limit) return '';
  const raw = typeof limit === 'string' ? limit : (limit.until || limit.resetAt || limit.resetsAt || '');
  const t = raw ? new Date(raw) : null;
  if (!t || Number.isNaN(t.getTime())) return '';
  return String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
}

// The monitor lines, as plain text (escaped by the caller). The first line is the state of the dial; then the per-state counts; then the rates.
function cloudDialMonitorLines(d) {
  if (!d || !d.available) return ['Cloud dial unavailable' + (d && d.error ? ' (' + d.error + ')' : '')];
  const c = d.counts || {};
  const lines = [];
  if (d.requested === null || d.requested === undefined) lines.push('dial off (all enabled agents run)');
  else lines.push('requested ' + cloudDialDash(d.requested) + ', running ' + cloudDialDash(c.active) + (Number(c.heldForRam) > 0 ? ', held for RAM ' + cloudDialDash(c.heldForRam) : ''));
  lines.push('running ' + cloudDialDash(c.active) + ' · idle ' + cloudDialDash(c.idle) + ' · held for RAM ' + cloudDialDash(c.heldForRam)
    + ' · switched off ' + cloudDialDash(c.switchedOff) + ' · rate-limited ' + cloudDialDash(c.limited));
  const r = d.rates || {};
  lines.push(cloudDialDash(r.callsPerHour) + ' calls/hour · ' + cloudDialDash(r.tokensPerHour) + ' tokens/hour');
  const until = cloudDialLimitUntil(d.limit);
  if (until) lines.push('limited until ' + until);
  return lines;
}

function buildCloudDialMonitorHtml(d) {
  return cloudDialMonitorLines(d).map((line, i) => '<div' + (i === 0 ? '' : ' class="meta"') + ' style="margin-top:4px">' + cloudDialEsc(line) + '</div>').join('');
}

// Everything the panel shows, as one string: when it is unchanged nothing is written to the DOM.
function cloudDialSignature(d) {
  if (!d || !d.available) return 'unavailable|' + (d && d.error ? d.error : '');
  return JSON.stringify([d.requested, d.mode, d.counts || {}, d.rates || {}, d.limit || null]);
}

// The panel's static shell: the number input with minus/plus/Set, the Manual/Auto toggle, the hint line, the monitor and the error line.
function buildCloudDialShellHtml() {
  const box = 'padding:12px 16px; background:var(--panel); border:1px solid var(--border); border-radius:8px; margin:12px 0;';
  return '<div id="cloud-dial-panel" style="' + box + '">'
    + '<div style="font-weight:600">☁ Cloud agents</div>'
    + '<div style="margin-top:6px; display:flex; gap:6px; align-items:center; flex-wrap:wrap">'
    + '<button type="button" data-cloud-dial="minus" title="One fewer">−</button>'
    + '<input id="cloud-dial-input" type="number" min="0" step="1" inputmode="numeric" style="width:6em" aria-label="Requested cloud agents">'
    + '<button type="button" data-cloud-dial="plus" title="One more">+</button>'
    + '<button type="button" data-cloud-dial="set">Set</button>'
    + '<button type="button" data-cloud-dial="mode" id="cloud-dial-mode"></button>'
    + '</div>'
    + '<div class="meta" id="cloud-dial-hint" style="margin-top:4px"></div>'
    + '<div id="cloud-dial-monitor"></div>'
    + '<div id="cloud-dial-error" class="meta" style="margin-top:4px; color:var(--bad, #c00)"></div>'
    + '</div>';
}

function cloudDialModeLabel(mode) {
  return mode === 'auto' ? 'Auto (switch to Manual)' : 'Manual (switch to Auto)';
}

function cloudDialHint(mode) {
  return mode === 'auto' ? 'Auto: the token-burn manager moves the number.' : 'Manual: the number stays where you set it.';
}

// The POST body for a button, or {error}. Set takes the input's whole number (no upper bound); an empty input unsets the dial (count null).
// Minus/plus move from the input's number (or the current request) by one and send it; minus never goes below 0. Mode flips manual <-> auto.
function cloudDialBody(action, inputValue, d) {
  const current = d && Number.isFinite(Number(d.requested)) && d.requested !== null ? Number(d.requested) : 0;
  const raw = inputValue === undefined || inputValue === null ? '' : String(inputValue).trim();
  if (action === 'mode') return { mode: d && d.mode === 'auto' ? 'manual' : 'auto' };
  if (action === 'set') {
    if (raw === '') return { count: null };
    if (!/^\d+$/.test(raw)) return { error: 'Enter a whole number of agents (0 or more), or leave it empty to turn the dial off.' };
    return { count: Number(raw) };
  }
  if (action === 'minus' || action === 'plus') {
    const base = /^\d+$/.test(raw) ? Number(raw) : current;
    return { count: action === 'minus' ? Math.max(0, base - 1) : base + 1 };
  }
  return { error: 'Unknown action ' + action };
}

// Only write the input when it does not have focus (the operator may be typing).
function cloudDialMayWriteInput(activeEl, inputEl) {
  return !!inputEl && activeEl !== inputEl;
}

// ---- DOM side (not unit-tested: exercised in the browser) ----
let cloudDialEl = null;
let cloudDialLast = null;
let cloudDialLastSig = '';

function cloudDialHostHtml() {
  return '<div id="cloud-dial-host"></div>';
}

function updateCloudDialPanel(d) {
  if (!cloudDialEl || d === undefined) return;
  cloudDialLast = d;
  const sig = cloudDialSignature(d);
  if (sig === cloudDialLastSig) return;
  cloudDialLastSig = sig;
  const monitor = cloudDialEl.querySelector('#cloud-dial-monitor');
  if (monitor) monitor.innerHTML = buildCloudDialMonitorHtml(d);
  const input = cloudDialEl.querySelector('#cloud-dial-input');
  if (d && d.available && cloudDialMayWriteInput(document.activeElement, input)) input.value = d.requested === null || d.requested === undefined ? '' : String(d.requested);
  const mode = cloudDialEl.querySelector('#cloud-dial-mode');
  if (mode) mode.textContent = cloudDialModeLabel(d && d.mode);
  const hint = cloudDialEl.querySelector('#cloud-dial-hint');
  if (hint) hint.textContent = cloudDialHint(d && d.mode);
}

async function postCloudDial(body) {
  const err = cloudDialEl && cloudDialEl.querySelector('#cloud-dial-error');
  if (body.error) { if (err) err.textContent = body.error; return; }
  try {
    const res = await fetch('/api/cloud-dial', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = null; }
    if (!res.ok) { if (err) err.textContent = (data && (data.error || data.description)) || text || ('HTTP ' + res.status); return; }
    if (err) err.textContent = '';
    cloudDialLastSig = '';
    const input = cloudDialEl && cloudDialEl.querySelector('#cloud-dial-input');
    if (input && body.count !== undefined) input.value = body.count === null ? '' : String(body.count);
    updateCloudDialPanel(data);
  } catch (e) {
    if (err) err.textContent = 'Could not reach the dashboard: ' + (e && e.message ? e.message : e);
  }
}

// Mount the one persistent panel into the host renderWorkers just wrote, then write the latest values. No data (route missing or failed): nothing shown.
function mountCloudDialPanel(host, d) {
  if (!host) return;
  if (d === null || d === undefined) { host.innerHTML = ''; return; }
  if (!cloudDialEl) {
    const wrap = document.createElement('div');
    wrap.innerHTML = buildCloudDialShellHtml();
    cloudDialEl = wrap.firstChild;
    cloudDialEl.addEventListener('click', (ev) => {
      const btn = ev.target && ev.target.closest ? ev.target.closest('[data-cloud-dial]') : null;
      if (!btn) return;
      ev.stopPropagation();
      const input = cloudDialEl.querySelector('#cloud-dial-input');
      postCloudDial(cloudDialBody(btn.getAttribute('data-cloud-dial'), input ? input.value : '', cloudDialLast));
    });
  }
  if (cloudDialEl.parentNode !== host) host.appendChild(cloudDialEl);
  updateCloudDialPanel(d);
}

// A poll while the operator is in the panel: refresh only the dial's values, leave the rest of the tab (and the input) alone.
async function refreshCloudDialOnly() {
  try {
    const res = await fetch('/api/cloud-dial');
    updateCloudDialPanel(res.ok ? await res.json() : null);
  } catch (e) { /* fail soft: keep the last values */ }
}

function cloudDialHasFocus(activeEl) {
  return !!(cloudDialEl && activeEl && cloudDialEl.contains(activeEl));
}
