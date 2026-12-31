// Plugins tab: renderPluginsTab and the pipeline-flag badges. Moved verbatim out of core-ui.js (2026-10-01); a plain global <script>, loaded by index.html right after core-ui.js.
// No require()/module.exports: the browser loads this with a plain <script src> tag, so every name below is a shared global.

// Pure HTML builders for the plugins tab: plain string in/out, no DOM, no fetch, no
// event wiring -- each one extractable from renderPluginsTab so it can be unit-tested
// in isolation (HUB0150 · 1/3). The rendered HTML they return is byte-identical to
// the markup they replaced inline.
function buildUnslottedRows(plugins) {
  return plugins.filter((p) => !p.slot).map((p) => {
    const enabled = p.enabled !== false;
    const restartNeeded = !!p.restartNeeded;
    const behindBy = p.behindBy || 0;
    const restartLabel = restartNeeded ? `restart needed: ${behindBy} commits behind` : 'Restart';
    // 2026-12-08: every plugin with a process block gets a Restart button (not only when its checkout is behind), so a
    // merged plugin change never needs someone to `kill` its server from a shell; one without a process says why not.
    const restartBtnHtml = (restartNeeded || p.restartable)
      ? `<div style="display:flex; flex-direction:column; align-items:flex-end; gap:4px;"><button class="action" data-restart-for="${escapeAttr(p.name)}" data-restart-label="${escapeAttr(restartLabel)}" title="${escapeAttr(restartLabel)}" style="white-space:nowrap;">${restartLabel}</button><span class="meta plugin-restart-msg" data-restart-msg-for="${escapeAttr(p.name)}" style="font-size:12px;"></span></div>`
      : (p.restartable === false ? '<span class="meta" style="font-size:12px; white-space:nowrap;">cannot restart (no process)</span>' : '');
    const runningBadge = p.restartable && typeof p.running === 'boolean'
      ? (p.running ? ' <span class="badge ok" style="margin-left:8px;">running</span>' : ' <span class="badge idle" style="margin-left:8px;">stopped</span>')
      : '';
    return `
      <div style="display:flex; align-items:flex-start; gap:12px; padding:12px 16px; background:var(--panel); border:1px solid var(--border); border-radius:8px; margin-bottom:8px;">
        <label style="display:flex; align-items:center; gap:8px; margin-top:4px; cursor:pointer;">
          <input type="checkbox" class="plugin-toggle" data-name="${escapeAttr(p.name)}" ${enabled ? 'checked' : ''}>
        </label>
        <div style="flex:1; min-width:0;">
          <div style="font-weight:600;">${escapeHtml(p.name)}${runningBadge} ${enabled ? '' : '<span class="badge idle" style="margin-left:8px;">disabled</span>'}</div>
          ${p.description ? `<div class="meta" style="margin-top:4px;">${escapeHtml(p.description)}</div>` : ''}
          <div class="meta" style="margin-top:4px; word-break:break-all; font-family:monospace; font-size:12px; color:var(--muted);">${escapeHtml(p.registerPath || '(no path)')}</div>
        </div>
        ${restartBtnHtml}
      </div>`;
  }).join('');
}

function buildSlotSections(slottedPlugins) {
  const slotGroups = {};
  slottedPlugins.forEach((p) => { (slotGroups[p.slot] = slotGroups[p.slot] || []).push(p); });
  return Object.entries(slotGroups).map(([slot, members]) => {
    const radioName = `slot-${slot}`;
    const noneChecked = !members.some((m) => m.active) ? 'checked' : '';
    const options = [`
      <label style="display:flex; align-items:center; gap:8px; padding:8px 12px; cursor:pointer;">
        <input type="radio" name="${escapeAttr(radioName)}" class="slot-radio" data-slot="${escapeAttr(slot)}" value="" ${noneChecked}>
        <span>None (stop monitoring)</span>
      </label>`, ...members.map((m) => {
      const badge = m.running
        ? '<span class="badge ok" style="margin-left:8px;">running</span>'
        : '<span class="badge idle" style="margin-left:8px;">stopped</span>';
      return `
      <label style="display:flex; align-items:flex-start; gap:8px; padding:8px 12px; cursor:pointer;">
        <input type="radio" name="${escapeAttr(radioName)}" class="slot-radio" data-slot="${escapeAttr(slot)}" value="${escapeAttr(m.name)}" ${m.active ? 'checked' : ''} style="margin-top:4px;">
        <span>
          <div style="font-weight:600;">${escapeHtml(m.name)}${badge}</div>
          ${m.description ? `<div class="meta" style="margin-top:4px;">${escapeHtml(m.description)}</div>` : ''}
        </span>
      </label>`;
    })];
    return `
      <div style="padding:12px 16px; background:var(--panel); border:1px solid var(--border); border-radius:8px; margin-bottom:8px;">
        <div class="field-label" style="margin-bottom:8px;">${escapeHtml(slot)} source</div>
        <div style="display:flex; flex-direction:column; gap:4px;" id="slot-group-${escapeAttr(slot)}">${options.join('')}</div>
        <div class="meta slot-status" style="margin-top:6px;"></div>
      </div>`;
  }).join('');
}

