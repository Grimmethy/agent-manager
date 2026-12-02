// Deep-dive tab code (add-bar, project list, detail modal, hotlist toggle) moved
// to lib/deep-dive.js (HUB0140 1/4). Loaded as a plain <script src>; top-level
// names are shared globals alongside this file, so callers below work unchanged.

// 2026-09-08, Grimmethy ("too many line breaks, just break between paragraphs headers and
// bullets"): a hand-authored concept description hard-wraps one logical paragraph across
// several source lines (~80-100 chars each) -- this used to treat every non-blank line as
// its own <p>, so a single paragraph rendered as a stack of tiny ones instead of flowing
// text. Standard markdown paragraph semantics instead: consecutive plain-text lines
// accumulate into ONE paragraph (joined with a space, not a break), and a paragraph only
// closes on a blank line, a header, or a list item. Machine-generated report content
// (system-report.js's renderMarkdown) already pushes one fact/sentence per array entry
// with no internal hard-wrapping, so this is a no-op there -- purely additive for the
// concept-description case this was actually reported against.
function renderReportMarkdown(md) {
  // Long-word brightness rule (core-ui.js's escapeHtmlBright/markLongWords/
  // unmarkToBrightSpans): mark BEFORE escaping so sentinels survive every other
  // transform in this function untouched, unmark as the LAST step below.
  const lines = escapeHtml(markLongWords(md)).split('\n');
  let html = '';
  let inList = false;
  let para = null;
  let li = null; // accumulates one list item's text, including hard-wrapped continuation lines
  const closeLi = () => { if (li !== null) { html += `<li>${li}</li>`; li = null; } };
  const closeList = () => { closeLi(); if (inList) { html += '</ul>'; inList = false; } };
  const closePara = () => { if (para !== null) { html += `<p>${para}</p>`; para = null; } };
  const inline = (s) => s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  for (const line of lines) {
    if (line.startsWith('## ')) { closePara(); closeList(); html += `<h3>${inline(line.slice(3))}</h3>`; }
    else if (line.startsWith('# ')) { closePara(); closeList(); html += `<h2>${inline(line.slice(2))}</h2>`; }
    else if (line.startsWith('- ')) { closePara(); closeLi(); if (!inList) { html += '<ul>'; inList = true; } li = inline(line.slice(2)); }
    else if (line.trim() === '') { closePara(); closeList(); }
    // A hard-wrapped continuation line of the CURRENT list item (e.g. a source line
    // starting with leading spaces right after a `- ` line) stays part of that bullet,
    // not a new paragraph -- same "only break between paragraphs, headers, and bullets"
    // rule this whole function exists to enforce.
    else if (inList && li !== null) { li = `${li} ${inline(line.trim())}`; }
    else { closeList(); para = para === null ? inline(line) : `${para} ${inline(line)}`; }
  }
  closePara();
  closeList();
  return unmarkToBrightSpans(html);
}

async function openReportDetail(period, filename) {
  const backdrop = document.getElementById('modal-backdrop');
  const content = document.getElementById('modal-content');
  let report;
  try {
    report = await fetchJson(`/api/reports/${encodeURIComponent(period)}/${encodeURIComponent(filename)}`);
  } catch (e) {
    content.innerHTML = `<button class="close" onclick="closeDetail()">&times;</button><div class="empty">Error loading report: ${escapeHtml(e.message)}</div>`;
    backdrop.classList.add('open');
    return;
  }
  content.innerHTML = `<button class="close" onclick="closeDetail()">&times;</button>${renderReportMarkdown(report.content)}`;
  backdrop.classList.add('open');
}

// Reports tab paging state: reportsListTotal is the server's count of the filtered set
// (before slicing); reportsListOffset is the offset of the last page loaded.
let reportsListTotal = 0;
let reportsListOffset = 0;

async function renderReportsTab() {
  const periodParam = reportsPeriodFilter === 'all' ? '' : reportsPeriodFilter;
  try {
    const page = await fetchJson(buildListUrl(24, 0, periodParam));
    reportsListCache = appendPage([], page.reports);
    reportsListTotal = page.total;
    reportsListOffset = 0;
  } catch (e) {
    document.getElementById('main').innerHTML = `<div class="empty">Error loading reports: ${escapeHtml(e.message)}</div>`;
    return;
  }
  renderReportsView();
}

