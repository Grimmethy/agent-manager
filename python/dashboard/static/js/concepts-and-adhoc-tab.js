function conceptsAdhocDefaultDeps() {
  return {
    get escapeHtml() { return escapeHtml; },
    get escapeHtmlBright() { return escapeHtmlBright; },
    get escapeAttr() { return escapeAttr; },
    get renderReportMarkdown() { return renderReportMarkdown; },
    get adhocStateBadgeClass() { return adhocStateBadgeClass; },
    get adhocStateLabel() { return adhocStateLabel; },
    get openTaskAnywhere() { return openTaskAnywhere; },
    get CONCEPT_STABLE_STATUSES() { return CONCEPT_STABLE_STATUSES; }
  };
}

function renderAdhocTasksTable(main, tasks, deps, opts = {}) {
  const { project, projectErrors, hiddenMessage } = opts;
  const activeProject = project || '';
  const rows = tasks.map(t => {
    const isAwaitingConfirm = t.state === 'awaiting-confirm';
    const rowClass = isAwaitingConfirm ? 'clickable adhoc-awaiting-confirm-row' : 'clickable';
    const badgeClass = deps.adhocStateBadgeClass(t.state);
    const when = t.createdAt ? new Date(t.createdAt).toLocaleString() : '';
    const excerptHtml = t.excerpt ? `<div class="meta">${deps.escapeHtml(t.excerpt)}</div>` : '';
    // dependsOn (2026-08-22): each entry's `satisfied` mirrors task-sources.js's own
    // isDependencySatisfied() -- merged, not just done -- so this reads the same
    // "actually unblocked" answer the claim logic itself uses, not a looser guess.
    const dependsHtml = (t.dependsOn && t.dependsOn.length)
      ? `<div class="meta" style="color:var(--warn)">⏳ depends on: ${t.dependsOn.map((d) => `${deps.escapeHtml(d.id)}${d.satisfied ? ' (merged)' : ' (not yet merged)'}`).join(', ')}</div>`
      : '';
    const projectCell = `<td>${deps.escapeHtml(t.project || '—')}</td>`;
    const repoName = t.repo || 'unknown';
    const repoCell = `<td><span class="chip">${deps.escapeHtml(repoName)}</span></td>`;
    const isOwnProject = !activeProject || t.project === activeProject;
    const actionCell = isOwnProject
      ? `<td><button data-adhoc-action="${deps.escapeAttr(t.id)}" data-action="view">View</button> <span class="adhoc-reject-cell"><button class="secondary" data-action="archive" data-adhoc-reject="${deps.escapeAttr(t.id)}">Reject</button></span></td>`
      : `<td><button class="is-disabled" disabled>switch project to act</button></td>`;
    return `<tr class="${rowClass}" data-id="${deps.escapeAttr(t.id)}">
      ${projectCell}${repoCell}<td>${deps.escapeHtmlBright(t.title)}${excerptHtml}${dependsHtml}${typeof principlesCardHtml === 'function' ? principlesCardHtml(t) : ''}</td>
      <td><span class="badge ${badgeClass}">${deps.escapeHtml(deps.adhocStateLabel(t.state))}</span>${isAwaitingConfirm ? ' <strong>-- needs your review</strong>' : ''}</td>
      <td>${deps.escapeHtml(when)}</td>${actionCell}
    </tr>`;
  }).join('');
  const footer = `<div class="meta" style="padding:12px 4px">Showing ${tasks.length} adhoc task${tasks.length === 1 ? '' : 's'}.</div>`;
  const hiddenChip = hiddenMessage
    ? `<span class="chip-warn hidden-chip" style="white-space:break-spaces;max-width:375px;display:inline-block">Hidden: ${deps.escapeHtml(hiddenMessage)}</span>`
    : '';
  const failedCount = (projectErrors || []).length;
  const failedChips = failedCount > 0
    ? `<span class="chip-warn" style="white-space:break-spaces;max-width:375px;display:inline-block">${deps.escapeHtml(`${failedCount} projects failed to load`)}</span>`
    : '';
  const banner = (hiddenChip || failedChips)
    ? `<div class="meta" style="padding:4px 4px">${hiddenChip}${failedChips}</div>`
    : '';
  main.innerHTML = `<table><thead><tr><th>Project</th><th>Repo</th><th>Title</th><th>State</th><th>Created</th><th>Action</th></tr></thead><tbody>${rows}</tbody></table>${banner}${footer}`;
  main.querySelectorAll('tr.clickable').forEach(row => {
    row.onclick = () => deps.openTaskAnywhere(row.dataset.id);
  });
  wireAdhocRejectButtons(main, tasks);
}