function buildAddPluginForm() {
  return `<h3 style="margin-top:24px;">Add a plugin</h3>
    <div style="display:flex; flex-direction:column; gap:8px; max-width:640px;">
      <input type="text" id="plugin-add-path" placeholder="Absolute path to the plugin's register.js (e.g. path/to/register.js)" style="padding:8px; background:var(--bg); border:1px solid var(--border); border-radius:6px; color:var(--text);">
      <input type="text" id="plugin-add-name" placeholder="Name (optional -- defaults to the plugin folder name)" style="padding:8px; background:var(--bg); border:1px solid var(--border); border-radius:6px; color:var(--text);">
      <input type="text" id="plugin-add-desc" placeholder="Description (optional)" style="padding:8px; background:var(--bg); border:1px solid var(--border); border-radius:6px; color:var(--text);">
      <button class="action" id="plugin-add-btn" style="align-self:flex-start;">Add plugin</button>
      <div id="plugin-add-msg" class="meta"></div>
    </div>`;
}

// Event-handler wiring for the plugins tab: each takes the rendered #main element and
// attaches its handlers, extractable from renderPluginsTab so any one can be tested with
// a minimal main element (HUB0150 · 2/3). Handlers are byte-identical to the inline
// versions they replaced -- same selectors, fetch URLs, JSON bodies, and re-render calls.
function wireSlotRadios(main) {
  main.querySelectorAll('.slot-radio').forEach((radio) => {
    radio.onchange = async () => {
      const slot = radio.dataset.slot;
      const name = radio.value || null;
      const group = main.querySelector(`#slot-group-${slot}`);
      const statusEl = group ? group.closest('div').parentElement.querySelector('.slot-status') : null;
      group.querySelectorAll('input').forEach((r) => { r.disabled = true; });
      if (statusEl) statusEl.textContent = name ? `Starting ${name}...` : 'Stopping...';
      try {
        const r = await fetch('/api/plugins/select-slot', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ slot, name }),
        });
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(body.description || r.status);
        if (name && !body.healthy) {
          if (statusEl) statusEl.textContent = `${name} started but did not report healthy in time -- check its log.`;
        }
        await renderPluginsTab();
      } catch (e) {
        alert('Could not switch plugin: ' + e.message);
        await renderPluginsTab();
      }
    };
  });
}

function wirePluginToggles(main) {
  main.querySelectorAll('.plugin-toggle').forEach((cb) => {
    cb.onchange = async () => {
      cb.disabled = true;
      try {
        const r = await fetch('/api/plugins/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: cb.dataset.name, enabled: cb.checked }),
        });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).description || r.status);
        await syncPluginTabs();
        renderNav();
        await renderPluginsTab();
      } catch (e) {
        alert('Could not update plugin: ' + e.message);
        cb.checked = !cb.checked;
        cb.disabled = false;
      }
    };
  });
}

// The last restart result per plugin, shown under its button after the tab re-renders (no native alert dialog).
const pluginRestartMessages = {};
// Plugins whose restart waits or could not be asked: their button becomes the forced restart.
const pluginRestartNow = new Set();
const RESTART_NOW_LABEL = 'Restart now (cuts running replies)';

function wireRestartButtons(main) {
  main.querySelectorAll('[data-restart-msg-for]').forEach((el) => {
    el.textContent = pluginRestartMessages[el.dataset.restartMsgFor] || '';
  });
  main.querySelectorAll('[data-restart-for]').forEach((btn) => {
    if (pluginRestartNow.has(btn.dataset.restartFor)) btn.textContent = RESTART_NOW_LABEL;
    btn.onclick = async () => {
      const name = btn.dataset.restartFor;
      const now = pluginRestartNow.has(name);
      const msg = main.querySelector(`[data-restart-msg-for="${CSS.escape(name)}"]`);
      btn.disabled = true;
      btn.textContent = 'Restarting...';
      if (msg) msg.textContent = '';
      try {
        const r = await fetch('/api/plugins/' + encodeURIComponent(name) + '/restart' + (now ? '?force=true' : ''), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        });
        const body = await r.json().catch(() => ({}));
        if (body.waiting || body.error === 'not-asked') pluginRestartNow.add(name);
        else pluginRestartNow.delete(name);
        if (!r.ok) throw new Error(body.description || body.error || 'Error ' + r.status);
        pluginRestartMessages[name] = body.waiting
          ? 'waiting for ' + (body.working || []).length + ' running chat(s); it restarts by itself. Until then nothing new starts, and typed messages are kept.'
          : 'restarted: pid ' + (body.pid || '?') + (body.health ? ', healthy' : ', not answering') + (body.startRetried ? ' (started a second time)' : '');
        await renderPluginsTab();
      } catch (e) {
        pluginRestartMessages[name] = 'restart failed: ' + e.message;
        if (msg) msg.textContent = pluginRestartMessages[name];
        btn.disabled = false;
        btn.textContent = pluginRestartNow.has(name) ? RESTART_NOW_LABEL : btn.dataset.restartLabel || 'Restart';
      }
    };
  });
}

