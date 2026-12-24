function isGroupExpanded(groupName) {
  return localStorage.getItem('agentManagerNavGroup_' + groupName) !== 'collapsed';
}

function setProjectPath(newPath) {
  if (newPath !== projectPath) {
    grepDirs = '';
    localStorage.setItem('agentManagerGrepDirs', '');
    const grepInput = document.getElementById('project-grepdirs-input');
    if (grepInput) grepInput.value = '';
  }
  projectPath = newPath;
  localStorage.setItem('agentManagerProjectPath', projectPath);
}

async function loadProjectHistory() {
  try {
    const data = await fetchJson('/api/projects/history');
    projectHistory = data.projects || [];
  } catch (e) {
    console.error('loadProjectHistory failed to fetch project history', e);
    projectHistory = [];
  }
  const list = document.getElementById('project-history-list');
  if (list) list.innerHTML = projectHistory.map((p) => `<option value="${escapeAttr(p)}">`).join('');
}

function renderHistoryPanel() {
  const panel = document.getElementById('history-panel');
  if (!panel) return;
  if (projectHistory.length === 0) {
    panel.innerHTML = `<div class="empty">No projects loaded yet.</div>`;
    return;
  }
  panel.innerHTML = projectHistory.map((p) => `
    <div class="browser-entry" data-select="${escapeAttr(p)}">
      <span>${escapeHtml(p)}</span><span>&rarr;</span>
    </div>
  `).join('');
  panel.querySelectorAll('[data-select]').forEach((el) => {
    el.onclick = () => {
      setProjectPath(el.dataset.select);
      document.getElementById('project-path-input').value = projectPath;
      lastRenderedStatusKey = null;
      historyOpen = false;
      panel.style.display = 'none';
      refreshProjectStatus();
    };
  });
}

// Failure memory (HUB0531 1/4): a timeout, AbortError, or non-OK response for a URL is
// remembered with Date.now() and identical requests get that stored error back for
// FETCH_FAILURE_MEMORY_MS. Expiry is checked only when a new call arrives -- no timer.
const FETCH_FAILURE_MEMORY_MS = 15000;
// In-flight GET dedupe: concurrent calls for the same URL share one promise, cleared on
// settle. Note: the key is the URL alone, so sharers get the first caller's timeoutMs and
// the same parsed JSON object reference -- a caller that mutates the result affects the others.
const fetchInFlight = new Map();
const fetchFailures = new Map();

async function fetchJsonUncached(url, timeoutMs) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    let r;
    try {
      r = await fetch(url, { signal: controller.signal });
    } catch (e) {
      if (e.name === 'AbortError') {
        continue;
      }
      clearTimeout(timeoutId);
      throw e;
    } finally {
      clearTimeout(timeoutId);
    }
    if (!r.ok) {
      const message = url + ' -> ' + r.status;
      fetchFailures.set(url, { message, at: Date.now() });
      throw new Error(message);
    }
    return r.json();
  }
  const message = url + ' -> timed out after ' + (timeoutMs / 1000) + 's';
  fetchFailures.set(url, { message, at: Date.now() });
  throw new Error(message);
}

async function fetchJson(url, { timeoutMs = 8000 } = {}) {
  const failure = fetchFailures.get(url);
  if (failure) {
    if (Date.now() - failure.at < FETCH_FAILURE_MEMORY_MS) throw new Error(failure.message);
    fetchFailures.delete(url);
  }
  const pending = fetchInFlight.get(url);
  if (pending) return pending;
  const promise = fetchJsonUncached(url, timeoutMs).finally(() => fetchInFlight.delete(url));
  fetchInFlight.set(url, promise);
  return promise;
}

// Stale-render guard (2026-09-29, "display stutters and switches to the wrong tab"): every
// tab renderer awaits a fetch and THEN writes #main, and nothing tied that late write to
// the tab active when it lands -- with server calls taking 8-28s under disk contention, a
// poll-triggered render for tab A routinely finished after the user had clicked tab B and
// painted A over it. renderGeneration is bumped whenever a newer render supersedes older
// ones (renderMain entry, switchToTab); a renderer takes renderStaleCheck() at entry and
// returns instead of writing if the generation has moved on. Capture-only (no bump) on
// purpose: renderMain already bumped for THIS render, and a renderer bumping again would
// invalidate its own caller.
let renderGeneration = 0;
function bumpRenderGeneration() { renderGeneration += 1; }
function renderStaleCheck() {
  const gen = renderGeneration;
  return () => gen !== renderGeneration;
}

// First-fetch retry with loading placeholder (HUB1140 4/4): when a tab's first fetch
// times out and there's no cached data in #main, show a loading skeleton and retry once
// after a short fixed delay. This prevents the dashboard from flashing an error on a slow
// initial load (e.g. adhoc-tasks taking 21s on first open) while still surfacing errors
// on the retry. Bounded: exactly one retry, no re-arming timer.
const FIRST_FETCH_RETRY_DELAY_MS = 3000;
const MAX_FIRST_FETCH_RETRIES = 1;

function _hasRealContent() {
  const main = document.getElementById('main');
  if (!main || !main.children.length) return false;
  // Reject empty/error placeholders as "no cached data"
  const text = main.textContent || '';
  return text.trim().length > 0 && !text.includes('Error loading data');
}

async function withFirstFetchRetry(renderFn) {
  let attempts = 0;
  let lastError = null;
  while (attempts <= MAX_FIRST_FETCH_RETRIES) {
    attempts += 1;
    try {
      await renderFn();
      return; // success
    } catch (e) {
      lastError = e;
      // Only retry on timeout/AbortError AND when there's no cached data
      const isTimeout = e.message && (e.message.includes('timed out') || e.name === 'AbortError');
      if (isTimeout && attempts <= MAX_FIRST_FETCH_RETRIES && !_hasRealContent()) {
        // Show loading placeholder before retry
        const main = document.getElementById('main');
        if (main) {
          main.innerHTML = typeof skeletonHtml === 'function'
            ? skeletonHtml({ caption: 'Retrying...' })
            : `<div class="empty">Retrying... (this may take a moment)</div>`;
        }
        // Single bounded retry after fixed delay
        await new Promise((resolve) => setTimeout(resolve, FIRST_FETCH_RETRY_DELAY_MS));
      } else {
        // No more retries or not a timeout: surface the error
        throw e;
      }
    }
  }
  // Exhausted retries: surface last error
  const main = document.getElementById('main');
  if (main) {
    main.innerHTML = `<div class="empty">Error loading data: ${lastError ? lastError.message : 'request failed'}</div>`;
  }
}

