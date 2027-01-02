// Workers tab: the per-instance cards, recent-task and run-log lists, the completed-tasks section and the stale-heartbeat timers. Moved verbatim out of core-ui.js (2026-10-01); a plain global <script>, loaded by index.html right after core-ui.js and before the inline script that schedules updateStaleTimers.
// No require()/module.exports: the browser loads this with a plain <script src> tag, so every name below is a shared global.

async function setWorkerModel(instanceId, model) {
  await fetch(`/api/worker-models/${encodeURIComponent(instanceId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model }),
  });
  await renderWorkers();
}

// Only worker-* lanes (worker-1, worker-reasoning, worker-p40, worker-reasoning-p40)
// claim from queue/pending/ via local-worker.sh -- reviewer/watchdog have nothing to
// pin a pending task onto. A worker-* heartbeat with assignable:false (an external runner
// that only shows its job here, brain-dump 1903) opts out too; same rule as app.py's
// _worker_lane_refusal. Its card keeps the run-log expander (expandedIsWorker below).
function canAssignTask(inst) {
  return inst.instanceId.startsWith('worker') && inst.assignable !== false;
}

// Operator override (2026-09-06, Grimmethy: "I need to be able to select the task I
// want each worker to run... this should override the automated system"): pins
// `taskId` to `instanceId` (POST /api/instances/<id>/assign-task), which
// src/next-claimable-task.js's claim ranking picks up ahead of everything else next
// tick, and preempts whatever that worker is doing right now so it can pick the pinned
// task up immediately instead of waiting for its current pass to finish on its own.
//
// `sourceLane` (2026-09-07 follow-up, Grimmethy after live-testing the above: "The task
// I want, autodecomp, is in drafting") is set when the picked task is being STOLEN from
// another lane's drafting/ rather than idle in pending/ -- a more consequential action
// (it stops that other lane's real work too), so the confirm names both sides.
async function setWorkerTask(instanceId, taskId, taskTitle, sourceLane) {
  if (!taskId) return;
  const label = taskTitle ? `"${taskTitle}" (${taskId})` : taskId;
  const msg = sourceLane
    ? `Assign ${label} to ${instanceId}? This will stop ${sourceLane}'s current work on it and hand it to ${instanceId}. If ${instanceId} is currently working on something else, that task will also be cancelled and requeued.`
    : `Assign ${label} to ${instanceId}? If it's currently working on something else, that task will be cancelled and requeued.`;
  if (!confirm(msg)) {
    return;
  }
  // Optimistic marker: snapshot the prior state so a failed request can roll it back.
  const hadPending = Object.prototype.hasOwnProperty.call(pendingWorkerAssign, instanceId);
  const prevPending = pendingWorkerAssign[instanceId];
  const hadChosen = Object.prototype.hasOwnProperty.call(selectedWorkerTaskType, instanceId);
  const prevChosen = selectedWorkerTaskType[instanceId];
  pendingWorkerAssign[instanceId] = taskId;
  await renderWorkers();
  try {
    const resp = await fetch(`/api/instances/${encodeURIComponent(instanceId)}/assign-task`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId }),
    });
    if (!resp.ok) {
      throw new Error(`assign-task failed: ${resp.status} ${resp.statusText}`);
    }
  } catch (e) {
    if (hadPending) pendingWorkerAssign[instanceId] = prevPending;
    else delete pendingWorkerAssign[instanceId];
    if (hadChosen) selectedWorkerTaskType[instanceId] = prevChosen;
    else delete selectedWorkerTaskType[instanceId];
    await renderWorkers();
    alert(`Assign failed: ${e.message}`);
    return;
  }
  // Back to the type picker for this card's next assignment, rather than staying
  // drilled into whatever type was just used. Cleared only on success, so a failed
  // assign leaves the drill-down exactly as the operator had it.
  delete selectedWorkerTaskType[instanceId];
  await renderWorkers();
}

async function toggleWorkerExpand(instanceId) {
  expandedWorkerId = expandedWorkerId === instanceId ? null : instanceId;
  await renderWorkers();
}

function renderRecentTasksList(tasks) {
  if (!tasks.length) return '<div class="meta">No tasks recorded for this instance yet.</div>';
  return `<ul class="recent-tasks-list">${tasks.map(t => `
    <li><a href="#" data-open-task-anywhere="${escapeAttr(t.taskId)}">${escapeHtml(t.taskId)}</a>
      <span class="meta">${t.outcome ? `<strong style="color:var(${t.outcome === 'approved' ? '--ok' : '--bad'})">${escapeHtml(t.outcome)}</strong> · ` : ''}${t.model ? escapeHtml(t.model) + ' · ' : ''}${t.completedAt ? fmtAge((Date.now() - new Date(t.completedAt).getTime()) / 1000) + ' ago' : ''}</span>
    </li>`).join('')}</ul>`;
}

