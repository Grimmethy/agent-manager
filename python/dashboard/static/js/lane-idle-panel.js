// Lane idle panel (FF-4): busy share, idle reasons and a 7-day strip per lane, from GET /api/lanes/idle?days=7 (routes/lane_idle.py, rows from src/lane-idle-meter.js). A plain global <script> of pure string builders (no DOM, no fetch, no require); workers-tab.js calls renderLaneIdlePanel(rows), or renderLaneIdleError() when the fetch failed.

function laneIdleEsc(v) {
  return String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function laneIdleHours(v) { return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(1) : '—'; }
function laneIdlePct(v) { return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) + '%' : '—'; }
function laneIdleMoney(v) { return typeof v === 'number' && Number.isFinite(v) ? '$' + v.toFixed(2) : '—'; }

// One line, shown in place of the panel when the route errors.
function renderLaneIdleError() {
  return '<div class="meta lane-idle-error">Lane idle data unavailable</div>';
}

// rows -> [{lane, total, days}] in first-seen lane order. The 'total' row is the 7-day sum; the rest are daily.
function laneIdleGroup(rows) {
  const byLane = new Map();
  for (const r of rows) {
    if (!r || typeof r.lane !== 'string') continue;
    if (!byLane.has(r.lane)) byLane.set(r.lane, { lane: r.lane, total: null, days: [] });
    const g = byLane.get(r.lane);
    if (r.day === 'total') g.total = r; else g.days.push(r);
  }
  for (const g of byLane.values()) g.days.sort((a, b) => String(a.day).localeCompare(String(b.day)));
  return [...byLane.values()];
}

function laneIdleLaneHtml(g) {
  const t = g.total || {};
  const idle = t.idle || {};
  // The cost column exists only for a lane whose node has a price (the route adds costPerBusyHour only then).
  const priced = Object.prototype.hasOwnProperty.call(t, 'costPerBusyHour');
  const heads = ['Lane', 'Busy h', 'On h', 'Busy share', 'No work h', 'Budget hold h', 'GPU wait h', 'Unknown h'];
  if (priced) heads.push('Cost per busy h');
  const ths = heads.map((h) => `<th>${laneIdleEsc(h)}</th>`).join('');
  const tds = [
    `<td>${laneIdleEsc(g.lane)}</td>`,
    `<td>${laneIdleHours(t.busyHours)}</td>`,
    `<td>${laneIdleHours(t.onHours)}</td>`,
    `<td>${laneIdlePct(t.busyShare)}</td>`,
    `<td>${laneIdleHours(idle.noWork)}</td>`,
    `<td>${laneIdleHours(idle.budgetHold)}</td>`,
    `<td>${laneIdleHours(idle.gpuWait)}</td>`,
    `<td>${laneIdleHours(idle.unknown)}</td>`,
  ];
  if (priced) tds.push(`<td class="lane-idle-cost">${laneIdleMoney(t.costPerBusyHour)}</td>`);
  // Seven plain bars, one per day, height = that day's busy share (0 when unknown).
  const bars = g.days.slice(0, 7).map((d) => {
    const share = typeof d.busyShare === 'number' && Number.isFinite(d.busyShare) ? Math.max(0, Math.min(1, d.busyShare)) : 0;
    return `<div class="lane-idle-bar" title="${laneIdleEsc(d.day)}: ${laneIdlePct(d.busyShare)}" style="display:inline-block; width:14px; margin-right:4px; vertical-align:bottom; background:var(--ok); height:${Math.round(share * 60)}px"></div>`;
  }).join('');
  return `<section class="lane-idle-lane" data-lane="${laneIdleEsc(g.lane)}" style="margin-bottom:12px">
    <table class="lane-idle-table" style="width:100%"><thead><tr>${ths}</tr></thead><tbody><tr>${tds.join('')}</tr></tbody></table>
    <div class="lane-idle-strip" style="height:60px; display:flex; align-items:flex-end; margin-top:6px">${bars}</div>
  </section>`;
}

function renderLaneIdlePanel(rows) {
  const body = !Array.isArray(rows) || rows.length === 0
    ? '<div class="meta">no data yet</div>'
    : laneIdleGroup(rows).map(laneIdleLaneHtml).join('');
  return `<div class="lane-idle-panel" id="lane-idle-panel" style="margin-bottom:16px">
    <div class="meta" style="font-weight:600; margin-bottom:8px">Lane idle meter (last 7 days)</div>
    ${body}
  </div>`;
}

// Developer solve rate, one line under the lane idle panel (GET /api/developer-cases). Fetched once per non-poll render (the tab opening), never on the poll, and not
// awaited; a redraw shows the last answer again.
let developerCasesState = null;

function buildDeveloperCasesHtml(state) {
  let text = 'Developer cases: checking…';
  if (state && state.error) text = 'Developer cases: could not be read (' + laneIdleEsc(state.error) + ')';
  else if (state && typeof state.line === 'string') {
    text = laneIdleEsc(state.line) + (/none logged$/.test(state.line) ? ' (a case is opened only when AGENT_MANAGER_DEVELOPER_TURNS is dry-run or on)' : '');
  }
  return '<div id="developer-cases-line" class="meta" style="margin:8px 0; max-width:100%; overflow-wrap:anywhere;">' + text + '</div>';
}

function renderDeveloperCasesLine() { return buildDeveloperCasesHtml(developerCasesState); }

async function refreshDeveloperCasesLine() {
  try { developerCasesState = await fetchJson('/api/developer-cases'); } catch (e) { developerCasesState = { error: (e && e.message) || 'no answer' }; }
  const el = document.getElementById('developer-cases-line');
  if (el) el.outerHTML = buildDeveloperCasesHtml(developerCasesState);
}