function wireAddPluginForm(main) {
  const addBtn = main.querySelector('#plugin-add-btn');
  addBtn.onclick = async () => {
    const msg = main.querySelector('#plugin-add-msg');
    const registerPath = main.querySelector('#plugin-add-path').value.trim();
    const name = main.querySelector('#plugin-add-name').value.trim();
    const description = main.querySelector('#plugin-add-desc').value.trim();
    if (!registerPath) { msg.textContent = 'A register.js path is required.'; return; }
    addBtn.disabled = true;
    msg.textContent = 'Adding...';
    try {
      const r = await fetch('/api/plugins/add', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ registerPath, name, description }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.description || r.status);
      await syncPluginTabs();
      renderNav();
      await renderPluginsTab();
    } catch (e) {
      msg.textContent = 'Could not add plugin: ' + e.message;
      addBtn.disabled = false;
    }
  };
}

// Marketplace fetch/render for the plugins tab (HUB0150 · 3/3): fetches the catalog,
// renders the catalog-error note into #marketplace-note and the per-entry Install/Update/
// Installed cards into #marketplace-list, surfacing 402/403 via showToast. Extracted
// verbatim from renderPluginsTab's inline IIFE so it is independently testable by mocking
// fetchJson; the DOM output and handler wiring are byte-identical to what it replaced.
async function renderMarketplace(main) {
    const listEl = main.querySelector('#marketplace-list');
    const noteEl = main.querySelector('#marketplace-note');
    let mkt;
    try {
      mkt = await fetchJson('/api/plugins/marketplace');
    } catch (e) {
      listEl.innerHTML = '<div class="meta">Could not load marketplace: ' + escapeHtml(e.message) + '</div>';
      return;
    }
    if (mkt.catalogError) {
      noteEl.textContent = mkt.catalogError;
    }
    const entries = mkt.plugins || mkt.entries || [];
    if (!entries.length) {
      listEl.innerHTML = '<div class="meta">No plugins available in the catalog.</div>';
      return;
    }
    listEl.innerHTML = entries.map((p) => {
      const installed = p.installed === true;
      const updateAvail = p.updateAvailable === true;
      let priceText = '';
      if (p.pricing && p.pricing.model && p.pricing.model !== 'free') {
        const cur = p.pricing.currency || '';
        const amt = p.pricing.amount_cents != null ? (p.pricing.amount_cents / 100) : 0;
        const interval = p.pricing.interval || '';
        priceText = escapeHtml(cur + ' ' + amt + (interval ? ' / ' + interval : ''));
      }
      let controlHtml = '';
      if (installed && updateAvail) {
        controlHtml = '<button class="action" data-mkt-action="update" data-id="' + escapeAttr(p.id) + '">Update</button>';
      } else if (installed) {
        controlHtml = '<span class="badge ok" style="margin-top:4px;">Installed</span>';
      } else {
        const isPaid = p.pricing && p.pricing.model && p.pricing.model !== 'free';
        const paidStyle = isPaid ? ' style="opacity:0.7; border-style:dashed;" title="Paid plugin -- requires a license"' : '';
        controlHtml = '<button class="action" data-mkt-action="install" data-id="' + escapeAttr(p.id) + '"' + paidStyle + '>Install</button>';
      }
      const versionLine = p.installedVersion
        ? '<div class="meta" style="margin-top:4px; font-size:12px;">Installed: ' + escapeHtml(p.installedVersion) + (updateAvail ? ' <span class="badge idle" style="margin-left:4px;">update available</span>' : '') + '</div>'
        : '';
      return '<div style="display:flex; align-items:flex-start; gap:12px; padding:12px 16px; background:var(--panel); border:1px solid var(--border); border-radius:8px; margin-bottom:8px;">'
        + '<div style="flex:1; min-width:0;">'
        + '<div style="font-weight:600;">' + escapeHtml(p.name) + (priceText ? ' <span class="meta" style="margin-left:8px;">' + priceText + '</span>' : '') + '</div>'
        + '<div class="meta" style="margin-top:4px;">' + escapeHtml(p.summary || '') + '</div>'
        + versionLine
        + '</div>'
        + '<div style="white-space:nowrap;">' + controlHtml + '</div>'
        + '</div>';
    }).join('');

    listEl.querySelectorAll('[data-mkt-action]').forEach((btn) => {
      btn.onclick = async () => {
        const action = btn.dataset.mktAction;
        const id = btn.dataset.id;
        btn.disabled = true;
        btn.textContent = action === 'update' ? 'Updating...' : 'Installing...';
        try {
          const r = await fetch('/api/plugins/' + action, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id }),
          });
          const body = await r.json().catch(() => ({}));
          if (!r.ok) {
            const errMsg = body.description || body.error || 'Error ' + r.status;
            showToast(errMsg, 'error');
            btn.textContent = action === 'update' ? 'Update' : 'Install';
            btn.disabled = false;
            return;
          }
          showToast(action === 'update' ? 'Plugin updated successfully' : 'Plugin installed successfully', 'success');
          await renderPluginsTab();
        } catch (e) {
          showToast('Could not ' + (action === 'update' ? 'update' : 'install') + ' plugin: ' + e.message, 'error');
          btn.textContent = action === 'update' ? 'Update' : 'Install';
          btn.disabled = false;
        }
      };
    });
}

