// Hub Tasks rows: search hubs by label / record id / title across projects, and retire one from its own row.
// A plain global <script>, loaded by index.html before queue-tab.js; the guarded module.exports below lets Node require() it for tests.
// No timers. The page re-renders whenever the queue changes, so the search text and the open retire form live in hubView, not in the DOM.

var hubView = { query: '', draft: null, openKey: null, reason: '', error: '', busy: false };

function hubRowKey(row) {
  return (row.project || '') + '|' + row.id;
}

// The project filter before the user has chosen one: the URL's ?project=, else the active project.
function hubInitialProject(search) {
  return new URLSearchParams(search || '').get('project') || 'active';
}

function hubSearchQuery(query) {
  return query ? '&q=' + encodeURIComponent(query) : '';
}

function hubSearchHtml(view, esc) {
  const text = view.draft === null ? view.query : view.draft;
  return '<form id="hub-search-form" class="row" style="margin-bottom:8px;flex-wrap:wrap">'
    + `<input type="search" id="hub-search-input" aria-label="Search hubs" placeholder="HUB label, record id or title" value="${esc(text)}" style="flex:1 1 180px;min-width:0">`
    + '<button type="submit" class="secondary">Search</button>'
    + (view.query ? '<button type="button" class="secondary" id="hub-search-clear">Clear</button>' : '')
    + '</form>';
}

function hubUnreadableHtml(unreadable, esc) {
  if (!unreadable || !unreadable.length) return '';
  const names = unreadable.map((u) => `${esc(u.id)} (${esc(u.project)})`).join(', ');
  return `<div class="meta" role="alert" style="color:var(--bad);margin-bottom:8px">Could not read ${unreadable.length} hub record(s): ${names}</div>`;
}

// The controls inside a hub row's first cell (the one a 375 px screen always shows). Closed: a Retire button. Open: reason, Confirm, Cancel, refusal text.
function hubRowRetireHtml(row, view, esc) {
  const key = hubRowKey(row);
  const label = row.hubLabel && !String(row.title || '').startsWith(row.hubLabel) ? `<span class="chip chip-link chip-solo">${esc(row.hubLabel)}</span> ` : '';
  if (view.openKey !== key) {
    return `<div class="hub-row-controls" style="margin-top:4px">${label}<span class="meta">${esc(row.project || '')}</span> `
      + `<button type="button" class="secondary hub-row-retire" data-key="${esc(key)}">Retire</button></div>`;
  }
  const count = row.subTaskCount === undefined ? '' : ` and its unfinished sub-tasks (${esc(row.subTaskCount)} listed)`;
  return `<div class="hub-row-controls hub-row-panel" style="margin-top:4px;max-width:300px;white-space:normal">`
    + `<div>Retire ${label}this hub${count} in <b>${esc(row.project || '')}</b>? They are archived, not deleted.</div>`
    + `<input type="text" id="hub-retire-reason" aria-label="Why retire this hub" placeholder="Why retire this hub? (required)" value="${esc(view.reason)}" style="width:100%">`
    + `<button type="button" class="action" id="hub-retire-yes" ${view.busy ? 'disabled' : ''}>${view.busy ? 'Retiring...' : 'Confirm retire'}</button> `
    + `<button type="button" class="secondary" id="hub-retire-no">Cancel</button>`
    + `<div id="hub-retire-row-error" role="alert" class="meta da-outcome-error">${esc(view.error)}</div></div>`;
}

// Sends the retire for one row. {close: true} on success; otherwise {close: false, message} with the server's own refusal or the network error.
async function hubRowRetire(row, reason, fetchFn) {
  const req = hubRetireRequest(row.id, reason);
  if (req.error) return { close: false, message: req.error };
  try {
    const res = await fetchFn(req.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(row.project ? { ...req.body, project: row.project } : req.body),
    });
    const payload = await res.json().catch(() => ({}));
    return hubRetireOutcome(res.status, payload);
  } catch (e) {
    return { close: false, message: 'Retire failed: ' + e.message };
  }
}

// What had focus before a re-render, so typing is not interrupted by a queue change.
function hubFocusSnapshot(doc) {
  const el = doc.activeElement;
  if (!el || (el.id !== 'hub-search-input' && el.id !== 'hub-retire-reason')) return null;
  return { id: el.id, start: el.selectionStart, end: el.selectionEnd };
}

function hubRestoreFocus(doc, snap) {
  if (!snap) return;
  const el = doc.getElementById(snap.id);
  if (!el) return;
  el.focus();
  if (typeof el.setSelectionRange === 'function') el.setSelectionRange(snap.start, snap.end);
}

// Wires the search form and the rows' retire controls. rerender() redraws the tab; search() also goes back to the first page.
function wireHubRows(doc, rows, view, deps) {
  const form = doc.getElementById('hub-search-form');
  const input = doc.getElementById('hub-search-input');
  if (form && input) {
    input.oninput = () => { view.draft = input.value; };
    form.onsubmit = (e) => { e.preventDefault(); view.query = input.value.trim(); view.draft = null; deps.search(); };
  }
  const clear = doc.getElementById('hub-search-clear');
  if (clear) clear.onclick = () => { view.query = ''; view.draft = null; deps.search(); };

  // A tap inside the controls must not also open the row's detail modal.
  doc.querySelectorAll('.hub-row-controls').forEach((box) => { box.onclick = (e) => e.stopPropagation(); });
  doc.querySelectorAll('.hub-row-retire').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      Object.assign(view, { openKey: btn.dataset.key, reason: '', error: '', busy: false });
      deps.rerender();
    };
  });

  const reason = doc.getElementById('hub-retire-reason');
  if (reason) reason.oninput = () => { view.reason = reason.value; };
  const no = doc.getElementById('hub-retire-no');
  if (no) no.onclick = () => { Object.assign(view, { openKey: null, reason: '', error: '', busy: false }); deps.rerender(); };
  const yes = doc.getElementById('hub-retire-yes');
  if (yes) {
    yes.onclick = async () => {
      const row = rows.find((r) => hubRowKey(r) === view.openKey);
      if (!row || view.busy) return;
      const key = view.openKey;
      Object.assign(view, { busy: true, error: '' });
      deps.rerender();
      const outcome = await hubRowRetire(row, view.reason, deps.fetch);
      if (view.openKey !== key) {   // the user cancelled or opened another row while this was in flight: still say what happened
        deps.toast(outcome.close ? `Retired '${row.id}'.` : `Could not retire '${row.id}': ${outcome.message}`, outcome.close ? 'info' : 'error');
      } else if (outcome.close) {
        Object.assign(view, { openKey: null, reason: '', busy: false });
        deps.toast(`Retired '${row.id}'.`, 'info');
      } else {
        Object.assign(view, { busy: false, error: outcome.message });
      }
      deps.rerender();
    };
  }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { hubView, hubRowKey, hubInitialProject, hubSearchQuery, hubSearchHtml, hubUnreadableHtml, hubRowRetireHtml, hubRowRetire, hubFocusSnapshot, hubRestoreFocus, wireHubRows };