// In-flight guard for the 5s refresh() poll: setInterval fires regardless of whether the
// last cycle finished, so a slow server stacked N concurrent cycles, each rebuilding #main.
// A cycle older than maxMs no longer blocks, so one hung request can't wedge polling forever
// (fetchJson's own 8s timeout bounds each request; a cycle is a few of them).
let refreshRunningSince = 0;
async function runRefreshGuarded(fn, { now = Date.now, maxMs = 30000 } = {}) {
  if (refreshRunningSince && now() - refreshRunningSince < maxMs) return;
  refreshRunningSince = now();
  try {
    await fn();
  } finally {
    refreshRunningSince = 0;
  }
}
function _resetRenderStateForTest() { renderGeneration = 0; refreshRunningSince = 0; }

// Per-browser-tab persistence of the active tab (sessionStorage: survives a reload or a tab
// discard, and is not shared across windows). Storage can throw (private windows, quota), so
// every access is guarded and a failure just means the tab is not remembered.
const ACTIVE_TAB_STORAGE_KEY = 'dashboard.activeTab';
function persistActiveTab(key) {
  try { sessionStorage.setItem(ACTIVE_TAB_STORAGE_KEY, key); } catch (e) { /* no persistence */ }
}
function readStoredActiveTab() {
  try { return sessionStorage.getItem(ACTIVE_TAB_STORAGE_KEY); } catch (e) { return null; }
}

// Restores the stored tab once, after the first successful plugin-tab merge (TABS starts
// empty, so an earlier restore would fail findTabByKey and trip redirectFromGoneActiveTab).
// An unknown or gone key leaves the current tab ('project' at startup) active.
let activeTabRestoreDone = false;
function restoreStoredActiveTabOnce() {
  if (activeTabRestoreDone) return;
  activeTabRestoreDone = true;
  const stored = readStoredActiveTab();
  if (!stored || stored === activeTab) return;
  if (!findTabByKey(stored)) return;
  switchToTab(stored);
}

function severityForTab(tabKey, count) {
  const thresholds = TAB_COUNT_SEVERITY_THRESHOLDS[tabKey];
  if (!thresholds || typeof count !== 'number') return null;
  if (thresholds.bad !== undefined && count >= thresholds.bad) return 'bad';
  if (thresholds.warn !== undefined && count >= thresholds.warn) return 'warn';
  return null;
}

// The shared "switch active tab" transition: runs whichever tab we're leaving's own
// leave*Tab hook, updates activeTab, re-renders the nav, then runs the destination's own
// enter*Tab hook (or the generic renderMain() for everything else). Both onclick handlers
// in renderTabButton below use this, and so does redirectFromGoneActiveTab() (piece 5;
// docs/design-notes/hub-tasks-extraction-plan.md section 5) -- the redirect needs the real leave/enter
// semantics, not just an activeTab assignment, so it reuses this instead of duplicating it.
function switchToTab(key) {
  if (typeof workQueueTabAsked === 'function') workQueueTabAsked(key);   // work-queue-page.js: a tapped queue tab name opens its filter
  bumpRenderGeneration(); // any in-flight render for the tab being left is now stale
  activeTab = key;
  persistActiveTab(key);
  renderNav();
  if (typeof showTabSkeleton === 'function') showTabSkeleton();   // clear the previous tab's content at once; the tab's own render replaces this
  if (key === 'project') enterProjectTab();
  else if (key === 'brain-dump') enterBrainDumpTab();
  else if (key === 'branches') enterBranchesTab();
  else if (key === 'hygiene') enterHygieneTab();
  else renderMain();
  // FF-1: nav-usage.js counts an open per tab-open event (and flushes the left tab's visible time).
  if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function' && typeof CustomEvent === 'function') document.dispatchEvent(new CustomEvent('dashboard:tab-open', { detail: { tabKey: key } }));
}

// The tab's label as drawn in the nav: its line icon (nav-icons.js) followed by the label without its old leading emoji. A tab without a known icon
// (a plugin tab, say) keeps its label exactly as it was.
function navTabLabelHtml(tab) {
  const icon = typeof navTabIcon === 'function' ? navTabIcon(tab) : '';
  if (!icon) return `<span>${tab.label}</span>`;
  const plain = typeof navTabPlainLabel === 'function' ? navTabPlainLabel(tab) : tab.label;
  return `<span class="nav-tab-label">${icon}<span>${plain}</span></span>`;
}

function renderTabButton(tab, indent) {
  const btn = document.createElement('button');
  btn.className = tab.key === activeTab ? 'active' : '';
  if (tab.description) btn.title = tab.description;
  if (indent) btn.style.paddingLeft = '36px';
  if (tab.key === 'adhoc') {
    // Two numbers, not one folded-together count (Grimmethy, 2026-08-22: "It's just as
    // important to know how many in process there are so that we know how much work
    // the system already has to work on") -- grey for in-progress (backlog size, not a
    // problem), red for blocked (needs a human decision, same urgency 'blocked'/
    // 'awaiting-confirm' already get elsewhere in this nav).
    const inProgress = counts.adhocInProgress ?? 0;
    const blocked = counts.adhocBlocked ?? 0;
    btn.innerHTML = `${navTabLabelHtml(tab)}<span class="count">`
      + `<span style="color:var(--muted)">${inProgress}</span>`
      + ` <span style="color:var(--bad); font-weight:600">${blocked}</span>`
      + `</span>`;
    btn.onclick = () => switchToTab(tab.key);
    return btn;
  }
  const count = (tab.key === 'workers' || tab.key === 'models' || tab.key === 'joblist' || tab.key === 'plugins' || tab.key === 'deepdive') ? '' : (counts[tab.key] ?? '');
  const severity = severityForTab(tab.key, count);
  let dot = severity ? `<span class="status-dot ${severity}"></span>` : '';
  // Plugins nav dot (restart-needed signal): shown only when a plugin's checkout is behind its running code.
  // Data comes from the /api/plugins load syncPluginTabs already performs -- no extra fetch, no timer.
  if (tab.key === 'plugins' && pluginRestartState.restartNeeded) {
    const behind = pluginRestartState.behindBy;
    const title = Number.isFinite(behind) ? ` title="restart needed: ${behind} commits behind"` : '';
    dot = `<span class="status-dot warn"${title}></span>`;
  }
  btn.innerHTML = `${navTabLabelHtml(tab)}<span class="count">${dot}${count}</span>`;
  btn.onclick = () => switchToTab(tab.key);
  return btn;
}