// Reject on an own-project adhoc row: the first tap swaps in the shared reason box (rejectBoxHtml, queue-tab.js).
// Send confirms and archives through postTaskAction('adhoc', id, 'archive'); Cancel puts the Reject button back.
// A task with dependents gets a warning in the confirm text only -- it never blocks the archive.
function wireAdhocRejectButtons(main, tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  main.querySelectorAll('[data-adhoc-reject]').forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const id = btn.dataset.adhocReject;
      const cell = btn.closest('.adhoc-reject-cell');
      if (!cell || typeof rejectBoxHtml !== 'function') return;
      cell.innerHTML = rejectBoxHtml(id);
      cell.querySelector('.reject-box').onclick = (e) => e.stopPropagation();
      cell.querySelector('.reject-cancel-btn').onclick = (e) => {
        e.stopPropagation();
        cell.innerHTML = `<button class="secondary" data-action="archive" data-adhoc-reject="${escapeAttr(id)}">Reject</button>`;
        wireAdhocRejectButtons(main, tasks);
      };
      cell.querySelector('.reject-send-btn').onclick = (e) => {
        e.stopPropagation();
        const t = byId.get(id) || {};
        const reason = cell.querySelector('.reject-reason').value;
        const dependents = Array.isArray(t.dependents) ? t.dependents : [];
        let msg = `Reject adhoc task '${id}'? It will be archived to queue/done/_archived_no_action.`;
        if (dependents.length) {
          const shown = dependents.slice(0, 3).join(', ') + (dependents.length > 3 ? ` and ${dependents.length - 3} more` : '');
          msg += `\n\n${dependents.length} task(s) wait on '${id}' and keep waiting: ${shown}.`;
        }
        postTaskAction('adhoc', id, 'archive', msg, rejectBody(reason), t.project);
      };
    };
  });
}

async function renderAdhocTasksTab() {
  const main = document.getElementById('main');
  const isStale = renderStaleCheck();
  // Pick the active project: prefer the tab's own selector (data-adhoc-project),
  // fall back to the page's active-project selector (data-active-project), then
  // leave empty so the fetch is unfiltered.
  const selector = main.querySelector('[data-adhoc-project]')
    || document.querySelector('[data-active-project]');
  const activeProject = selector ? (selector.value || '') : '';
  const fetchUrl = activeProject
    ? `/api/adhoc-tasks?project=${encodeURIComponent(activeProject)}`
    : '/api/adhoc-tasks';
  let body;
  try {
    body = await fetchJson(fetchUrl);
  } catch (e) {
    if (isStale()) return;
    main.innerHTML = `<div class="empty">Error loading adhoc tasks: ${e.message}</div>`;
    return;
  }
  if (isStale()) return;
  const tasks = body.tasks || [];
  if (tasks.length === 0) {
    main.innerHTML = '<div class="empty">No adhoc tasks right now.</div>';
    return;
  }
  renderAdhocTasksTable(main, tasks, conceptsAdhocDefaultDeps(), {
    project: activeProject,
    projectErrors: body.projectErrors || [],
    hiddenMessage: buildHiddenMessage(body.filteredOut),
  });
}

function buildHiddenMessage(filteredOut) {
  if (!filteredOut || !filteredOut.items || filteredOut.items.length === 0) return '';
  const ids = filteredOut.items.map((r) => {
    if (r && r.id) return r.id;
    if (r && r.project) return `${r.project}:${r.id || ''}`;
    return String(r || '');
  }).join(', ');
  const count = filteredOut.count || filteredOut.items.length;
  return `${count}: ${ids}`;
}

// Per-concept special panels, keyed by concept ID. Concepts not listed here get no special panel.
const CONCEPT_CARD_CONFIG = {
  'concept-ghost-in-the-machine-0dbeea': { ghostTelemetry: true },
  'concept-adhoc-task-lifecycle-64935e': { lifecycleFlow: true },
};

// User-readable names for the CONCEPT_CARD_CONFIG flags, used in the missing-panel notice.
const CONFIGURED_PANEL_NAMES = {
  ghostTelemetry: 'Ghost telemetry',
  lifecycleFlow: 'Adhoc task lifecycle flow',
};

