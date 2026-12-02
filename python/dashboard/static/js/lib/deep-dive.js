// Deep-dive tab: add-bar, project list, detail modal, hotlist toggle.
// Loaded by index.html as a plain <script src>; top-level names become shared
// globals alongside analytics-and-discovery.js and the rest of static/js.

const DEEP_DIVE_ADD_BAR = `
  <div class="capture-row">
    <input id="dd-add-url-input" placeholder="Paste a github.com/org/repo URL to scout it" autocomplete="off">
    <button class="action" id="dd-add-url-btn" title="Add this repo -- it clones/grabs communities on the next worker tick, same as any auto-discovered lead">Add repo</button>
  </div>
`;

function wireDeepDiveAddBar() {
  const input = document.getElementById('dd-add-url-input');
  const btn = document.getElementById('dd-add-url-btn');
  const submit = async () => {
    const url = input.value.trim();
    if (!url) return;
    btn.disabled = true;
    try {
      const res = await fetch('/api/project-search/manual-lead', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.description || res.statusText);
      }
      const result = await res.json();
      input.value = '';
      if (result.alreadyPresent) {
        alert(`${result.name} is already scouted -- it'll clone on its next worker tick if it hasn't already.`);
      }
    } catch (e) {
      alert('Could not add repo: ' + e.message);
    } finally {
      btn.disabled = false;
    }
    if (activeTab === 'deepdive') await renderDeepDiveTab();
  };
  btn.onclick = submit;
  input.onkeydown = (e) => { if (e.key === 'Enter') submit(); };
}

// "Show leads scouted for other projects" -- off by default: the tab lists exactly what THIS project's pipeline works on.
let ddShowAll = false;

function ddStatusLabel(p) {
  if (p.status === 'queued') return '<span class="pill" title="Tagged for this project: the next worker tick clones and graphs it">queued to clone</span>';
  if (p.status === 'other-project') return '<span class="pill" title="Scouted for a different project: this pipeline will not work on it">other project</span>';
  return '';
}