// --- Manifest-driven dashboard tab: tab-bar merge (piece 3 of 6; Docs/
// hub-tasks-extraction-plan.md section 5). Fail-safe by construction: mergePluginTabs()
// always rebuilds TABS from CORE_TABS first, so a plugin that vanishes, gets disabled, or
// declares a malformed tab simply drops back out and never corrupts the whole nav. What a
// plugin's row actually does when clicked (loading its ui/ script, piece 2's route) is
// wired up by the renderer dispatch in a later piece -- this piece only gets the row into
// the nav bar.
// NOT `= CORE_TABS`: core-ui.js loads via <script src> before the inline <script> block in
// index.html that defines CORE_TABS, so referencing it here at top-level (not inside a
// function body) would throw ReferenceError immediately and abort the rest of this file's
// execution, silently undefining renderNav and everything below it. TABS starts empty and
// is populated by the first mergePluginTabs() call (syncPluginTabs(), bottom of
// index.html, which runs after CORE_TABS exists).
let TABS = [];

function isValidPluginTab(tab) {
  if (!tab || typeof tab !== 'object') return false;
  if (typeof tab.key !== 'string' || !tab.key.trim()) return false;
  if (typeof tab.label !== 'string' || !tab.label.trim()) return false;
  if (tab.kind !== 'script') return false;
  if (typeof tab.script !== 'string' || !tab.script.trim()) return false;
  return true;
}

// Drops the row with this key wherever it lives (top-level or inside a group's children).
// Used only for a *deliberately disabled* replaces-declaring plugin -- see mergePluginTabs
// below -- never for a merely-malformed one, which still gets the CORE_TABS fallback as a
// safety net.
function removeTabByKey(tabs, key) {
  const idx = tabs.findIndex((t) => t.key === key);
  if (idx !== -1) { tabs.splice(idx, 1); return true; }
  for (const t of tabs) {
    if (t.group && Array.isArray(t.children)) {
      const cIdx = t.children.findIndex((c) => c.key === key);
      if (cIdx !== -1) { t.children.splice(cIdx, 1); return true; }
    }
  }
  return false;
}

function mergePluginTabs(plugins, manifestTabsEnabled) {
  const tabs = CORE_TABS.map((t) => (t.children ? { ...t, children: [...t.children] } : { ...t }));
  if (manifestTabsEnabled !== false) {
    for (const p of plugins || []) {
      if (!p) continue;
      if (p.enabled === false) {
        // A disabled plugin that declares `replaces` claimed ownership of a hardcoded
        // CORE_TABS row -- hide that row too instead of silently falling back to it, so
        // disabling a plugin in the Plugins tab actually hides its tab rather than
        // swapping back to a functionally-identical core implementation the user can't
        // tell apart from the plugin being on (Grimmethy, 2026-09-23: disabling
        // promptforge left the tab fully visible and clickable). Only acts on a
        // structurally valid declaration -- a disabled AND malformed plugin can't be
        // trusted to say which row it meant, so that row keeps its CORE_TABS fallback,
        // same as the "malformed while enabled" case below.
        if (isValidPluginTab(p.tab) && typeof p.tab.replaces === 'string' && p.tab.replaces.trim()) {
          removeTabByKey(tabs, p.tab.replaces);
        }
        continue;
      }
      if (!isValidPluginTab(p.tab)) continue;
      const tab = p.tab;
      const row = { key: tab.key, label: tab.label, description: tab.description, pluginName: p.name, pluginScript: tab.script };
      // A plugin whose entry has a `process` block owns a server core can start; renderPluginTab()
      // ensures it is running before the tab's own renderer runs (see ensurePluginTabStarted).
      if (p.process && typeof p.process === 'object' && p.process.command) {
        row.startCommand = [p.process.command, ...(Array.isArray(p.process.args) ? p.process.args : [])].join(' ');
        row.processLog = `~/.local/state/agent-manager/logs/plugin-${p.name}.log`;
      }
      const replaces = tab.replaces;
      let replaced = false;
      if (replaces) {
        for (let i = 0; i < tabs.length && !replaced; i++) {
          if (tabs[i].key === replaces) { tabs[i] = row; replaced = true; }
          else if (tabs[i].group && Array.isArray(tabs[i].children)) {
            const idx = tabs[i].children.findIndex((c) => c.key === replaces);
            if (idx !== -1) { tabs[i].children[idx] = row; replaced = true; }
          }
        }
      }
      if (replaced) continue;
      if (tab.group) {
        let groupRow = tabs.find((t) => t.group === tab.group);
        if (!groupRow) { groupRow = { group: tab.group, children: [] }; tabs.push(groupRow); }
        groupRow.children.push(row);
      } else {
        tabs.push(row);
      }
    }
  }
  TABS = tabs;
  return tabs; // also returned (not just assigned to the module-level TABS) so callers --
               // including the Node vm-sandboxed test, since a vm context's top-level
               // `let` bindings aren't visible as sandbox properties from the outside --
               // can inspect the merge result directly.
}

// Restart state for the Plugins nav dot, taken from the same /api/plugins load that
// syncPluginTabs already performs. restartNeeded is true when any plugin's checkout is
// behind its running code; behindBy is the largest commit gap among those plugins.
let pluginRestartState = { restartNeeded: false, behindBy: 0 };

async function syncPluginTabs() {
  try {
    const data = await fetchJson('/api/plugins', { timeoutMs: 15000 });
    const behindPlugins = (data.plugins || []).filter((p) => p && p.restartNeeded);
    pluginRestartState = {
      restartNeeded: behindPlugins.length > 0,
      behindBy: behindPlugins.reduce((max, p) => Math.max(max, Number(p.behindBy) || 0), 0),
    };
    mergePluginTabs(data.plugins, data.manifestTabsEnabled);
    restoreStoredActiveTabOnce(); // first successful merge only; a no-op on every later call
  } catch (e) {
    // Fail-safe: leave TABS as whatever it already was (CORE_TABS on the very first
    // failure) rather than let a plugin-listing error block the rest of the dashboard.
  }
}