// Per-instance run log (2026-09-08, see expandedIsWorker's own header comment above for
// the "recent-tasks only shows terminal state" gap this closes). Each row is either a
// real model_calls attempt ('call' -- outcome resolved from the owning task's current
// record when the call row's own outcome column is blank) or a hard-failure log entry
// ('failed' -- a call that never got a usable response at all, so no task-level outcome
// exists for it yet).
function renderRunLogList(runs) {
  if (!runs.length) return '<div class="meta">No runs recorded for this instance yet.</div>';
  return `<ul class="recent-tasks-list">${runs.map(r => {
    const failed = r.kind === 'failed';
    const pending = r.outcome === 'pending' || r.outcome === 'in-progress';
    const color = failed ? '--bad' : pending ? '--muted' : COMPLETED_TASKS_OUTCOME_OK_RE.test(r.outcome || '') ? '--ok' : '--bad';
    const label = failed ? `FAILED: ${r.outcome || 'error'}` : (r.outcome || '?');
    return `<li><a href="#" data-open-task-anywhere="${escapeAttr(r.taskId || '')}">${escapeHtml(r.taskId || '(unknown task)')}</a>
      <span class="meta"><strong style="color:var(${color})">${escapeHtml(label)}</strong>${r.stage ? ' · ' + escapeHtml(r.stage) : ''}${r.model ? ' · ' + escapeHtml(r.model) : ''}${r.latencyMs != null ? ' · ' + (r.latencyMs / 1000).toFixed(1) + 's' : ''} · ${r.at ? fmtAge((Date.now() - new Date(r.at).getTime()) / 1000) + ' ago' : ''}</span>
      ${failed && r.detail ? `<div class="meta" style="opacity:0.75">${escapeHtml(r.detail.slice(0, 160))}</div>` : ''}
    </li>`;
  }).join('')}</ul>`;
}

// Global "all tasks completed" log (2026-09-08, Grimmethy: "an in app representation of
// that all tasks completed log under the workers... only loads the most recent 25 tasks
// until I scroll to the bottom") -- see completedTasksLog's own header comment
// (index.html) for why this is accumulated JS state rather than DOM state: renderWorkers
// fully replaces #main on every 5s poll, and re-rendering the SAME accumulated array each
// time produces identical HTML for this section so the replace is invisible.
const COMPLETED_TASKS_OUTCOME_OK_RE = /^(approved|merged|applied-direct|pending-merge)$/;

function renderCompletedTasksSection() {
  // Chat badge (HUB0252): rows whose outcome is 'chat turn' (or whose source is 'chat')
  // originate from the chat plugin (session_id == taskId) -- render a distinct 💬 badge
  // so the operator can tell them apart from normal completed tasks at a glance.
  const chatBadge = (t) => {
    const isChat = (t.outcome === 'chat turn') || (t.source === 'chat');
    if (!isChat) return '';
    return `<span class="chat-badge" title="Chat session" style="margin-right:0.4em;font-size:0.95em;cursor:default" aria-label="Chat session">💬</span>`;
  };
  const rows = completedTasksLog.map(t => `
    <li><a href="#" data-open-task-anywhere="${escapeAttr(t.taskId)}">${chatBadge(t)}${escapeHtmlBright(t.title || t.taskId)}</a>
      <span class="meta">${t.outcome ? `<strong style="color:var(${COMPLETED_TASKS_OUTCOME_OK_RE.test(t.outcome || '') ? '--ok' : '--bad'})">${escapeHtml(t.outcome)}</strong> · ` : ''}${t.source ? escapeHtml(t.source) + ' · ' : ''}${t.instanceId ? escapeHtml(t.instanceId) + ' · ' : ''}${t.model ? escapeHtml(t.model) + ' · ' : ''}${t.completedAt ? fmtAge((Date.now() - new Date(t.completedAt).getTime()) / 1000) + ' ago' : ''}</span>
    </li>`).join('');
  const footer = completedTasksExhausted
    ? (completedTasksLog.length ? '<div class="meta" style="text-align:center; padding:8px">No more tasks.</div>' : '<div class="meta">No completed tasks yet.</div>')
    : `<div id="completed-tasks-sentinel" style="height:1px"></div>${completedTasksLoading ? '<div class="meta" style="text-align:center; padding:8px">Loading…</div>' : ''}`;
  return `
    <div class="completed-tasks-log" style="margin-top:24px">
      <div class="meta" style="font-weight:600; margin-bottom:8px">All tasks completed</div>
      <ul class="recent-tasks-list">${rows}</ul>
      ${footer}
    </div>
  `;
}

// isPoll-safe: called after every renderWorkers() render since the sentinel node (and any
// prior observer's target) is torn down and rebuilt along with the rest of #main.
function setupCompletedTasksObserver() {
  if (completedTasksObserver) completedTasksObserver.disconnect();
  const sentinel = document.getElementById('completed-tasks-sentinel');
  if (!sentinel) return;
  completedTasksObserver = new IntersectionObserver((entries) => {
    if (entries[0].isIntersecting) loadMoreCompletedTasks();
  }, { root: null, rootMargin: '200px' });
  completedTasksObserver.observe(sentinel);
}

// completedTasksLoading guards a fast scroll-to-bottom firing the IntersectionObserver
// callback more than once before state updates from the first in-flight fetch land.
async function loadMoreCompletedTasks() {
  if (completedTasksLoading || completedTasksExhausted) return;
  completedTasksLoading = true;
  try {
    const url = '/api/tasks/completed?limit=25' + (completedTasksNextCursor ? `&before=${encodeURIComponent(completedTasksNextCursor)}` : '');
    const data = await fetchJson(url);
    const rows = data.tasks || [];
    completedTasksLog = completedTasksLog.concat(rows);
    completedTasksNextCursor = data.nextCursor || null;
    if (!data.nextCursor || rows.length === 0) completedTasksExhausted = true;
  } catch (e) {
    // best-effort -- leave state as-is, the sentinel is still present so the next scroll
    // (or the next poll, if it's still on-screen) retries.
  } finally {
    completedTasksLoading = false;
  }
  if (activeTab === 'workers') await renderWorkers();
}