async function renderPluginsTab() {
  const main = document.getElementById('main');
  let data;
  try {
    data = await fetchJson('/api/plugins');
  } catch (e) {
    main.innerHTML = `<div class="empty">Could not load plugins: ${escapeHtml(e.message)}</div>`;
    return;
  }
  const slotted = plugins => plugins.filter((p) => p.slot);
  const allPlugins = data.plugins || [];
  const rows = buildUnslottedRows(allPlugins);

  // Slotted plugins (e.g. "hardware-tab") are mutually exclusive -- a radio group, not
  // independent checkboxes, since exactly one (or none) actually runs at a time and
  // switching genuinely starts/stops the underlying process (see /api/plugins/select-slot).
  const slotSections = buildSlotSections(slotted(allPlugins));

  main.innerHTML = `
    <h2 style="margin-top:0;">Plugins</h2>
    ${slotSections}
    <div class="meta" style="margin-bottom:16px;">
      Only enabled plugins register their task sources. A change here restarts the pipeline if it is running so an
      in-flight draft for a now-disabled source can't stall. Manifest: <span style="font-family:monospace;">${escapeHtml(data.manifestPath || 'plugins.json')}</span>
    </div>
    <div id="plugins-list">${rows || '<div class="empty">No plugins registered yet -- add one below.</div>'}</div>

    ${buildAddPluginForm()}

    <h3 style="margin-top:24px;">Available plugins</h3>
    <div id="marketplace-note" class="meta" style="margin-bottom:10px;"></div>
    <div id="marketplace-list"><div class="meta">Loading...</div></div>`;

  wireSlotRadios(main);
  wirePluginToggles(main);
  wireRestartButtons(main);
  wireAddPluginForm(main);

  // Marketplace: fetch catalog entries annotated with install status and render
  // Install / Update / Installed controls per entry. 402/403 surface via showToast.
  // Runs after main.innerHTML is written above so #marketplace-list/#marketplace-note exist.
  await renderMarketplace(main);
}

function pipelineFlagBadges(s) {
  const badges = [];
  if (s.directToMain) badges.push('<span class="badge ok" title="Commits straight to main, no review branch">direct-to-main</span>');
  if (s.candidateFulfillment) badges.push('<span class="badge idle" title="Consumes a vetted candidate write-up; grounded in real fetched file content">candidate-fulfillment</span>');
  if (s.hasCandidatesPath) badges.push('<span class="badge idle" title="Can output {&quot;mode&quot;:&quot;split&quot;} when a candidate is too large for one atomic edit, writing sub-candidates back into its own candidates doc">split-capable</span>');
  if (s.emptyApproval) badges.push('<span class="badge idle" title="An empty implement response is a legitimate, deterministically auto-approved outcome for this source">empty-ok</span>');
  if (s.advisoryProse) badges.push('<span class="badge idle" title="Deliverable is a prose verdict, not a diff -- critique is skipped">advisory-prose</span>');
  if (s.hasCustomApply && !s.directToMain) badges.push('<span class="badge idle" title="Has its own registered apply() instead of the generic Group B diff path">custom-apply</span>');
  return badges.join(' ') || '<span class="meta">—</span>';
}