// --- Manifest-driven dashboard tab: renderer registry, loader and dispatch (piece 4 of 6;
// docs/design-notes/hub-tasks-extraction-plan.md section 5). This is the riskiest piece -- it sits on
// the path every tab click already runs -- so the contract is narrow and the failure mode
// is contained: a plugin's ui/<script>.js is loaded as a plain classic <script> (same-origin,
// piece 2's route) and is expected to call registerPluginTabRenderer(key, fn) at load time;
// renderPluginTab() is the only thing that invokes fn(), inside a try/catch that writes any
// failure (load error, or a script that never registered) into #main as a plain error panel
// -- never into the nav, never thrown up to renderMain's own caller. A broken plugin script
// can only ever break its own tab.
const pluginTabRenderers = {};
const pluginTabScriptLoads = {};

// Exposed so a loaded plugin script can hand back its render function; not called by
// anything else in core.
function registerPluginTabRenderer(key, renderFn) {
  if (typeof key === 'string' && key && typeof renderFn === 'function') {
    pluginTabRenderers[key] = renderFn;
  }
}

// TABS is a flat list of core rows plus, per piece 3, `{group, children}` rows -- searches
// one level of children, matching how renderNav() itself walks the structure.
function findTabByKey(key) {
  for (const t of TABS) {
    if (t.key === key) return t;
    if (Array.isArray(t.children)) {
      const child = t.children.find((c) => c.key === key);
      if (child) return child;
    }
  }
  return null;
}

// Enable/disable lifecycle: active-tab redirect (piece 5 of 6; Docs/
// hub-tasks-extraction-plan.md section 5). A CORE_TABS row survives mergePluginTabs()
// UNLESS a plugin both declared `replaces` for it and was then deliberately disabled (see
// mergePluginTabs' own comment, 2026-09-23) -- so findTabByKey(activeTab) can now come back
// empty either because activeTab named a plugin-declared tab whose plugin was disabled,
// removed, or dropped a `replaces` that used to cover this key, OR because that plugin's
// disable just took its replaced CORE_TABS row down with it. Either way the handling is the
// same: switchToTab() runs the real leave/enter transition rather than just reassigning
// activeTab, so the tab we're leaving still gets its own cleanup hook.
// Two-strike rule: a single miss is not enough to redirect, because the tab list can be
// briefly incomplete mid-update. goneActiveTabStrikes counts consecutive misses; a hit resets
// it, and the redirect fires on the 2nd consecutive miss (then the counter resets). No timer
// is involved -- the caller's own poll is what re-invokes this.
let goneActiveTabStrikes = 0;
function redirectFromGoneActiveTab(fallbackKey = 'project') {
  if (findTabByKey(activeTab)) {
    goneActiveTabStrikes = 0;
    return false;
  }
  goneActiveTabStrikes += 1;
  if (goneActiveTabStrikes < 2) return false;
  goneActiveTabStrikes = 0;
  switchToTab(fallbackKey);
  return true;
}

// tab.pluginScript is validated server-side (app._validate_plugin_tab) to be 'ui/<file>.js'
// with no '..' segments; the route itself (piece 2) is the actual security boundary, this
// just builds the matching URL -- the route's own path segment is literally 'ui/', so the
// leading 'ui/' here is stripped rather than sent twice.
function pluginTabAssetUrl(tab) {
  const rel = tab.pluginScript.replace(/^ui\//, '');
  return `/api/plugins/${encodeURIComponent(tab.pluginName)}/ui/${rel.split('/').map(encodeURIComponent).join('/')}`;
}

function loadPluginTabScript(tab) {
  if (pluginTabScriptLoads[tab.key]) return pluginTabScriptLoads[tab.key];
  const promise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = pluginTabAssetUrl(tab);
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`failed to load ${s.src}`));
    document.head.appendChild(s);
  }).catch((e) => {
    // Don't cache a failed load -- a transient error (plugin restarting, etc.) shouldn't
    // permanently blacklist the tab; the next click retries.
    delete pluginTabScriptLoads[tab.key];
    throw e;
  });
  pluginTabScriptLoads[tab.key] = promise;
  return promise;
}

// Core-owned lazy start (2026-10-12, found when the CharacterForge tab showed a blank
// "refused to connect" iframe because its script never asked for its server to be started):
// before a tab whose plugin has a `process` block renders, POST the idempotent
// /api/plugins/<name>/ensure-started route. Per plugin: success is remembered for the page's
// life (so the 5s re-render makes no further request), one request is in flight at a time, and
// a failure or healthy:false (the route only waits ~5s, a cold venv can take longer) writes an
// error panel and is retried by the next render. -> 'ready' | 'pending' | 'failed'.
const pluginTabStarted = {};
const pluginTabStarting = {};