// Renders the Reports tab from reportsListCache without refetching.
function renderReportsView() {
  const main = document.getElementById('main');

  const filterBar = `
    <div class="row" style="margin-bottom:12px">
      ${['all', 'hourly', 'daily', 'weekly'].map(p => `<button class="${reportsPeriodFilter === p ? 'active' : ''}" data-report-filter="${p}">${p[0].toUpperCase()}${p.slice(1)}</button>`).join('')}
    </div>`;

  // The period filter is applied server-side (buildListUrl's period param), so the cache is already filtered.
  const visible = reportsListCache;

  if (visible.length === 0) {
    main.innerHTML = filterBar + '<div class="empty">No reports generated yet -- the pipeline files an hourly report as soon as the first hour elapses since it started tracking.</div>';
  } else {
    const rows = visible.map(r => `
      <tr class="clickable" data-open-report-period="${escapeAttr(r.period)}" data-open-report-filename="${escapeAttr(r.filename)}">
        <td><span class="badge">${escapeHtml(r.period)}</span></td>
        <td>${escapeHtml(r.filename)}</td>
        <td>${fmtAge((Date.now() - new Date(r.generatedAt).getTime()) / 1000)} ago</td>
      </tr>`).join('');
    const more = hasMore(reportsListCache.length, reportsListTotal)
      ? '<div style="margin:12px 0"><button class="secondary" id="reports-load-more">Load more</button></div>'
      : '';
    main.innerHTML = filterBar + `<table><thead><tr><th>Period</th><th>Report</th><th>Generated</th></tr></thead><tbody>${rows}</tbody></table>` + more;
  }

  main.querySelectorAll('[data-report-filter]').forEach((btn) => {
    btn.onclick = () => { reportsPeriodFilter = btn.dataset.reportFilter; renderReportsTab(); };
  });
  main.querySelectorAll('[data-open-report-period]').forEach((row) => {
    row.onclick = () => openReportDetail(row.dataset.openReportPeriod, row.dataset.openReportFilename);
  });
  const loadMoreBtn = document.getElementById('reports-load-more');
  if (loadMoreBtn) loadMoreBtn.onclick = async () => {
    loadMoreBtn.disabled = true;
    try {
      const next = nextOffset(reportsListOffset, 24);
      const page = await fetchJson(buildListUrl(24, next, reportsPeriodFilter === 'all' ? '' : reportsPeriodFilter));
      reportsListCache = appendPage(reportsListCache, page.reports);
      reportsListTotal = page.total;
      reportsListOffset = next;
      renderReportsView();
    } catch (e) {
      loadMoreBtn.disabled = false;
      showToast('Could not load more reports: ' + e.message);
    }
  };
}

async function renderTokenfoldTab() {
  const main = document.getElementById('main');
  const data = await fetchJson('/api/tokenfold/stats');
  const openBtn = (port) => `<button onclick="window.open('http://' + location.hostname + ':${port}/tokenfold/dashboard', '_blank')">Open full TokenFold dashboard ↗</button>`;
  if (!data.available) {
    main.innerHTML = `<div class="empty">TokenFold proxy is not running on port ${escapeHtml(String(data.port))} -- it starts automatically with scripts/launch.sh when a tokenfold checkout is installed next to this repo (set AGENT_MANAGER_TOKENFOLD=false to turn that off).</div>`;
    return;
  }
  const s = data.stats || {};
  const modelRows = (s.by_model || []).map(m => `
    <tr><td>${escapeHtml(m.model || '')}</td><td>${(m.n ?? 0).toLocaleString()}</td>
    <td>${(m.saved ?? 0).toLocaleString()}</td><td>${m.avg_pct ?? 0}%</td></tr>`).join('');
  main.innerHTML = `
    <div class="row" style="margin-bottom:12px">${openBtn(escapeAttr(String(data.port)))}</div>
    <div style="font-size:2rem;font-weight:700">${(s.saved ?? 0).toLocaleString()} tokens saved${s.reduction_pct != null ? ` (${s.reduction_pct}%)` : ''}</div>
    <div class="meta" style="margin:6px 0 16px">${(s.n ?? 0).toLocaleString()} requests · original ${(s.orig ?? 0).toLocaleString()} → encoded ${(s.enc ?? 0).toLocaleString()} tokens${s.avg_latency != null ? ` · avg encode ${Number(s.avg_latency).toFixed(1)} ms` : ''}${s.fallback_pct != null ? ` · fallback rate ${Number(s.fallback_pct).toFixed(1)}%` : ''}</div>
    ${modelRows ? `<table><thead><tr><th>Model</th><th>Requests</th><th>Tokens saved</th><th>Avg %</th></tr></thead><tbody>${modelRows}</tbody></table>` : '<div class="empty">No model calls have gone through the proxy yet -- numbers appear as soon as the pipeline makes its first call.</div>'}`;
}

async function renderPromptForgeTab() {
  const main = document.getElementById('main');
  let url = 'http://' + location.hostname + ':7430/';
  try {
    const cfg = await fetchJson('/api/promptforge/config');
    if (cfg && cfg.url) url = cfg.url.replace('localhost', location.hostname);
  } catch (e) { /* fall back to the default host:7430 */ }
  const existing = main.querySelector('iframe.promptforge-frame');
  if (existing) {
    if (existing.getAttribute('src') !== url) existing.setAttribute('src', url);
    return;
  }
  main.innerHTML = `<iframe class="viz promptforge-frame" src="${escapeAttr(url)}" style="width:100%;height:calc(100vh - 120px);border:2px solid var(--border);border-radius:8px"></iframe>`;
}

async function renderAdForgeTab() {
  const main = document.getElementById('main');
  let url = 'http://' + location.hostname + ':7431/';
  try {
    const cfg = await fetchJson('/api/adforge/config');
    if (cfg && cfg.url) url = cfg.url.replace('localhost', location.hostname);
  } catch (e) { /* fall back to the default host:7431 */ }
  const existing = main.querySelector('iframe.adforge-frame');
  if (existing) {
    if (existing.getAttribute('src') !== url) existing.setAttribute('src', url);
    return;
  }
  main.innerHTML = `<iframe class="viz adforge-frame" src="${escapeAttr(url)}" style="width:100%;height:calc(100vh - 120px);border:2px solid var(--border);border-radius:8px"></iframe>`;
}