// 2026-09-14, screaminggoatclubmt: "the 'All tasks completed' section has stalled. Last
// update 23 hours ago" -- root-caused live: the FIRST-load guard in renderWorkers below
// (`if (!completedTasksLog.length ...) loadMoreCompletedTasks()`) only ever fires ONCE
// per page load, and loadMoreCompletedTasks only ever APPENDS OLDER pages to the end via
// the `before` cursor (real scroll-triggered pagination). Nothing ever re-checked for
// NEWER completions -- confirmed live: /api/tasks/completed itself was current to the
// minute (real backend, real recent completions), the dashboard's OWN accumulated JS
// state (completedTasksLog, module-level, survives every 5s #main rebuild by design --
// see its own header comment) was just never topped up with them. A tab left open for
// 23h shows exactly what was true when it first loaded the section, forever.
//
// Fetches the newest page (no `before` cursor) and PREPENDS whatever isn't already in
// completedTasksLog (deduped by taskId) -- never touches completedTasksNextCursor /
// completedTasksExhausted, so the scroll-triggered "load older" pagination this doesn't
// touch keeps working exactly as before. Called only on the real 5s poll cycle
// (renderWorkers(isPoll===true) below), not on every action-triggered re-render.
async function refreshNewestCompletedTasks() {
  try {
    const data = await fetchJson('/api/tasks/completed?limit=25');
    const rows = data.tasks || [];
    if (!rows.length) return;
    const known = new Set(completedTasksLog.map((t) => t.taskId));
    const fresh = rows.filter((t) => !known.has(t.taskId));
    if (fresh.length) completedTasksLog = fresh.concat(completedTasksLog);
  } catch (e) {
    // best-effort -- the next 5s poll retries; the existing list just stays as-is.
  }
}

// The Workers tab's top bar: the view toggle (moved out of renderWorkers to keep it under its size-ratchet cap).
function buildWorkersFilterBarHtml(workerModels) {
  return `
    <div class="worker-filter-bar" style="margin-bottom:12px; display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px">
      ${typeof workersViewToggleHtml === 'function' ? workersViewToggleHtml('cards') : '<div></div>'}
    </div>
  `;
}

// isPoll (2026-09-07, Grimmethy: "please fix the dropdown reset on poll thing, that
// is extraordinarily irritating and has bit me several times"): the 5s refresh()
// cycle (index.html's renderMain(), 'workers' branch) used to call this unconditionally,
// and every call does a full main.innerHTML replace of all worker cards -- including
// every <select> element. Replacing a <select> DOM node while its native dropdown
// popup is open (or while it simply has focus mid-choice) yanks the control out from
// under the operator, closing the popup / resetting the visible selection, even though
// selectedWorkerTaskType itself was never actually cleared. Every INTERACTION-driven
// call site (type-select onchange, task-select onchange via setWorkerTask, expand
// toggle, filter click, model-select onchange) calls this directly and must still run
// so the UI reflects what the operator just did -- only the poll-driven call (isPoll
// === true) is skipped, and only when focus is currently inside one of this tab's own
// selects, i.e. the operator is actively mid-choice. The next 5s tick tries again.
// Price refresh card (HUB1192 · 5/5): renders the refresh maintenance card
// with last run, pages read, items changed, dead links, diff link (when
// present), a "Run now" button, and a text-only reminder. The reminder has no
// start handler -- the operator clicks "Run now" deliberately.
function renderRefreshCardSection(refreshCard) {
  if (!refreshCard || typeof refreshCard !== 'object') return '';
  const card = refreshCard;
  const lastRun = card.lastRun;
  const lastRunHtml = lastRun
    ? `<div class="meta"><strong>Last run:</strong> ${escapeHtml(lastRun.runId || 'unknown')} · ${escapeHtml(lastRun.resultsFile || '')}</div>`
    : '<div class="meta"><strong>Last run:</strong> none</div>';
  const statsHtml = `<div class="meta">Pages read: ${card.pagesRead ?? 0} · Items changed: ${card.itemsChanged ?? 0} · Dead links: ${card.deadLinks ?? 0}</div>`;
  const linkHtml = card.link
    ? `<div class="meta"><strong>Diff:</strong> <a href="${escapeAttr(card.link)}" target="_blank" rel="noopener noreferrer">${escapeHtml(card.link)}</a> · ${escapeHtml(card.linkStatus || '')}</div>`
    : `<div class="meta"><strong>Diff:</strong> <em>${escapeHtml(card.linkStatus || 'open item')}</em> (no diff screen yet)</div>`;
  const reminderHtml = card.reminder
    ? `<div class="meta" style="color:var(--warn);font-weight:600">${escapeHtml(card.reminder)}</div>`
    : '';
  return `<div class="worker-card" data-instance-id="price-refresh-card" style="border-left:4px solid var(--ok)">
    <div class="row">
      <span class="id">Price refresh maintenance</span>
      <div class="badge-col">
        <span class="badge ok">maintenance</span>
      </div>
    </div>
    ${lastRunHtml}
    ${statsHtml}
    ${linkHtml}
    ${reminderHtml}
    <div class="row" style="margin-top:8px">
      <button class="btn btn-primary" onclick="event.stopPropagation(); runPriceRefreshNow()" title="Start one price-refresh run. Owner-only action.">Run now</button>
    </div>
  </div>`;
}