async function ensurePluginTabStarted(tab, main) {
  if (!tab.startCommand || pluginTabStarted[tab.pluginName]) return 'ready';
  if (pluginTabStarting[tab.pluginName]) return 'pending';
  const hasContent = main.querySelector && (main.querySelector('iframe') || main.querySelector('[data-plugin-start-error]'));
  if (!hasContent) main.innerHTML = typeof skeletonHtml === 'function' ? skeletonHtml({ caption: `Starting ${tab.label}...` }) : `<div class="empty">Starting ${escapeHtml(tab.label)}...</div>`;
  pluginTabStarting[tab.pluginName] = true;
  let why = '';
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);
  let r;
  try {
    r = await fetch(`/api/plugins/${encodeURIComponent(tab.pluginName)}/ensure-started`, { method: 'POST', signal: controller.signal });
    const body = await r.json().catch(() => ({}));
    if (r.ok && body.healthy) { pluginTabStarted[tab.pluginName] = true; clearTimeout(timeoutId); return 'ready'; }
    why = body.description || (r.ok ? 'it did not report healthy within its start window (it may still be starting; this retries on the next refresh)' : `HTTP ${r.status}`);
  } catch (e) {
    clearTimeout(timeoutId);
    if (e.name === 'AbortError') {
      // The server may still finish starting on its own -- tell the user and let the next
      // render retry. We deliberately return 'failed' (not 'ready') so the caller at
      // renderPluginTab (line 516) takes its non-ready branch and skips the renderer.
      why = 'the start request did not finish in 15 seconds (the server may still be starting; click to retry)';
      main.innerHTML = `<div class="empty" data-plugin-start-error data-plugin-start-timeout><p>Could not start the "${escapeHtml(tab.label)}" server (plugin ${escapeHtml(tab.pluginName)}): ${escapeHtml(why)}</p><p>Start command: <code>${escapeHtml(tab.startCommand)}</code></p><p>Log: <code>${escapeHtml(tab.processLog)}</code></p><button class="plugin-start-retry" data-plugin="${escapeAttr(tab.pluginName)}">Retry start</button></div>`;
      delete pluginTabStarting[tab.pluginName];
      return 'failed';
    }
    why = e.message;
  } finally {
    if (why !== 'the start request did not finish in 15 seconds (the server may still be starting; click to retry)') {
      delete pluginTabStarting[tab.pluginName];
    }
  }
  main.innerHTML = `<div class="empty" data-plugin-start-error>Could not start the "${escapeHtml(tab.label)}" server (plugin ${escapeHtml(tab.pluginName)}): ${escapeHtml(why)}<br>Start command: <code>${escapeHtml(tab.startCommand)}</code><br>Log: <code>${escapeHtml(tab.processLog)}</code></div>`;
  return 'failed';
}

async function renderPluginTab(tab) {
  const main = document.getElementById('main');
  try {
    if (tab.startCommand) {   // no await for a plugin without a process block: the script load below must stay synchronous
      if ((await ensurePluginTabStarted(tab, main)) !== 'ready') return;
    }
    if (!pluginTabRenderers[tab.key]) {
      main.innerHTML = typeof skeletonHtml === 'function' ? skeletonHtml({ caption: `Loading ${tab.label}...` }) : `<div class="empty">Loading ${escapeHtml(tab.label)}...</div>`;
      await loadPluginTabScript(tab);
    }
    const renderFn = pluginTabRenderers[tab.key];
    if (typeof renderFn !== 'function') {
      throw new Error(`${tab.pluginScript} loaded but never called registerPluginTabRenderer('${tab.key}', ...)`);
    }
    await renderFn();
  } catch (e) {
    main.innerHTML = `<div class="empty">Could not load the "${escapeHtml(tab.label)}" tab (plugin ${escapeHtml(tab.pluginName)}): ${escapeHtml(e.message)}</div>`;
  }
}

// The tab list in display order. On a phone-sized screen the Forges group goes FIRST (the owner uses it most from the phone and should not have
// to scroll the strip for it, 2026-10-14); everything else keeps its order, and a wide screen is untouched. Returns a new array.
function navOrder(tabs, narrow) {
  if (!narrow) return tabs.slice();
  const forges = tabs.filter((t) => t.group === 'Forges');
  return forges.length ? [...forges, ...tabs.filter((t) => t.group !== 'Forges')] : tabs.slice();
}

const NARROW_QUERY = '(max-width: 860px)';   // the same breakpoint the stylesheet's phone layout uses
function isNarrowScreen() {
  return typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia(NARROW_QUERY).matches;
}
// Rotating a phone (or resizing a window) across the breakpoint changes the order, so the strip is rebuilt.
if (typeof window !== 'undefined' && window.matchMedia) {
  const mq = window.matchMedia(NARROW_QUERY);
  if (mq.addEventListener) mq.addEventListener('change', () => { if (typeof renderNav === 'function' && document.getElementById('nav')) renderNav(); if (typeof syncNavExpandControl === 'function') syncNavExpandControl(); });
}

const NAV_CHEVRON_SVG = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 6l3 3 3-3"/></svg>';

function navFoldKey(path) { return 'agentManagerNavSection_' + path; }

// One fold header: a chevron, the label, a dot when something inside needs attention (shown even while folded), a count, and a marker when the
// folded section holds the tab on screen. sub is true for the Forges sub-groups.
function renderNavFoldHeader(label, { open, sub, severity, badge, here, path }) {
  const header = document.createElement('button');
  header.className = sub ? 'nav-sh nav-sub-sh' : 'nav-sh';
  if (typeof header.setAttribute === 'function') header.setAttribute('aria-expanded', open ? 'true' : 'false');
  header.innerHTML = `<span class="nav-chev${open ? '' : ' closed'}">${NAV_CHEVRON_SVG}</span><span class="nav-sh-label">${escapeHtml(label)}</span>`
    + (here && !open ? '<span class="nav-here" title="The tab you are on is in here"></span>' : '')
    + (severity ? `<span class="status-dot ${severity}"></span>` : '')
    + (badge ? `<em>${badge}</em>` : '');
  header.onclick = () => {
    localStorage.setItem(navFoldKey(path), open ? 'collapsed' : 'expanded');
    renderNav();
  };
  return header;
}

// FF-2 Quick select: the ranking of FF-1's GET /api/nav/state, read ONCE when the page loads (loadNavQuickSelect, called from index.html's bootstrap) and
// then frozen -- it is never re-fetched or re-sorted while the page is shown, so the buttons do not move under the user's finger. No timer, no poll. A
// failed read leaves Quick select out and the rest of the nav as it was. Plugin tabs that arrive later only fill the frozen ranking's slots.
let navQuickKeys = null;
let navQuickSelectRequested = false;
async function loadNavQuickSelect() {
  if (navQuickSelectRequested) return;
  navQuickSelectRequested = true;
  try {
    const data = await fetchJson('/api/nav/state');
    navQuickKeys = pickQuickSelect(data && data.tabUsage, Date.now());
  } catch (e) {
    console.warn('loadNavQuickSelect: could not read /api/nav/state, Quick select is left out', e);
    navQuickKeys = [];
  }
  if (typeof document !== 'undefined' && document.getElementById('nav')) renderNav();
}

function navBuildSections() {
  return buildNavSections(TABS, { quickKeys: navQuickKeys || [] });
}