// Pure: returns the CONCEPT_CARD_CONFIG keys that have no matching loaded concept ID.
function findMissingConfiguredConcepts(configMap, concepts) {
  const loadedIds = new Set((concepts || []).map((c) => c.id));
  return Object.keys(configMap).filter((id) => !loadedIds.has(id));
}

// Visible banner naming each missing concept and the panel it would have shown.
function renderMissingPanelsBanner(missingIds, configMap, deps = conceptsAdhocDefaultDeps()) {
  if (!missingIds.length) return '';
  const items = missingIds.map((id) => {
    const flags = Object.keys(configMap[id] || {}).filter((k) => configMap[id][k]);
    const label = flags.length ? flags.map((k) => CONFIGURED_PANEL_NAMES[k] || k).join(', ') : 'special';
    return `<li><strong>${deps.escapeHtml(label)}</strong> panel unavailable: concept <code>${deps.escapeHtml(id)}</code> was not found</li>`;
  }).join('');
  return `<div class="missing-panels-notice" role="alert" style="border:1px solid var(--warn);border-radius:4px;padding:8px 12px;margin-bottom:12px;color:var(--warn)"><strong>Some concept panels are missing</strong><ul style="margin:4px 0 0 18px">${items}</ul></div>`;
}

function renderConceptCard(concept, deps = conceptsAdhocDefaultDeps()) {
  const cardConfig = CONCEPT_CARD_CONFIG[concept.id] || {};
  const isStable = deps.CONCEPT_STABLE_STATUSES.has(concept.status);
  const statusBadge = `<span class="badge ${isStable ? 'ok' : 'idle'}">${deps.escapeHtml(concept.status || 'open')}</span>`;
  const researchChip = concept.researchForkCount > 0
    ? `<span title="Last researched ${concept.lastResearchedAt ? deps.escapeAttr(new Date(concept.lastResearchedAt).toLocaleString()) : 'unknown'}" class="chip">🔬 researched ${concept.researchForkCount}×</span>`
    : '';
  const scratch = concept.builtFromScratchCount || 0;
  const adapted = concept.adaptedFromResourceCount || 0;
  const buildChip = (scratch + adapted) > 0
    ? `<span title="Self-reported by the implementing model when it finishes concept-tagged work -- NOT verified against real diffs, treat as a rough signal only" class="chip chip-warn">🔨 ${scratch} scratch / 🔗 ${adapted} adapted (unverified)</span>`
    : '';
  // linkedTaskCount (2026-09-06): a deterministic backfill match (a done task's own
  // title/rawText literally named this concept) -- see src/concept-tally-backfill.js.
  // Kept visually distinct from buildChip above: this is a real, verified signal (an
  // exact phrase match), not a self-report, so it earns a plain accent tone instead of
  // the warn-colored "unverified" styling.
  const linkedChip = concept.linkedTaskCount > 0
    ? `<span title="Done tasks whose own title or text named this concept by name -- a deterministic match, not self-reported" class="chip chip-accent">📎 ${concept.linkedTaskCount} linked task${concept.linkedTaskCount === 1 ? '' : 's'}</span>`
    : '';
  const shelveNote = concept.status === 'shelved'
    ? `<div class="row meta" style="margin-top:4px"><span>⏸ Shelved: ${deps.escapeHtml(concept.shelvedReason || '')}${concept.revisitCondition ? ` — revisit when: ${deps.escapeHtml(concept.revisitCondition)}` : ''}</span></div>`
    : '';
  const lifecycleButtons = isStable
    ? `<button class="secondary" data-reopen-concept="${deps.escapeAttr(concept.id)}">Reopen</button>`
    : `<button class="secondary" data-shelve-concept="${deps.escapeAttr(concept.id)}">Shelve</button>
       <button class="secondary" data-ship-concept="${deps.escapeAttr(concept.id)}">Ship</button>`;
  // 2026-09-08, Grimmethy: "the concept entry isn't very readable, we need proper
  // paragraphs and line breaks in all concept entries" -- every concept's description now
  // renders through renderReportMarkdown() (analytics-and-discovery.js, already loaded on
  // this page for the unrelated Reports tab: #/## headers, - lists, **bold**, blank-line
  // paragraphs), not just kind:'reference' docs. A plain narrative description with no
  // markdown syntax at all just becomes normal wrapped <p> paragraphs -- strictly more
  // readable than the old single-line escaped <span> every concept used to get, never less.
  const descriptionHtml = `<div class="row meta" style="display:block">${deps.renderReportMarkdown(concept.description || '')}</div>`;
  // Ghost-in-the-Machine's own audit surface (2026-09-09): hand-fixes (a person/agent
  // clicked Requeue) vs. mechanism recoveries (a watchdog sweep, no one in the loop),
  // plus the count of failure classes that currently have NO deterministic recovery
  // (Part B's ghost-debt register). Lazily hydrated in renderConceptsTab.
  const ghostPanel = cardConfig.ghostTelemetry
    ? `<div class="ghost-telemetry meta" data-ghost-telemetry-for="${deps.escapeAttr(concept.id)}" style="margin-top:6px">Loading requeue telemetry…</div>`
    : '';
  // Adhoc Task Lifecycle (2026-09-27, brain-dump bd-1790466365924): same hardcoded-id
  // special-case shape as ghostPanel above, for a real, static flow chart -- plain
  // HTML/CSS boxes and arrows, no charting library (confirmed during orient: pyvis/
  // visualize_assets is wired to a different feature's own data and would be real
  // overkill for 8 nodes that never change). Each box names the real function that
  // performs that stage and the real field(s) it persists, so this stays accurate as
  // long as it's kept in sync by hand alongside those functions -- it is not generated
  // from the source, just written to match it at the time this was authored.
  const LIFECYCLE_STAGES = [
    { label: 'pending / adhoc', detail: 'queue-adhoc-task.js: queueAdhocTask()' },
    { label: 'drafting / orient', detail: 'orient-pass.js: runOrientPass() → orientNotes, oriented' },
    { label: 'drafting / plan', detail: 'local-draft.js: runPlanPass() → planResponse, acceptanceCriteria' },
    { label: 'drafting / implement', detail: 'agentic write pass → rawDiff, implementResponse, acceptanceResults' },
    { label: 'review', detail: 'review-task.js: reviewTask() → status: approved | blocked' },
    { label: 'approved', detail: 'queue/approved/ — awaiting apply' },
    { label: 'applying', detail: 'apply-task.js: applyTask() → real branch/commit' },
    { label: 'done / blocked', detail: 'status: done (mergedAt set) or blocked (blockedReason set)' },
  ];
  const lifecyclePanel = cardConfig.lifecycleFlow
    ? `<div class="meta" style="margin-top:8px;display:flex;flex-wrap:wrap;align-items:center;gap:4px">
        ${LIFECYCLE_STAGES.map((s, i) => `
          <span style="display:inline-block;border:1px solid var(--muted);border-radius:4px;padding:4px 8px;font-size:12px;line-height:1.3">
            <strong>${deps.escapeHtml(s.label)}</strong><br>${deps.escapeHtml(s.detail)}
          </span>
          ${i < LIFECYCLE_STAGES.length - 1 ? '<span style="color:var(--muted)">→</span>' : ''}
        `).join('')}
      </div>`
    : '';
  return `
    <div class="bd-entry" data-concept-id="${deps.escapeAttr(concept.id)}">
      <div class="row">
        <span class="text"><strong>${deps.escapeHtml(concept.name)}</strong>${researchChip}${buildChip}${linkedChip}</span>
        ${statusBadge}
      </div>
      ${descriptionHtml}
      ${ghostPanel}
      ${lifecyclePanel}
      ${shelveNote}
      <div class="row" style="margin-top:8px">
        <span></span>
        <span>
          <button class="secondary" data-send-concept-to-chat="${deps.escapeAttr(concept.id)}" title="Send this concept's title and body to the System Chat panel as a message -- no AI call, works even while the local model is busy">Send to Chat</button>
          <button class="secondary" data-view-timeline="${deps.escapeAttr(concept.id)}">View timeline</button>
          ${lifecycleButtons}
        </span>
      </div>
      <div class="concept-shelve-form" data-shelve-form-for="${deps.escapeAttr(concept.id)}" hidden></div>
      <div class="concept-timeline" data-timeline-for="${deps.escapeAttr(concept.id)}" hidden></div>
    </div>
  `;
}