async function runPriceRefreshNow() {
  try {
    const resp = await fetch('/api/price-refresh/run-now', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    if (!resp.ok) {
      const text = await resp.text();
      alert(`Run failed: ${resp.status} ${resp.statusText}\n${text}`);
      return;
    }
    const data = await resp.json();
    alert(`Run started: ${data.runId || 'ok'}`);
    await renderWorkers();
  } catch (e) {
    alert(`Run failed: ${e.message}`);
  }
}

// A lane's assign-task list arrived (worker-assignable-loader.js). If its picker is still open, refresh the options in place
// (a redraw would close a native picker); otherwise redraw the tab so the picker shows the list.
function onWorkerAssignableLoaded(id) {
  const main = document.getElementById('main');
  const sel = main && Array.from(main.querySelectorAll('.worker-type-select[data-instance-id]')).find((s) => s.dataset.instanceId === id);
  if (sel && document.activeElement === sel) {
    const st = workerAssignableState(id);
    const chosen = selectedWorkerTaskType[id] || '';
    const tmp = document.createElement('div');
    tmp.innerHTML = buildTaskPickerHtml({ instanceId: id }, st.items, chosen, st.failed, st.loading);
    const fresh = tmp.querySelector('.worker-type-select');
    if (fresh) { sel.innerHTML = fresh.innerHTML; sel.value = chosen; }
    return;
  }
  renderWorkers();
}

// Fills the Workers view's #critical-lines-container (written in renderWorkers' main.innerHTML). No-op when the view has no container.
function paintCriticalLines(lines, numbers) {
  const container = document.getElementById('critical-lines-container');
  if (!container) return;
  if (typeof renderCriticalLines === 'function') renderCriticalLines(container, lines, undefined, numbers);
  else container.textContent = lines.join('\n');
}

// Opening the tab goes through renderMain(), which passes isPoll = true like the poll does, so what loads "when the tab opens" asks here: true for an action's redraw and
// for the first render since the tab was opened (renderMain() calls workersTabLeft() whenever another tab is drawn).
let workersOpenLoaded = false;
function workersOpening(isPoll) {
  const opening = !isPoll || !workersOpenLoaded;
  workersOpenLoaded = true;
  return opening;
}
function workersTabLeft() { workersOpenLoaded = false; }

async function renderWorkers(isPoll) {
  const isStale = renderStaleCheck();
  // FF-28: critical-lines banner -- top of the Workers tab. The fetch happens here; the DOM write is deferred to criticalPaint(), which runs after the view markup is built (the container does not exist yet at this point).
  let criticalPaint = () => {};
  try {
    const crit = await fetchJson('/api/critical');
    if (!crit || !Array.isArray(crit.items)) throw new Error('unreadable /api/critical response');
    const items = crit.items;
    const claims = (crit && Array.isArray(crit.claims)) ? crit.claims : [];
    const lines = typeof criticalLines === 'function' ? criticalLines(items, claims) : ['Critical: unavailable'];
    // The number in front of each line is the server's position (1 = oldest setAt); the same filter as criticalLines (a falsy item is skipped).
    const numbers = items.filter(Boolean).map((it, i) => (it.position || i + 1));
    criticalPaint = () => paintCriticalLines(lines, numbers);
  } catch (e) {
    criticalPaint = () => paintCriticalLines(['Critical: unavailable'], []);
  }
  if (typeof workersViewMode === 'function' && workersViewMode() === 'graph') { await renderGraphView(document.getElementById('main'), isPoll); return; }
  if (isPoll) {
    const active = document.activeElement;
    if (active && (active.classList.contains('worker-type-select') || active.classList.contains('worker-task-select'))) {
      return;
    }
    // The operator is in the Cloud agents panel (cloud-dial-panel.js): refresh only its values, never redraw the tab under the input.
    if (typeof cloudDialHasFocus === 'function' && cloudDialHasFocus(active)) {
      await refreshCloudDialOnly();
      return;
    }
    // Top up the completed-tasks log with anything newer than what's already loaded --
    // see refreshNewestCompletedTasks's own header note. Only on the real poll cycle,
    // not every action-triggered re-render (assign-task, filter click, expand/collapse).
    await refreshNewestCompletedTasks();
  }
  // run-log vs recent-tasks (2026-09-08, Grimmethy: "This looks like it's only showing
  // fully completed tasks. I want to see a log of every time an agent is run and the
  // outcome of that run."): a drafting worker's real activity includes attempts that
  // never reach a terminal task state at all (a hard OLLAMA_TIMEOUT, mid-GPU-contention,
  // never produces a usable response) -- /api/instances/<id>/run-log surfaces those too,
  // merged with every model_calls row regardless of outcome. reviewer has no equivalent
  // call-level data (review-task.js's majorityVote never calls recordCall, see that
  // route's own docstring) so it keeps the existing terminal-state recent-tasks view.
  const expandedIsWorker = !!(expandedWorkerId && expandedWorkerId.startsWith('worker'));
  // Owner-holds strip (owner-holds-strip.js): fetched only on a non-poll render; the 5s poll reuses the last result.
  const opening = workersOpening(isPoll);
  if (opening) await refreshOwnerHoldsStrip();
  // Unlaunched-workers card (unlaunched-workers-panel.js): fetched once per non-poll render (the tab opening), never on the poll; not awaited.
  if (opening && typeof refreshUnlaunchedCard === 'function') refreshUnlaunchedCard();
  if (opening && typeof refreshDeveloperCasesLine === 'function') refreshDeveloperCasesLine();   // developer solve rate (lane-idle-panel.js): same rule
  // Stranded sources banner (stranded-sources-banner.js): started on a non-poll render, NOT awaited (the route can take tens of seconds); it fills its slot when it answers.
  if (opening && typeof refreshStrandedSources === 'function') refreshStrandedSources();
  const ownerHoldsStrip = getOwnerHoldsStripHtml();
  const [instances, workerModels, costSummary, recentTasks, cloudMeter, stalledWorker, verifierWorker, needsworkWorker, contextMapWorker, contextMemoryWorker, contextImpactWorker, pipelineOpsWorkers, forgeMode, laneIdle, refreshCard, cloudDial, undeliverableCard] = await Promise.all([
    fetchJson('/api/instances'),
    fetchJson('/api/worker-models'),
    fetchJson('/api/models/cost-summary'),
    // Only fetch for whichever card is currently expanded -- no point loading this for
    // every instance on every 5s poll when at most one card shows it at a time.
    expandedWorkerId
      ? fetchJson(`/api/instances/${encodeURIComponent(expandedWorkerId)}/${expandedIsWorker ? 'run-log' : 'recent-tasks'}`)
      : Promise.resolve(null),
    // Cloud spend panel (cloud-spend-panel.js): fail soft -- a missing or erroring meter just hides the panel.
    fetchJson('/api/cloud-meter').catch(() => null),
    // Stalled-task worker panel (stalled-worker-panel.js): fail soft the same way.
    fetchJson('/api/stalled-worker').catch(() => null),
    // Branch-verifier card (verifier-worker-panel.js): fail soft the same way.
    fetchJson('/api/branch-verifier').catch(() => null),
    // Needs-Work worker card (needswork-worker-panel.js): fail soft the same way.
    fetchJson('/api/needswork-worker').catch(() => null),
    // Context-worker cards (context-worker-panel.js): fail soft the same way.
    fetchJson('/api/context-worker/map').catch(() => null),
    fetchJson('/api/context-worker/memory').catch(() => null),
    fetchJson('/api/context-worker/impact').catch(() => null),
    // Pipeline-ops worker cards (pipeline-ops-workers-panel.js): fail soft the same way.
    fetchJson('/api/pipeline-ops-workers').catch(() => null),
    // GPU session state (forge mode) so a stale card can say why it is yielding: fail soft, any failure counts as no session.
    fetchJson('/api/pipeline/forge-mode').catch(() => null),
    // Lane idle meter (lane-idle-panel.js): fail soft, a failed fetch shows the one-line error.
    fetchJson('/api/lanes/idle?days=7').catch(() => null),
    // Price refresh card (HUB1192 · 5/5): fail soft, a failed fetch hides the card.
    fetchJson('/api/price-refresh/card').catch(() => null),
    // Cloud agents dial (cloud-dial-panel.js): fail soft, a failed fetch hides the panel.
    fetchJson('/api/cloud-dial').catch(() => null),
    // Undeliverable-records card of this node (src/node-undeliverable-card.js): fail soft; rides the existing refresh, no timer.
    fetchJson('/api/nodes/undeliverable').catch(() => null),
  ]);
  const gpuSessionActive = !!(forgeMode && forgeMode.gpuSession && forgeMode.gpuSession.active);
  // Candidate list for each worker's own "assign task" override dropdown (2026-09-07
  // follow-up, Grimmethy after live-testing the override: "the only tasks I have
  // access to... are pipeline debrief tasks. The task I want, autodecomp, is in
  // drafting. I need access to the full list of available jobs, they should however be
  // whats available for that specific worker type"). Per-instance now, not one shared
  // list: /api/instances/<id>/assignable-tasks tier-filters for THAT lane and also
  // surfaces tasks already claimed by other lanes (queue/drafting/<lane>/), not just
  // queue/pending/ -- a plain worker-model-style shared list can't express either of
  // those. Fetched only for worker-* instances (canAssignTask), in parallel.
  // Since task ...-1796124166626 the lists are NOT fetched here: a lane's list is fetched when its picker is opened
  // (worker-assignable-loader.js); a render only reads what was last loaded.
  const assignableByInstance = {};
  const assignableFetchFailedIds = new Set();
  const assignableLoadingIds = new Set();
  instances.filter(canAssignTask).forEach((inst) => {
    const st = workerAssignableState(inst.instanceId);
    assignableByInstance[inst.instanceId] = st.items;
    if (st.failed) assignableFetchFailedIds.add(inst.instanceId);
    if (st.loading) assignableLoadingIds.add(inst.instanceId);
  });
  const overrides = workerModels.overrides || {};
  // Per-instance cumulative estimated API cost (2026-08-23, "Where else would it make
  // sense to track it?" -> Workers tab): AGENT_MANAGER_INSTANCE_ID is stamped onto every
  // real model_calls row now (see model-stats-client.js's own recordCall) -- keyed here
  // by instanceId so each worker-card can show its own running total, same "estimate,
  // not a bill" framing as the Models tab's own widget.
  const costByInstance = Object.fromEntries((costSummary.byInstance || []).map((i) => [i.instanceId, i.totalCost]));
  const main = document.getElementById('main');
  const fetchedAt = Date.now();
  // Rank-sync indicator (HUB1168 4/4): exactly one /api/feature-rank fetch per render, fail soft.
  let rankSyncText = '';
  try {
    const rankMap = await fetchJson('/api/feature-rank');
    if (rankMap && rankMap.synced === false) rankSyncText = `rank not synced (${rankMap.reason})`;
  } catch (e) {
    rankSyncText = 'rank not synced (unavailable)';
  }
  const rankSyncHtml = rankSyncText ? '<div class="meta">' + escapeHtml(rankSyncText) + '</div>' : '';
  instances.forEach(i => { i._fetchedAtMs = fetchedAt; });
  instancesForTimers = instances;
  // Clear the optimistic pending-assign marker the moment real data confirms it --
  // either the pin took (currentTaskId now matches) or the operator/pipeline moved on
  // to something else for this instance since (a stale marker pointing at a taskId this
  // instance is no longer even working toward would be actively misleading, worse than
  // no marker at all).
  instances.forEach((inst) => {
    // Any real currentTaskId -- matching the pin (success) or not (moved on to
    // something else meanwhile) -- means the "waiting to pick this up" state is over.
    if (pendingWorkerAssign[inst.instanceId] && inst.currentTaskId) {
      delete pendingWorkerAssign[inst.instanceId];
    }
  });
  // Nothing shown has changed since the last draw (only ages): a poll/event-driven redraw would rebuild the same page, so leave it alone (workers-render-signature.js).
  const renderSignature = typeof workersRenderSignature === 'function' ? workersRenderSignature(
    { instances, workerModels, costSummary, recentTasks, cloudMeter, stalledWorker, verifierWorker, needsworkWorker, contextMapWorker, contextMemoryWorker, contextImpactWorker, pipelineOpsWorkers, laneIdle, refreshCard, assignableByInstance, rankSync: rankSyncText, ...(gpuSessionActive !== undefined ? { gpuSessionActive } : {}) },
    { expanded: expandedWorkerId, pinned: pendingWorkerAssign, chosen: selectedWorkerTaskType, completed: completedTasksLog.length, newest: completedTasksLog[0] ? (completedTasksLog[0].taskId || completedTasksLog[0].id || completedTasksLog[0].endedAt || null) : null, stop: (typeof workerStopUi !== 'undefined' ? workerStopUi : null) }) : '';
  // The dial panel updates its own values in place (only when they changed), so it never forces a full redraw (entry workers-tab-stutter).
  if (typeof updateCloudDialPanel === 'function') updateCloudDialPanel(cloudDial);
  if (typeof workersCanSkipRender === 'function' && workersCanSkipRender(renderSignature, isPoll, main)) return;
  const filterBar = buildWorkersFilterBarHtml(workerModels);
  const shown = instances;
  if (isStale()) return;
  if (instances.length === 0) { main.innerHTML = '<div class="empty">No instances found -- is the pipeline running?</div>'; return; }
  // Preserve scroll position across the full innerHTML replace below -- same isPoll
  // "don't yank state out from under the operator" reasoning as the dropdown guard
  // above, needed here because the completed-tasks log (renderCompletedTasksSection)
  // can push #main well past one screen, and a poll landing mid-scroll would otherwise
  // silently reset the operator back to the top every 5s.
  const scrollY = window.scrollY;
  main.innerHTML = ownerHoldsStrip + ((undeliverableCard && (undeliverableCard.count || undeliverableCard.unreadable) && undeliverableCard.html) || '') + (typeof getStrandedSourcesSlotHtml === 'function' ? getStrandedSourcesSlotHtml() : '') + (typeof workersHeaderLine === 'function' ? '<div class="meta">' + workerSwitchEsc(workersHeaderLine(workerSwitchHostName())) + '</div>' : '') + filterBar + rankSyncHtml + '<div id="critical-lines-container" class="critical-lines"></div>' + (shown.length === 0
    ? '<div class="empty">No workers match this filter.</div>'
    : shown.map(inst => `
    <div class="worker-card clickable${typeof workerCardOffClass === 'function' ? workerCardOffClass(inst) : ''}" data-instance-id="${escapeAttr(inst.instanceId)}">
      <div class="row">
        <span class="id">${inst.instanceId}</span>
        ${typeof workerMachineBadgeHtml === 'function' ? workerMachineBadgeHtml(inst, typeof workerSwitchHostName === 'function' ? workerSwitchHostName() : '') : ''}
        ${buildWorkerModelSelectHtml(inst, workerModels, overrides)}
        ${canAssignTask(inst) ? buildTaskPickerHtml(inst, assignableByInstance[inst.instanceId] || [], selectedWorkerTaskType[inst.instanceId] || '', assignableFetchFailedIds.has(inst.instanceId), assignableLoadingIds.has(inst.instanceId)) : ''}
        <div class="badge-col">
          ${sitePauseInfo(inst) ? `
            <span class="badge site-paused" title="Paused: property forager website in use">paused: site in use</span>
            <span class="site-pause-info">
              <span class="since">since ${sitePauseInfo(inst).since}</span>
              <span class="resumes">${sitePauseInfo(inst).resumeText}</span>
            </span>
          ` : `
            <span class="badge ${inst.stale ? workerStaleBadge(inst, gpuSessionActive).cls : statusBadgeClass(inst.status, inst.stale)}">${inst.stale ? workerStaleBadge(inst, gpuSessionActive).label : (inst.status === 'paused' || inst.status === 'warming' ? statusLabel(inst.status, inst.currentPass) : (inst.currentPass == null ? '-' : escapeHtml(inst.currentPass)))}</span>
            ${inst.stale ? `<span class="stale-timer" id="stale-timer-${inst.instanceId}"></span>` : ''}
            <span class="state-timer" id="state-timer-${inst.instanceId}">${inst.stateAgeSeconds != null ? 'in this state ' + fmtDuration(inst.stateAgeSeconds) : ''}</span>
            ${typeof buildWorkerSwitchHtml === 'function' ? buildWorkerSwitchHtml(inst, typeof workerSwitchHostName === 'function' ? workerSwitchHostName() : '') : ''}
            ${typeof buildWorkerRestartHtml === 'function' ? buildWorkerRestartHtml(inst) : ''}
            ${typeof buildWorkerStopHtml === 'function' ? buildWorkerStopHtml(inst) : ''}
          `}
        </div>
      </div>
      <div class="meta">
        pid ${inst.pid ?? '-'} · model ${inst.model || '-'} · heartbeat ${fmtAge(inst.heartbeatAgeSeconds)} ago
        ${inst.currentTaskId && inst.projectLabel ? ' · <span class="badge ' + (inst.borrowed ? 'warn' : 'idle') + '" title="' + (inst.borrowed ? 'Borrowed: this lane is idle in the active project and is working a task of ' + escapeAttr(inst.projectLabel) + ' (idle-pool borrowing)' : 'This task belongs to the active project') + '">📁 ' + escapeHtml(inst.projectLabel) + (inst.borrowed ? ' (borrowed)' : '') + '</span>' : ''}
        ${inst.currentTaskId && inst.hub ? ' · <span class="badge ok" title="This task belongs to hub ' + escapeAttr(inst.hub.label) + '" style="font-weight:700">🗂 ' + escapeHtml(hubTag(inst.hub)) + '</span>' : ''}
        ${inst.currentTaskId ? ' · working on <strong><a href="#" data-open-task-anywhere="' + escapeAttr(inst.currentTaskId) + '">' + escapeHtml(inst.currentTaskId) + '</a></strong>' + (inst.currentPass ? ' (' + escapeHtml(inst.currentPass) + ')' : '') + ' · ' + trajectoryLinkHtml(inst.currentTaskId) : ''}
        ${strandedClaimLabel({ stale: inst.stale, currentTaskId: inst.currentTaskId, processAlive: inst.processAlive }) ? ' · <span class="badge warn">' + escapeHtml(strandedClaimLabel({ stale: inst.stale, currentTaskId: inst.currentTaskId, processAlive: inst.processAlive })) + '</span>' : ''}
        ${pendingWorkerAssign[inst.instanceId] ? ' · <strong>📌 pinned, waiting for ' + escapeAttr(inst.instanceId) + ' to pick it up…</strong>' : ''}
        ${costByInstance[inst.instanceId] ? ' · ' + fmtUsd(costByInstance[inst.instanceId]) + ' est. API cost' : ''}
      </div>
      ${expandedWorkerId === inst.instanceId ? `
      <div class="worker-recent-tasks">
        <div class="meta" style="margin-top:8px; font-weight:600">${inst.instanceId === 'reviewer' ? 'Last 10 reviewed tasks' : 'Recent runs (every attempt, including failures)'}</div>
        ${recentTasks ? (recentTasks.runs ? renderRunLogList(recentTasks.runs) : renderRecentTasksList(recentTasks.tasks || [])) : '<div class="meta">Loading…</div>'}
      </div>` : ''}
    </div>
  `).join('')) + renderRefreshCardSection(refreshCard) + (typeof renderLaneIdlePanel === 'function' ? (laneIdle === null ? renderLaneIdleError() : renderLaneIdlePanel(laneIdle)) : '') + (typeof renderDeveloperCasesLine === 'function' ? renderDeveloperCasesLine() : '') + (typeof renderUnlaunchedSection === 'function' ? renderUnlaunchedSection() : '') + (typeof renderCloudSpendSection === 'function' ? renderCloudSpendSection(cloudMeter) : '') + (typeof cloudDialHostHtml === 'function' ? cloudDialHostHtml() : '') + (typeof renderStalledWorkerSection === 'function' ? renderStalledWorkerSection(stalledWorker) : '') + (typeof renderVerifierWorkerSection === 'function' ? renderVerifierWorkerSection(verifierWorker) : '') + (typeof renderNeedsworkWorkerSection === 'function' ? renderNeedsworkWorkerSection(needsworkWorker) : '') + (typeof renderContextWorkerSection === 'function' ? renderContextWorkerSection(contextMapWorker, contextMemoryWorker, Date.now(), contextImpactWorker) : '') + (typeof renderPipelineOpsWorkersSection === 'function' ? renderPipelineOpsWorkersSection(pipelineOpsWorkers) : '') + renderCompletedTasksSection();
  criticalPaint();
  if (typeof rememberWorkersSignature === 'function' && renderSignature) rememberWorkersSignature(renderSignature);
  if (typeof mountCloudDialPanel === 'function') mountCloudDialPanel(main.querySelector('#cloud-dial-host'), cloudDial);
  window.scrollTo(0, scrollY);
  setupCompletedTasksObserver();
  if (!completedTasksLog.length && !completedTasksLoading && !completedTasksExhausted) {
    loadMoreCompletedTasks();
  }
  main.querySelectorAll('.worker-card[data-instance-id]').forEach((card) => {
    card.onclick = () => toggleWorkerExpand(card.dataset.instanceId);
  });
  if (typeof wireWorkerSwitchButtons === 'function') wireWorkerSwitchButtons(main);
  if (typeof wireStalledWorkerSwitch === 'function') wireStalledWorkerSwitch(main);
  if (typeof wireStalledWorkerExpand === 'function') wireStalledWorkerExpand(main, renderWorkers);
  if (typeof wireVerifierWorkerSwitch === 'function') wireVerifierWorkerSwitch(main);
  if (typeof wireVerifierWorkerExpand === 'function') wireVerifierWorkerExpand(main, renderWorkers);
  if (typeof wireNeedsworkWorkerSwitch === 'function') wireNeedsworkWorkerSwitch(main);
  if (typeof wireNeedsworkWorkerExpand === 'function') wireNeedsworkWorkerExpand(main, renderWorkers);
  if (typeof wireContextWorkerSwitch === 'function') wireContextWorkerSwitch(main);
  if (typeof wireContextWorkerExpand === 'function') wireContextWorkerExpand(main, renderWorkers);
  if (typeof wirePipelineOpsWorkerSwitch === 'function') wirePipelineOpsWorkerSwitch(main);
  if (typeof wirePipelineOpsWorkerExpand === 'function') wirePipelineOpsWorkerExpand(main, renderWorkers);
  main.querySelectorAll('.worker-model-select').forEach((sel) => {
    sel.onclick = (e) => e.stopPropagation();
    sel.onchange = (e) => { e.stopPropagation(); setWorkerModel(sel.dataset.instanceId, sel.value); };
  });
  if (typeof wireWorkerAssignableOpen === 'function') wireWorkerAssignableOpen(main, fetchJson, onWorkerAssignableLoaded);
  main.querySelectorAll('.worker-type-select').forEach((sel) => {
    sel.onclick = (e) => e.stopPropagation();
    sel.onchange = (e) => {
      e.stopPropagation();
      if (sel.value) selectedWorkerTaskType[sel.dataset.instanceId] = sel.value;
      else delete selectedWorkerTaskType[sel.dataset.instanceId];
      renderWorkers();
    };
  });
  main.querySelectorAll('.worker-task-select').forEach((sel) => {
    sel.onclick = (e) => e.stopPropagation();
    sel.onchange = async (e) => {
      e.stopPropagation();
      const taskId = sel.value;
      const opt = sel.selectedOptions[0];
      const title = opt && opt.dataset.title;
      const sourceLane = opt && opt.dataset.sourceLane ? opt.dataset.sourceLane : null;
      sel.value = ''; // reset immediately -- confirm() may be declined, and a real
      // assignment triggers a full renderWorkers() re-render anyway.
      await setWorkerTask(sel.dataset.instanceId, taskId, title, sourceLane);
    };
  });
  main.querySelectorAll('[data-open-task-anywhere]').forEach((link) => {
    link.onclick = (e) => { e.preventDefault(); e.stopPropagation(); openTaskAnywhere(link.dataset.openTaskAnywhere); };
  });
  if (typeof wireWorkersViewToggle === 'function') wireWorkersViewToggle(main);
  updateStaleTimers();
}

function fmtDuration(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  return `${m}m ${s}s`;
}

function updateStaleTimers() {
  for (const inst of instancesForTimers) {
    // State-runtime tracker: ticks for every instance that reports stateSince. Anchored
    // to the server-computed stateAgeSeconds at fetch time rather than parsing stateSince
    // locally, so a client/server clock skew can't distort the reading.
    const st = document.getElementById('state-timer-' + inst.instanceId);
    if (st && inst.stateAgeSeconds != null) {
      const elapsed = inst.stateAgeSeconds + (Date.now() - inst._fetchedAtMs) / 1000;
      st.textContent = 'in this state ' + fmtDuration(elapsed);
    }
    if (!inst.stale) continue;
    const el = document.getElementById('stale-timer-' + inst.instanceId);
    if (!el) continue;
    const staleSinceMs = new Date(inst.lastHeartbeat).getTime() + inst.staleThresholdSeconds * 1000;
    el.textContent = 'Stale for ' + fmtDuration((Date.now() - staleSinceMs) / 1000);
  }
}