// The wide layout: sections (nav-sections.js) with a hairline divider between them. Fold choices persist per section / sub-group in localStorage.
function renderNavSections(nav) {
  const countOf = (key) => counts[key];
  const severityOf = (key) => severityForTab(key, counts[key]);
  navBuildSections().forEach((section, i) => {
    if (i > 0) {
      const divider = document.createElement('div');
      divider.className = 'nav-div';
      nav.appendChild(divider);
    }
    const containsActive = navSectionContains(section, activeTab);
    const open = navSectionOpen({ stored: localStorage.getItem(navFoldKey(section.key)), defaultOpen: section.defaultOpen, containsActive });
    const { badge, severity } = navSectionSummary(section, { countOf, severityOf });
    nav.appendChild(renderNavFoldHeader(section.label, { open, sub: false, severity, badge, here: containsActive, path: section.key }));
    if (!open) return;
    for (const tab of section.items) nav.appendChild(renderTabButton(tab, false));
    for (const sub of section.subgroups || []) {
      const path = `${section.key}.${sub.key}`;
      const subActive = sub.items.some((t) => t.key === activeTab);
      const subOpen = navSectionOpen({ stored: localStorage.getItem(navFoldKey(path)), defaultOpen: false, containsActive: subActive });
      const subSeverity = sub.items.map((t) => severityOf(t.key)).includes('bad') ? 'bad' : (sub.items.map((t) => severityOf(t.key)).includes('warn') ? 'warn' : null);
      nav.appendChild(renderNavFoldHeader(sub.label, { open: subOpen, sub: true, severity: subSeverity, badge: null, here: subActive, path }));
      if (subOpen) for (const tab of sub.items) nav.appendChild(renderTabButton(tab, true));
    }
  });
}

const NAV_COLLAPSE_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3L5 8l5 5"/></svg>';
const NAV_EXPAND_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3l5 5-5 5"/></svg>';

function navRailCollapsed() {
  return localStorage.getItem(NAV_RAIL_KEY) === 'collapsed';
}

// The row at the top of the wide sidebar: a round chevron button (the "Sidebar UI" reel) plus a "Collapse" pill; in the rail just the button, pointing the other way.
function renderNavTop(collapsed) {
  const top = document.createElement('div');
  top.className = 'nav-top';
  const btn = document.createElement('button');
  btn.className = 'nav-collapse-btn';
  btn.title = collapsed ? 'Expand the sidebar' : 'Collapse the sidebar to icons';
  if (typeof btn.setAttribute === 'function') {
    btn.setAttribute('aria-label', collapsed ? 'Expand sidebar' : 'Collapse sidebar');
    btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  }
  btn.innerHTML = collapsed ? NAV_EXPAND_SVG : NAV_COLLAPSE_SVG;
  btn.onclick = () => {
    if (collapsed) localStorage.removeItem(NAV_RAIL_KEY); else localStorage.setItem(NAV_RAIL_KEY, 'collapsed');
    renderNav();
  };
  top.appendChild(btn);
  if (!collapsed) {
    const pill = document.createElement('span');
    pill.className = 'nav-collapse-pill';
    pill.innerHTML = 'Collapse';
    top.appendChild(pill);
  }
  return top;
}

// An icon-only tab button: the glyph, a dot when the tab needs attention, the full name as the tooltip and accessible name.
function renderNavRailButton(tab) {
  const btn = document.createElement('button');
  btn.className = 'rail-btn' + (tab.key === activeTab ? ' active' : '');
  const name = navTabPlainLabel(tab);
  btn.title = name;
  if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-label', name);
  const severity = severityForTab(tab.key, counts[tab.key]);
  const icon = typeof navTabIcon === 'function' ? navTabIcon(tab, 20) : '';
  btn.innerHTML = (icon ? `<span class="rail-glyph">${icon}</span>` : `<span class="rail-glyph">${escapeHtml(navTabGlyph(tab))}</span>`) + (severity ? `<span class="status-dot ${severity}"></span>` : '');
  btn.onclick = () => switchToTab(tab.key);
  return btn;
}

// The collapsed sidebar: an icon per tab for the sections that are open, one letter button per folded section (clicking it opens the section and widens
// the sidebar again), and the same hairline dividers.
function renderNavRail(nav) {
  const sections = navBuildSections();
  const openOf = (section) => navSectionOpen({ stored: localStorage.getItem(navFoldKey(section.key)), defaultOpen: section.defaultOpen, containsActive: navSectionContains(section, activeTab) });
  for (const entry of navRailEntries(sections, openOf)) {
    if (entry.type === 'divider') {
      const divider = document.createElement('div');
      divider.className = 'nav-div';
      nav.appendChild(divider);
    } else if (entry.type === 'tab') {
      nav.appendChild(renderNavRailButton(entry.tab));
    } else {
      const section = entry.section;
      const btn = document.createElement('button');
      btn.className = 'rail-btn rail-section';
      btn.title = `${section.label} (click to open)`;
      if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-label', `Open ${section.label}`);
      const { severity } = navSectionSummary(section, { countOf: (k) => counts[k], severityOf: (k) => severityForTab(k, counts[k]) });
      const sectionIcon = typeof navSectionIcon === 'function' ? navSectionIcon(section, 20) : '';
      btn.innerHTML = (sectionIcon ? `<span class="rail-glyph">${sectionIcon}</span>` : `<span class="rail-glyph">${escapeHtml(section.label.charAt(0))}</span>`) + (severity ? `<span class="status-dot ${severity}"></span>` : '');
      btn.onclick = () => {
        localStorage.setItem(navFoldKey(section.key), 'expanded');
        localStorage.removeItem(NAV_RAIL_KEY);
        renderNav();
      };
      nav.appendChild(btn);
    }
  }
}