async function renderDeepDiveTab() {
  const projects = await fetchJson('/api/deep-dive/projects' + (ddShowAll ? '?scope=all' : ''));
  const main = document.getElementById('main');
  const showAllToggle = `<label class="muted" style="margin-left:12px"><input type="checkbox" id="dd-show-all" ${ddShowAll ? 'checked' : ''}> also show leads scouted for other projects</label>`;
  const bar = DEEP_DIVE_ADD_BAR.replace('</div>', showAllToggle + '</div>');
  const wireToggle = () => {
    const cb = document.getElementById('dd-show-all');
    if (cb) cb.onchange = () => { ddShowAll = cb.checked; renderDeepDiveTab(); };
  };
  if (projects.length === 0) {
    main.innerHTML = bar + '<div class="empty">No repos scouted for this project yet -- project_search hasn\'t landed a Strong lead tagged for it, or add one above.</div>';
    wireDeepDiveAddBar();
    wireToggle();
    return;
  }
  const rows = projects.map(p => `
    <tr class="clickable ${p.hotlist ? 'top-row' : ''} ${p.status === 'other-project' ? 'muted' : ''}" data-slug="${escapeAttr(p.slug)}" data-status="${escapeAttr(p.status || 'cloned')}">
      <td onclick="event.stopPropagation()"><input type="checkbox" class="hotlist-toggle" data-slug="${escapeAttr(p.slug)}" ${p.hotlist ? 'checked' : ''} ${p.status === 'cloned' ? '' : 'disabled'} title="Move this repo to the top of the research priority list (available once it has been cloned)"></td>
      <td>${escapeHtml(p.slug)} ${ddStatusLabel(p)}</td>
      <td>${p.relevantTo ? escapeHtml(p.relevantTo) : ''}</td>
      <td title="${escapeAttr(p.description || '')}">${escapeHtml(p.reason || '')}</td>
      <td>${p.sourceUrl ? `<a href="${escapeAttr(p.sourceUrl)}" target="_blank" onclick="event.stopPropagation()">${escapeHtml(p.sourceUrl)}</a>` : ''}</td>
      <td>${p.reviewedCount} / ${p.communityCount}</td>
      <td>${p.totalActionItems}</td>
      <td>${p.clonedAt ? new Date(p.clonedAt).toLocaleString() : ''}</td>
    </tr>
  `).join('');
  main.innerHTML = bar + `<div class="table-scroll"><table><thead><tr><th>Hot</th><th>Project</th><th>Scouted for</th><th>Why it matters there</th><th>Source</th><th>Communities Reviewed</th><th>Action Items</th><th>Cloned</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  wireDeepDiveAddBar();
  wireToggle();
  main.querySelectorAll('tr.clickable').forEach(row => {
    // only a cloned lead has communities/analysis to open
    if (row.dataset.status === 'cloned') row.onclick = () => openDeepDiveDetail(row.dataset.slug);
    else row.style.cursor = 'default';
  });
  main.querySelectorAll('.hotlist-toggle').forEach(cb => {
    cb.onclick = (e) => e.stopPropagation();
    cb.onchange = () => toggleHotlist(cb.dataset.slug, cb.checked);
  });
}

async function toggleHotlist(slug, hotlist) {
  try {
    await fetch('/api/deep-dive/projects/' + encodeURIComponent(slug) + '/hotlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hotlist }),
    });
  } catch (e) {
    alert('Could not update hotlist: ' + e.message);
  }
  if (activeTab === 'deepdive') await renderDeepDiveTab();
}

function itemsForCommunity(items, community) {
  return items.filter((it) => (
    community.id != null && it.communityId != null
      ? it.communityId === community.id
      : it.community === community.name
  ));
}

function renderDeepDiveItems(items) {
  if (items.length === 0) return '<div class="empty">No action items for this selection.</div>';
  return items.map((it) => `
    <div class="worker-card">
      <div class="row">
        <span class="id">${escapeHtmlBright(it.title)}</span>
        <span class="badge ${it.rating === 'Use' ? 'ok' : it.rating === 'Adapt' ? 'warn' : 'idle'}">${escapeHtml(it.rating || '')}</span>
      </div>
      <div class="meta">${escapeHtml(it.community || '')}${it.files ? ' · ' + escapeHtml(it.files) : ''}</div>
      <div style="margin-top:8px">${escapeHtml(it.rationale || '')}</div>
    </div>
  `).join('');
}

function renderDeepDiveCommunityRows(detail, selectedIdx, items) {
  const rows = [];
  (detail.communities || []).forEach((c, i) => {
    const hasItems = (c.actionItemCount || 0) > 0;
    rows.push(`
      <tr class="${hasItems ? 'clickable' : ''} ${selectedIdx === i ? 'top-row' : ''}" data-community-idx="${i}">
        <td>${escapeHtml(c.name || '')}</td>
        <td>${c.lastReviewedAt ? new Date(c.lastReviewedAt).toLocaleString() : 'not yet reviewed'}</td>
        <td>${c.actionItemCount ?? '-'}</td>
      </tr>
    `);
    if (selectedIdx === i) {
      const shown = itemsForCommunity(items, { id: i, name: c.name });
      rows.push(`
        <tr>
          <td colspan="3" style="padding:0">
            <div style="padding:12px 4px 16px">
              <div class="field-label" style="margin-top:0">Ideas from "${escapeHtml(c.name)}" <a href="#" id="dd-collapse" style="margin-left:8px;font-weight:normal">(collapse)</a></div>
              ${renderDeepDiveItems(shown)}
            </div>
          </td>
        </tr>
      `);
    }
  });
  return rows.join('');
}

function renderDeepDiveDetailBody(detail, selectedIdx) {
  const items = detail.items || [];
  let html = `<div class="field-label">Communities (${(detail.communities || []).length}) -- click one with action items to see them inline</div>`;
  html += `<table><thead><tr><th>Name</th><th>Reviewed</th><th>Action Items</th></tr></thead><tbody>${renderDeepDiveCommunityRows(detail, selectedIdx, items)}</tbody></table>`;

  if (selectedIdx == null) {
    html += `<div class="field-label">All ideas picked from this repo</div>`;
    html += items.length === 0
      ? '<div class="empty">Nothing written up yet -- no community from this repo has cleared review.</div>'
      : renderDeepDiveItems(items);
  }
  return html;
}

function wireDeepDiveDetailHandlers(slug, selectedIdx) {
  document.querySelectorAll('#modal-content tr.clickable[data-community-idx]').forEach((row) => {
    const idx = Number(row.dataset.communityIdx);
    // Clicking the already-expanded row collapses it back rather than re-expanding it.
    row.onclick = () => openDeepDiveDetail(slug, idx === selectedIdx ? null : idx);
  });
  const collapse = document.getElementById('dd-collapse');
  if (collapse) collapse.onclick = (e) => { e.preventDefault(); openDeepDiveDetail(slug, null); };
}

async function openDeepDiveDetail(slug, selectedIdx = null) {
  const backdrop = document.getElementById('modal-backdrop');
  const content = document.getElementById('modal-content');

  // Re-opening the same project (selecting a different community) reuses the cached
  // fetch instead of re-fetching -- the underlying data can't have changed within one
  // modal session, and re-fetch would also flicker the "which row is highlighted" state.
  const detail = (deepDiveDetailCache && deepDiveDetailCache.slug === slug)
    ? deepDiveDetailCache
    : await fetchJson('/api/deep-dive/projects/' + encodeURIComponent(slug));
  deepDiveDetailCache = detail;

  let html = `<button class="close" onclick="closeDetail()">&times;</button><h2>${escapeHtml(detail.slug)}</h2>`;
  if (detail.sourceUrl) html += `<div><a href="${escapeAttr(detail.sourceUrl)}" target="_blank">${escapeHtml(detail.sourceUrl)}</a></div>`;
  html += renderDeepDiveDetailBody(detail, selectedIdx);

  content.innerHTML = html;
  backdrop.classList.add('open');
  wireDeepDiveDetailHandlers(slug, selectedIdx);
}

if (typeof module !== 'undefined' && module.exports) module.exports = { DEEP_DIVE_ADD_BAR, wireDeepDiveAddBar, ddShowAll, ddStatusLabel, renderDeepDiveTab, toggleHotlist, itemsForCommunity, renderDeepDiveItems, renderDeepDiveCommunityRows, renderDeepDiveDetailBody, wireDeepDiveDetailHandlers, openDeepDiveDetail };