function renderGhostSparkline(series) {
  const pts = (series || []).filter((d) => d && d.at);
  if (pts.length < 2) return '';
  const W = 160, H = 32, max = Math.max(1, ...pts.flatMap((d) => [d.handFixes || 0, d.mechanismRecoveries || 0]));
  const x = (i) => (i / (pts.length - 1)) * W;
  const y = (v) => H - (v / max) * H;
  const line = (key) => pts.map((d, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(d[key] || 0).toFixed(1)}`).join(' ');
  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" style="vertical-align:middle;margin-left:8px" aria-hidden="true">
    <path d="${line('mechanismRecoveries')}" fill="none" stroke="var(--accent)" stroke-width="1.5"/>
    <path d="${line('handFixes')}" fill="none" stroke="var(--warn)" stroke-width="1.5"/>
  </svg>`;
}

function renderGhostTelemetry(t, deps = conceptsAdhocDefaultDeps()) {
  if (!t) return '<span style="color:var(--warn)">requeue telemetry unavailable</span>';
  const hand = t.handFixes || 0, mech = t.mechanismRecoveries || 0;
  const debt = t.openDebt || 0;
  const debtBit = debt > 0
    ? ` · <span style="color:var(--warn)" title="Failure classes with no deterministic recovery -- see the timeline below (ghost-debt findings)">🕳 ${debt} open ghost-debt</span>`
    : '';
  return `<span title="operator-manual + agent-session requeues"><span style="color:var(--warn)">🫥 ${hand}</span> hand-fix${hand === 1 ? '' : 'es'}</span>`
    + ` · <span title="watchdog-sweep requeues, no human in the loop"><span style="color:var(--accent)">⚙ ${mech}</span> mechanism recover${mech === 1 ? 'y' : 'ies'}</span>`
    + ` <span class="meta">(${deps.escapeHtml(t.window || '30d')})</span>${debtBit}${renderGhostSparkline(t.series)}`;
}

function renderConceptTimelineRows({ rows, truncated }, deps = conceptsAdhocDefaultDeps()) {
  const truncatedNote = truncated
    ? '<div class="meta" style="color:var(--warn)">⚠ Task history scan hit its time budget -- older completed tasks may be missing from this list (research findings above are always complete).</div>'
    : '';
  if (!rows.length) return truncatedNote + '<div class="meta">No research findings or tasks tied to this concept yet.</div>';
  return truncatedNote + '<ul class="concept-timeline-list">' + rows.map((r) => {
    const when = r.at ? new Date(r.at).toLocaleString() : 'unknown time';
    const icon = r.kind === 'research-finding' ? '🔬' : '🛠';
    return `<li>${icon} <span class="meta">${deps.escapeHtml(when)}</span> — ${deps.escapeHtml(r.summary || r.ref)}</li>`;
  }).join('') + '</ul>';
}

async function renderConceptsTab() {
  const main = document.getElementById('main');
  const deps = conceptsAdhocDefaultDeps();
  let concepts;
  try {
    concepts = await fetchJson('/api/concepts');
  } catch (e) {
    main.innerHTML = `<div class="empty">Error loading concepts: ${e.message}</div>`;
    return;
  }
  const newConceptForm = `
    <div class="row" style="margin-bottom:12px">
      <input type="text" id="concept-new-name" placeholder="Concept name (e.g. dependency-ordering)" style="flex:1">
      <input type="text" id="concept-new-description" placeholder="Short description (optional)" style="flex:2">
      <button id="concept-new-submit">+ New Concept</button>
    </div>
  `;
  const list = concepts.length
    ? concepts.map(c => renderConceptCard(c, deps)).join('')
    : '<div class="empty">No concepts tracked yet -- add one above, or one will appear the first time a research fork runs on a new topic.</div>';
  const missingPanels = findMissingConfiguredConcepts(CONCEPT_CARD_CONFIG, concepts);
  if (missingPanels.length) console.warn('Concept panels missing from /api/concepts:', missingPanels);
  main.innerHTML = renderMissingPanelsBanner(missingPanels, CONCEPT_CARD_CONFIG, deps) + newConceptForm + list;

  document.getElementById('concept-new-submit').onclick = async () => {
    const name = document.getElementById('concept-new-name').value.trim();
    const description = document.getElementById('concept-new-description').value.trim();
    if (!name) return;
    await fetch('/api/concepts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, description }),
    });
    renderConceptsTab();
  };

  main.querySelectorAll('[data-ghost-telemetry-for]').forEach(async (el) => {
    try {
      const t = await fetchJson(`/api/concepts/${encodeURIComponent(el.dataset.ghostTelemetryFor)}/ghost-telemetry`);
      el.innerHTML = renderGhostTelemetry(t, deps);
    } catch (e) {
      el.innerHTML = '<span style="color:var(--warn)">requeue telemetry unavailable</span>';
    }
  });

  main.querySelectorAll('[data-view-timeline]').forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.viewTimeline;
      const panel = main.querySelector(`[data-timeline-for="${CSS.escape(id)}"]`);
      if (!panel.hidden) { panel.hidden = true; return; }
      panel.innerHTML = '<div class="meta">Loading…</div>';
      panel.hidden = false;
      try {
        const rows = await fetchJson(`/api/concepts/${encodeURIComponent(id)}/timeline`);
        panel.innerHTML = renderConceptTimelineRows(rows, deps);
      } catch (e) {
        panel.innerHTML = `<div class="empty">Error loading timeline: ${e.message}</div>`;
      }
    };
  });

  // Shelve/Reopen/Ship (2026-09-06): shelving needs a real reason (and an optional
  // revisit condition), so it opens an inline form -- same lightweight pattern as the
  // "+ New Concept" form above -- rather than a bare confirm(), since "why" is the whole
  // point of the field (see src/concepts.js's shelveConcept: it refuses without one).
  main.querySelectorAll('[data-shelve-concept]').forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.shelveConcept;
      const form = main.querySelector(`[data-shelve-form-for="${CSS.escape(id)}"]`);
      if (!form.hidden) { form.hidden = true; return; }
      form.hidden = false;
      form.innerHTML = `
        <div class="row" style="margin-top:6px;gap:6px">
          <input type="text" placeholder="Why are you shelving this? (required)" class="concept-shelve-reason" style="flex:1">
          <input type="text" placeholder="Revisit when... (optional)" class="concept-shelve-revisit" style="flex:1">
          <button data-shelve-confirm="${deps.escapeAttr(id)}">Confirm shelve</button>
        </div>
      `;
      form.querySelector('[data-shelve-confirm]').onclick = async () => {
        const reason = form.querySelector('.concept-shelve-reason').value.trim();
        if (!reason) return;
        const revisitCondition = form.querySelector('.concept-shelve-revisit').value.trim() || null;
        await fetch(`/api/concepts/${encodeURIComponent(id)}/shelve`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason, revisitCondition }),
        });
        renderConceptsTab();
      };
    };
  });
  main.querySelectorAll('[data-ship-concept]').forEach((btn) => {
    btn.onclick = async () => {
      await fetch(`/api/concepts/${encodeURIComponent(btn.dataset.shipConcept)}/ship`, { method: 'POST' });
      renderConceptsTab();
    };
  });
  main.querySelectorAll('[data-reopen-concept]').forEach((btn) => {
    btn.onclick = async () => {
      await fetch(`/api/concepts/${encodeURIComponent(btn.dataset.reopenConcept)}/reopen`, { method: 'POST' });
      renderConceptsTab();
    };
  });

  // "Send to Chat": dumps this concept's name + description into the System Chat panel
  // as a user message (via sendTextToChat -> POST /api/chat/inject, no model call) so a
  // follow-up can be had about it. Same pattern as task-detail-modal.js's Send to Chat:
  // wired here (not inlined in an onclick) so the payload isn't quote-escaping trouble,
  // and hard-capped at <=200 chars before sendTextToChat.
  main.querySelectorAll('[data-send-concept-to-chat]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        const concept = concepts.find((c) => c.id === btn.dataset.sendConceptToChat);
        if (!concept) { showToast('Could not send to chat: that concept is no longer in the list.'); return; }
        const parts = [`# ${concept.name}`];
        if (concept.description) parts.push(concept.description);
        let text = parts.join('\n\n');
        if (text.length > 200) text = text.slice(0, 199) + '…'; // hard cap: sendTextToChat must never receive >200 chars
        await sendTextToChat(text); // POSTs { text } to /api/chat/inject, no model call
        showToast('Sent to chat', 'info');
      } catch (e) {
        showToast('Could not send to chat: ' + e.message);
      } finally {
        btn.disabled = false;
      }
    };
  });
}

// Mirrors core-ui.js's own precedent (line 1870, "the FIRST test coverage this file has
// ever had") -- a no-op guard when loaded as a plain browser <script> (module is not
// defined there), real in Node so renderConceptCard's pure string output is testable in
// isolation.
if (typeof module !== 'undefined') module.exports = { renderConceptCard, renderAdhocTasksTable, conceptsAdhocDefaultDeps, renderGhostTelemetry, renderConceptTimelineRows };