function renderNav() {
  const nav = document.getElementById('nav');
  const scrollLeft = nav.scrollLeft || 0;   // the phone nav is one sideways-scrolling row: folding a section must not jump it back to the start
  nav.innerHTML = '';
  const sectioned = typeof buildNavSections === 'function';
  const wide = !isNarrowScreen() && sectioned;
  const rail = wide && navRailCollapsed();
  nav.className = rail ? 'nav-rail' : '';
  if (sectioned) {
    // Same sections, fold chevrons and icons on a phone as on a desktop (owner 2026-11-07); only the collapse button and the icon rail stay wide-only.
    if (wide) nav.appendChild(renderNavTop(rail));
    if (rail) renderNavRail(nav); else renderNavSections(nav);
  } else {
    // nav-sections.js missing: the flat strip with the old Forges / Job Status groups.
    for (const tab of navOrder(TABS, isNarrowScreen())) {
      if (tab.group) {
        const expanded = isGroupExpanded(tab.group);
        const header = document.createElement('button');
        header.innerHTML = `<span>${expanded ? '▾' : '▸'} ${tab.group}</span><span class="count"></span>`;
        header.onclick = () => {
          localStorage.setItem('agentManagerNavGroup_' + tab.group, expanded ? 'collapsed' : 'expanded');
          renderNav();
        };
        nav.appendChild(header);
        if (expanded) {
          for (const child of tab.children) nav.appendChild(renderTabButton(child, true));
        }
      } else {
        nav.appendChild(renderTabButton(tab, false));
      }
    }
  }
  if (scrollLeft && isNarrowScreen()) nav.scrollLeft = scrollLeft;
  if (typeof syncNavExpandControl === 'function') syncNavExpandControl();   // the expand button follows the breakpoint; an open overlay survives this rebuild
  if (typeof navNotchUpdate === 'function') navNotchUpdate(nav);
}

// Phone expand menu (FF-4). The expand button is a sibling of #nav, and the overlay is mounted directly under document.body, never inside #nav, so
// renderNav() (which only rebuilds #nav's innerHTML) cannot wipe either. renderNav() does NOT close an open overlay: a Quick select or section change
// while it is open is not shown until the next open (the overlay is rebuilt fresh on each open). A tab pick closes the overlay before switching tabs.
// Crossing to desktop (the breakpoint listener, and every renderNav via syncNavExpandControl) closes an open overlay and removes the button.
let navExpandOverlay = null;

function closeNavExpandOverlay() {
  if (navExpandOverlay) { navExpandOverlay.remove(); navExpandOverlay = null; }
  const btn = document.getElementById('nav-expand-btn');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function buildNavExpandOverlay() {
  const overlay = document.createElement('div');
  overlay.id = 'nav-expand-overlay';
  overlay.style.cssText = 'position:fixed;left:0;top:0;right:0;bottom:0;z-index:1000;background:rgba(0,0,0,0.5);overflow-y:auto;padding:12px;box-sizing:border-box;';
  // A tap on the dimmed backdrop (outside the panel) closes the overlay.
  overlay.onclick = (e) => { if (e.target === overlay) closeNavExpandOverlay(); };
  const panel = document.createElement('div');
  panel.style.cssText = 'background:var(--panel, #fff);border-radius:8px;padding:8px;max-width:420px;margin:0 auto;';
  const addTab = (tab, indent) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.textContent = navTabPlainLabel(tab);
    row.style.cssText = 'display:block;width:100%;text-align:left;padding:8px ' + (indent ? '24px' : '12px') + ';';
    row.onclick = () => { closeNavExpandOverlay(); switchToTab(tab.key); };
    panel.appendChild(row);
  };
  const addHeading = (label, sub) => {
    const h = document.createElement('div');
    h.textContent = label;
    h.style.cssText = 'font-weight:' + (sub ? '600' : '700') + ';padding:8px 12px 2px;opacity:' + (sub ? '0.8' : '1') + ';';
    panel.appendChild(h);
  };
  for (const section of navBuildSections()) {
    addHeading(section.label, false);
    for (const tab of section.items || []) addTab(tab, false);
    for (const sub of section.subgroups || []) {
      addHeading(sub.label, true);
      for (const tab of sub.items || []) addTab(tab, true);
    }
  }
  overlay.appendChild(panel);
  return overlay;
}

function openNavExpandOverlay() {
  closeNavExpandOverlay();
  navExpandOverlay = buildNavExpandOverlay();
  document.body.appendChild(navExpandOverlay);
  const btn = document.getElementById('nav-expand-btn');
  if (btn) btn.setAttribute('aria-expanded', 'true');
}

// The expand button: one per page, inserted as a sibling of #nav (outside the scrolling strip), pinned at its left edge. Id-guarded.
function ensureNavExpandButton() {
  const existing = document.getElementById('nav-expand-btn');
  if (existing) return existing;
  const nav = document.getElementById('nav');
  if (!nav || !nav.parentNode) return null;
  const btn = document.createElement('button');
  btn.id = 'nav-expand-btn';
  btn.type = 'button';
  btn.title = 'Show every tab';
  btn.setAttribute('aria-label', 'Show every tab');
  btn.setAttribute('aria-expanded', 'false');
  btn.innerHTML = NAV_EXPAND_SVG;
  btn.style.cssText = 'position:sticky;left:0;flex:0 0 auto;z-index:2;';
  btn.onclick = () => { if (navExpandOverlay) closeNavExpandOverlay(); else openNavExpandOverlay(); };
  nav.parentNode.insertBefore(btn, nav);
  return btn;
}

// Narrow: the button exists. Desktop: an open overlay is closed and the button removed.
function syncNavExpandControl() {
  if (isNarrowScreen()) { ensureNavExpandButton(); return; }
  closeNavExpandOverlay();
  const btn = document.getElementById('nav-expand-btn');
  if (btn) btn.remove();
}

function fmtPct(x) { return x == null ? '-' : Math.round(x * 100) + '%'; }

function fmtNum(x, digits) { return x == null ? '-' : Number(x).toFixed(digits); }

function fmtUsd(x) { return x == null ? '-' : '$' + Number(x).toFixed(4); }

function renderBarCell(value, max, colorVar, fmt) {
  const label = fmt(value);
  if (value == null || !max) return label;
  const pct = Math.max(0, Math.min(100, (value / max) * 100));
  return `<div>${label}</div><div class="bar-track"><div class="bar-fill" style="width:${pct.toFixed(1)}%; background:var(--${colorVar})"></div></div>`;
}

function showToast(message, kind = 'error') {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.className = kind === 'error' ? 'toast-error' : 'toast-info';
  // Force a reflow before adding "show" so the fade-in transition actually plays when
  // the same node is reused back-to-back (toggling a class that's already set doesn't
  // retrigger a CSS transition).
  void el.offsetWidth;
  el.classList.add('show');
  clearTimeout(toastHideTimer);
  toastHideTimer = setTimeout(() => { el.classList.remove('show'); }, 3000);
}

function renderProviderToggle(idAttr) {
  const provider = providerChoices[idAttr] || 'local';
  const claudeClass = provider === 'claude' ? ' provider-toggle-claude' : '';
  const label = provider === 'claude' ? 'Claude' : 'Local';
  return `<button type="button" class="secondary provider-toggle${claudeClass}" id="${idAttr}" data-provider="${provider}" title="Local model vs. your Claude subscription -- click to switch">${label}</button>`;
}

function wireProviderToggle(idAttr) {
  const btn = document.getElementById(idAttr);
  if (!btn) return;
  btn.onclick = (e) => {
    e.stopPropagation();
    const next = btn.dataset.provider === 'local' ? 'claude' : 'local';
    providerChoices[idAttr] = next;
    btn.dataset.provider = next;
    btn.textContent = next === 'local' ? 'Local' : 'Claude';
    btn.classList.toggle('provider-toggle-claude', next === 'claude');
  };
}

function providerPayload(idAttr) {
  const btn = document.getElementById(idAttr);
  return { provider: (btn && btn.dataset.provider) || 'local' };
}

function allSourceNames() {
  if (!allSourceNamesPromise) {
    allSourceNamesPromise = fetchJson('/api/job-types').then((jobTypes) => jobTypes.map((j) => j.name).sort());
  }
  return allSourceNamesPromise;
}

// AC-56, 2026-09-25: /api/job-types failing must not blank out an otherwise-successful
// task list -- renderQueueTab's own fetch already succeeded and has real data worth
// rendering regardless. Extracted from renderQueueTab as its own named, dependency-
// injectable function (sourceNamesFn defaults to the real allSourceNames) specifically so
// this fallback behavior is unit-testable without a DOM -- this file has no other test
// coverage today, and a full jsdom harness for the rest of it is out of scope for this fix.
async function safeSourceNames(sourceNamesFn = allSourceNames) {
  try {
    return await sourceNamesFn();
  } catch {
    return [];
  }
}

// ---- Host-memory chip (2026-11-02, phase 5 of the memory-pressure plan) -------------------------------------------------------------------------------------
// /api/summary carries `memory` (python/dashboard/memory_status.py): {state:'ok'|'unknown'} or, under pressure, {state:'tight'|'critical', reason, numbers, paused,
// wouldPause, pauseS, canUnload}. The header chip shows only under pressure; it never adds a request of its own (it rides the existing summary refresh).
function formatPauseLength(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const s = Math.floor(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function memoryChipModel(memory) {
  if (!memory || (memory.state !== 'tight' && memory.state !== 'critical')) return { visible: false };
  let text = `Memory ${memory.state}`;
  if (memory.paused) text += ` \u00b7 new work paused${Number.isFinite(memory.pauseS) ? ` ${formatPauseLength(memory.pauseS)}` : ''}`;
  else if (memory.wouldPause) text += ' \u00b7 would pause (dry-run)';
  const n = memory.numbers || {};
  const bits = [];
  if (Number.isFinite(n.available_mb)) bits.push(`${n.available_mb} MB available`);
  if (Number.isFinite(n.swap_free_mb)) bits.push(`swap ${n.swap_free_mb} MB free`);
  if (Number.isFinite(n.io_full)) bits.push(`io stall ${n.io_full}%`);
  if (Number.isFinite(n.mem_full)) bits.push(`memory stall ${n.mem_full}%`);
  const title = [memory.reason, bits.join(', ')].filter(Boolean).join(' \u2014 ');
  return { visible: true, text, title, className: memory.state === 'critical' ? 'chip chip-solo chip-bad' : 'chip chip-solo chip-warn', canUnload: !!memory.canUnload };
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

// Long-word brightness rule (2026-09-08, Grimmethy: "any words 6 or more letters long are
// formatted to be 10% more bright"), scoped to PROSE text only (descriptions, report
// content, chat messages, task titles) -- never task IDs, buttons, badges, nav labels, or
// other structured/dense text, where nearly every "word" would qualify and the effect
// would be noise, not emphasis. Sentinels use two Unicode Private-Use-Area code points
// (built via String.fromCharCode so this source file stays plain ASCII) -- guaranteed
// absent from real prose and never HTML-special, so they pass through escapeHtml()
// completely untouched. Marking must happen BEFORE escaping (so word-boundary matching
// never has to reason about already-inserted <span> tags) and unmarking must be the LAST
// step of whatever HTML a caller builds (after any other markup generation).
const LONG_WORD_RE = /[A-Za-z]{6,}/g;
const MARK_OPEN = String.fromCharCode(0xE000);
const MARK_CLOSE = String.fromCharCode(0xE001);

function markLongWords(raw) {
  return String(raw == null ? '' : raw).replace(LONG_WORD_RE, (w) => MARK_OPEN + w + MARK_CLOSE);
}

function unmarkToBrightSpans(html) {
  return html.split(MARK_OPEN).join('<span class="hl-bright">').split(MARK_CLOSE).join('</span>');
}

// Drop-in replacement for escapeHtml() at prose call sites: identical output for text with
// no 6+ letter words, brightened spans otherwise.
function escapeHtmlBright(raw) {
  return unmarkToBrightSpans(escapeHtml(markLongWords(raw)));
}

function adhocStateBadgeClass(state) {
  if (state === 'blocked' || state === 'awaiting-confirm') return 'bad';
  if (state === 'needs-clarification') return 'warn';
  if (state === 'approved' || state === 'done') return 'ok';
  return 'idle'; // adhoc (unclaimed), pending, drafting:*, review
}

function adhocStateLabel(state) {
  if (state.startsWith('drafting:')) return `Drafting (${state.slice('drafting:'.length)})`;
  if (state === 'adhoc') return 'Queued (unclaimed)';
  return state.charAt(0).toUpperCase() + state.slice(1).replace(/-/g, ' ');
}

// AC-56, 2026-09-25: this file is loaded as a plain global <script> in the browser
// (`module` is undefined there, so this is a no-op in production) -- the guard exists
// solely so safeSourceNames is requireable from a Node test, the first test coverage
// this file has ever had.
if (typeof module !== 'undefined') module.exports = { formatPauseLength, memoryChipModel, navOrder, safeSourceNames, bumpRenderGeneration, renderStaleCheck, runRefreshGuarded, _resetRenderStateForTest, withFirstFetchRetry };
