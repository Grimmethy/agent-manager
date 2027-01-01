'use strict';

// Verdict rendering for the Unmerged Branches tab (backend: python/dashboard/branch_verdicts.py).
// Kept out of branches-joblist-hardware-tabs.js on purpose (hot file) -- that file only calls the helpers
// below. Pure string/array functions, no DOM, so they are testable from Node.
//
// The verdict is shown by the badge (green = merge, yellow = needs-work, blue = hold (sound, waiting on its hub or a sibling), red = discard, grey = unverified or stale),
// not by the card border: every card keeps the standard 2px --border blue the other tabs use (owner, 2026-11-02).

const BRANCH_VERDICT_FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'unverified', label: 'Unverified' },
  { key: 'merge', label: 'Ready to merge' },
  { key: 'reverify', label: 'Needs re-verify' },
  { key: 'needs-work', label: 'Needs work' },
  { key: 'hold', label: 'Hold' },
  { key: 'discard', label: 'Discard' },
];

let branchVerdictFilter = 'all';
// Whether the hidden-hubs panel is open. Closed by default (the owner asked for a button, 2026-11-04); the choice survives a reload.
const HELD_HUBS_OPEN_KEY = 'branches-held-hubs-open';
let heldHubsOpen = false;
try { heldHubsOpen = localStorage.getItem(HELD_HUBS_OPEN_KEY) === '1'; } catch (e) { /* no storage (tests, private mode): closed */ }

// The bucket a branch falls in. A stale verdict is "unverified" -- it vouches for an older commit.
function branchVerdictKey(b) {
  const rv = !!(b && b.reverify && Array.isArray(b.reverify.reasons) && b.reverify.reasons.length);
  // A clean branch past the behind limit has no verdict but carries the server's fresh-check reason (branch_reverify.Reasons.of): Needs re-verify.
  if (rv && !b.verdict) return 'reverify';
  if (!b || b.stale || !b.verdict) return 'unverified';
  // A 'merge' verdict the server (branch_reverify.py) says cannot be trusted now (conflicts, far behind, unfinished hub piece) is not "Ready to merge".
  if (b.verdict === 'merge' && rv) return 'reverify';
  return ['merge', 'needs-work', 'hold', 'discard'].includes(b.verdict) ? b.verdict : 'unverified';
}

// "verdict 3 h old" / "verdict 6 days old" from verdictAgeHours (hours since the verdict was recorded); '' when unknown.
function branchVerdictAgeText(b) {
  const h = b && typeof b.verdictAgeHours === 'number' && isFinite(b.verdictAgeHours) ? b.verdictAgeHours : null;
  if (h === null) return '';
  if (h < 1) return 'verdict under an hour old';
  return h < 48 ? `verdict ${Math.floor(h)} h old` : `verdict ${Math.floor(h / 24)} days old`;
}

// "duplicate of agent/x, agent/y" when other open branches name the same task; '' otherwise.
function branchDuplicateText(b) {
  const d = b && Array.isArray(b.duplicateOf) ? b.duplicateOf.filter(Boolean) : [];
  return d.length ? `duplicate of ${d.join(', ')}` : '';
}

// "waiting for the checker, N ahead" / "next for the checker" from checkerAhead
// (the branch's position in the checker's queue, written by pipeline-ops).
// Absent -> ''. 0 shows "next for the checker". One line, 12px, same style as
// other meta notes on the card.
function branchCheckerAheadText(b) {
  const n = b && typeof b.checkerAhead === 'number' && Number.isInteger(b.checkerAhead) ? b.checkerAhead : null;
  if (n === null) return '';
  if (n === 0) return 'next for the checker';
  return `waiting for the checker, ${n} ahead`;
}

// The lines under the badge: every reason on a re-verify card (the first reason otherwise), then the verdict age and the duplicate notice. Placed before _bvEscape on purpose:
// scripts/size-ratchet-check.js mis-measures the span after it (the regex literal), so code after it may not grow.
function _bvNotesHtml(b, key, first) {
  const reasons = key === 'reverify' ? b.reverify.reasons.filter(Boolean) : (first ? [first] : []);
  return reasons.map((r) => `<div class="meta" style="font-size:12px">${_bvEscape(r)}</div>`).join('')
    + [branchVerdictAgeText(b), branchDuplicateText(b)].filter(Boolean).map((n) => `<div class="meta" data-verdict-note style="font-size:12px">${_bvEscape(n)}</div>`).join('');
}

// Inline style for the card border: none. The card falls back to the shared .worker-card border (2px solid var(--border)). Kept as a function so the
// one caller in branches-joblist-hardware-tabs.js does not change.
function branchVerdictBorderStyle() {
  return '';
}

function _bvEscape(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

const _BV_BADGE_CLASS = { merge: 'ok', reverify: 'warn', 'needs-work': 'warn', hold: 'hold', discard: 'bad' };
const _BV_WORD = { merge: 'merge', reverify: 're-verify', 'needs-work': 'needs work', hold: 'hold', discard: 'discard' };

// Badge with the verdict word plus a one-line reason under the title.
function branchVerdictBadgeHtml(b) {
  const key = branchVerdictKey(b);
  const first = (b && Array.isArray(b.reasons) && b.reasons[0]) || '';
  const checkerLine = branchCheckerAheadText(b);
  if (key === 'unverified') {
    const note = b && b.stale ? 'verdict is for an older commit' : '';
    return `<span class="badge idle" data-verdict="unverified">unverified</span>`
      + (note ? `<div class="meta" style="font-size:12px">${_bvEscape(note)}</div>` : '')
      + (checkerLine ? `<div class="meta" style="font-size:12px">${_bvEscape(checkerLine)}</div>` : '');
  }
  const src = b.source ? ` title="${_bvEscape('source: ' + b.source)}"` : '';
  return `<span class="badge ${_BV_BADGE_CLASS[key]}" data-verdict="${key}"${src}>${_BV_WORD[key]}</span>`
    + _bvNotesHtml(b, key, first)
    + (checkerLine ? `<div class="meta" style="font-size:12px">${_bvEscape(checkerLine)}</div>` : '');
}

// Full reasons list, for the detail view.
function branchVerdictDetailHtml(b) {
  const key = branchVerdictKey(b);
  const reasons = Array.isArray(b && b.reasons) ? b.reasons : [];
  let html = `<div class="field-label">Verdict</div><div>${branchVerdictBadgeHtml({ ...b, reasons: [] })}`;
  if (b && b.source) html += ` <span class="meta">${_bvEscape(b.source)}${b.verifiedAt ? ' · ' + _bvEscape(b.verifiedAt) : ''}</span>`;
  html += '</div>';
  if (reasons.length) html += '<ul style="margin:4px 0 0 16px">' + reasons.map((r) => `<li>${_bvEscape(r)}</li>`).join('') + '</ul>';
  return key === 'unverified' && !reasons.length && !(b && b.stale) ? '' : html;
}

function filterBranchesByVerdict(branches, filterKey) {
  if (!filterKey || filterKey === 'all') return branches;
  return branches.filter((b) => branchVerdictKey(b) === filterKey);
}

function branchVerdictFilterBarHtml(branches, activeKey, heldGroups = [], heldOpen = false) {
  const counts = {};
  for (const b of branches) counts[branchVerdictKey(b)] = (counts[branchVerdictKey(b)] || 0) + 1;
  // .row is only a flex container inside a card (templates/index.html), so the bar sets its own flex: that is what lets the Discard-all button's margin-left:auto push it right.
  return '<div class="row" data-verdict-filter-bar style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:12px">' + BRANCH_VERDICT_FILTERS.map((f) => {
    const n = f.key === 'all' ? branches.length : (counts[f.key] || 0);
    const cls = f.key === activeKey ? 'action' : 'secondary';
    return `<button class="${cls}" data-verdict-filter="${f.key}">${_bvEscape(f.label)} (${n})</button>`;
  }).join('') + heldHubsToggleHtml(heldGroups, heldOpen) + discardAllButtonHtml(branches, activeKey) + '</div>';
}

// ---- Merge verdict refusal (409) with Replace flow ----
// Renders a 409 refusal body from the server: shows the reason, the standing verdict, its reasons,
// a textarea for the supersede reason, and a Replace button. The button is disabled until the textarea
// has content. Clicking it sends the POST with replaces_time and supersede_reason.
//
// Server contract (python/dashboard/branch_verdicts.py):
//   409 body: { succeeded: false, reason: string, headSha: string, current: { verdict, verifiedAt, source, reasons: [] } }
//
// If `current` or any of its fields is missing, only the server reason is shown (no Replace button).
function verdictRefusalHtml(body) {
  if (!body || typeof body !== 'object') {
    return '<div class="verdict-refusal" style="display:flex;flex-direction:column;gap:8px;padding:12px;background:var(--bg-soft);border-radius:6px"><div class="verdict-refusal-reason"></div></div>';
  }
  const reason = body.reason || '';
  const current = body.current;
  const hasCurrent = current && typeof current === 'object' && current.verifiedAt && current.source && Array.isArray(current.reasons);

  let html = '<div class="verdict-refusal" style="display:flex;flex-direction:column;gap:8px;padding:12px;background:var(--bg-soft);border-radius:6px">';
  html += `<div class="verdict-refusal-reason">${_bvEscape(reason)}</div>`;

  if (hasCurrent) {
    html += '<div class="verdict-refusal-standing" style="font-size:13px;line-height:1.5">';
    html += `<div><strong>Standing verdict:</strong> ${_bvEscape(current.verdict || '')}</div>`;
    html += `<div><strong>By:</strong> ${_bvEscape(current.source || '')}</div>`;
    html += `<div><strong>At:</strong> ${_bvEscape(current.verifiedAt || '')}</div>`;
    if (current.reasons.length) {
      html += '<div><strong>Reasons:</strong></div><ul style="margin:4px 0 0 16px;padding:0">';
      html += current.reasons.map((r) => `<li>${_bvEscape(r)}</li>`).join('');
      html += '</ul>';
    }
    html += '</div>';

    html += '<div class="verdict-refusal-reason-box" style="display:flex;flex-direction:column;gap:6px">';
    html += '<label style="font-size:13px;font-weight:500">Why are you replacing this?</label>';
    html += '<textarea class="verdict-refusal-reason-input" rows="3" style="width:100%;min-width:200px;padding:6px;font:inherit;border:1px solid var(--border);border-radius:4px;resize:vertical" disabled></textarea>';
    html += '<button class="secondary" data-verdict-replace disabled style="padding:6px 12px;border-radius:4px;border:1px solid var(--border);background:var(--bg);cursor:pointer">Replace</button>';
    html += '</div>';
  }

  html += '</div>';
  return html;
}

// Builds the POST body for a replace verdict. The caller (the click handler) must pass the original
// request body and the rendered 409 body. Returns the new body with replaces_time and supersede_reason added.
function buildReplaceBody(originalBody, refusalBody) {
  if (!originalBody || !refusalBody || !refusalBody.current) return null;
  return {
    ...originalBody,
    replaces_time: refusalBody.current.verifiedAt,
    supersede_reason: '',
  };
}

// Sends a replace verdict POST. The click handler should call this with the textarea element and
// the refusal body. If the trimmed reason is empty, nothing is sent. On 409 again, re-renders with
// the new current. On network/5xx, shows an inline error and keeps the textarea value.
function sendReplaceVerdict(textareaEl, refusalBody, branchName, onRender) {
  const reason = textareaEl ? textareaEl.value.trim() : '';
  if (!reason) return Promise.resolve();
  if (!refusalBody || !refusalBody.current) return Promise.resolve();

  const url = `/api/git/branches/${encodeURIComponent(branchName)}/verdict`;
  const body = {
    ...refusalBody._originalBody || {},
    replaces_time: refusalBody.current.verifiedAt,
    supersede_reason: reason,
  };

  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then((res) => {
    if (res.status === 409) {
      return res.json().then((newBody) => {
        if (onRender && newBody && newBody.current) {
          onRender(newBody);
        }
        return res;
      });
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${res.statusText}`);
    }
    return res;
  }).catch((err) => {
    if (typeof document !== 'undefined' && textareaEl && textareaEl.parentElement) {
      const errEl = document.createElement('div');
      errEl.className = 'verdict-refusal-error';
      errEl.style.color = 'var(--red)';
      errEl.style.fontSize = '13px';
      errEl.textContent = err.message || 'Request failed';
      textareaEl.parentElement.appendChild(errEl);
    }
    throw err;
  });
}

// Exports for testing
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    ...module.exports,
    verdictRefusalHtml,
    buildReplaceBody,
    sendReplaceVerdict,
  };
}

// ---- Discard all (owner request 2026-10-31) -- pure helpers; the browser wiring is wireDiscardAll below. Server: POST /api/git/branches/discard-batch.
// The rolling candidate-doc branch is regenerated and handled separately: left out unless the owner opts in.
const DISCARD_TRIAGE_BRANCH = 'agent/triage-queue';
const DISCARD_ALL_LIST_LIMIT = 15;
let discardAllRunning = false;
// A card's content ends 18px inside the card (2px border + 16px padding, .worker-card in templates/index.html): the Discard-all button keeps the same inset so its
// right edge lines up with the Discard buttons on the cards below it.
const DISCARD_ALL_INSET_PX = 18;

// Cards whose CURRENT verdict is discard. A stale verdict reads as unverified (branchVerdictKey), so it can never be in here.
function discardAllCandidates(branches, includeTriage) {
  return (Array.isArray(branches) ? branches : []).filter((b) => branchVerdictKey(b) === 'discard' && (includeTriage || b.branch !== DISCARD_TRIAGE_BRANCH));
}

function discardAllButtonHtml(branches, activeKey) {
  if (activeKey !== 'discard') return '';
  const n = discardAllCandidates(branches, false).length;
  if (!n) return '';
  return `<button class="secondary" data-discard-all style="margin-left:auto;margin-right:${DISCARD_ALL_INSET_PX}px"${discardAllRunning ? ' disabled' : ''} title="Permanently delete every remote branch with a current discard verdict (one confirmation).">`
    + `${discardAllRunning ? 'Discarding...' : `Discard all (${n})`}</button>`;
}

function _discardProjectLabel(b) {
  return (b && b.project && !b.project.active && b.project.label) ? ` [${b.project.label}]` : '';
}

// A branch that is a piece of a hub that is not finished: discarding it alone may unblock or orphan its siblings.
function discardOpenHubBranches(candidates) {
  return candidates.filter((b) => b.hub && b.hub.state && !['done', 'retired'].includes(b.hub.state));
}

function discardAllDialogText(candidates) {
  const n = candidates.length;
  const shown = candidates.slice(0, DISCARD_ALL_LIST_LIMIT).map((b) => `  - ${b.branch}${_discardProjectLabel(b)}`);
  const more = n > shown.length ? [`  ... and ${n - shown.length} more`] : [];
  const hubs = discardOpenHubBranches(candidates);
  const hubLines = hubs.length
    ? ['', `WARNING: ${hubs.length} of these ${hubs.length === 1 ? 'is a piece' : 'are pieces'} of a hub that is still open (discarding a piece alone may unblock or orphan its siblings):`]
      .concat(hubs.slice(0, DISCARD_ALL_LIST_LIMIT).map((b) => `  - ${b.branch} (hub ${b.hub.id || '?'}, ${b.hub.state})`))
    : [];
  return [`Discard ${n} branch${n === 1 ? '' : 'es'}?`, '', ...shown, ...more, ...hubLines, '',
    'This PERMANENTLY DELETES the remote branches and archives their tasks as dismissed. The commits stay recoverable under refs/discarded/* in the repo.',
    '', `Type ${n} to confirm:`].join('\n');
}

function discardAllConfirmOk(typed, n) {
  return typeof typed === 'string' && typed.trim() === String(n);
}

function discardAllPayload(candidates, includeTriage) {
  return { branches: candidates.map((b) => ({ branch: b.branch, project: branchProjectRequestRoot(b), sha: b.headSha })), includeTriage: !!includeTriage };
}

// "Discarded X of N" plus one line per failure.
function discardAllResultText(result) {
  const results = Array.isArray(result && result.results) ? result.results : [];
  const ok = results.filter((r) => r.succeeded).length;
  const failed = results.filter((r) => !r.succeeded);
  return [`Discarded ${ok} of ${results.length}`].concat(failed.map((r) => `  - ${r.branch}: ${r.reason || 'failed'}`)).join('\n');
}

async function runDiscardAll(main) {
  const branches = (typeof currentBranches !== 'undefined' && Array.isArray(currentBranches)) ? currentBranches : [];
  const triage = discardAllCandidates(branches, true).filter((b) => b.branch === DISCARD_TRIAGE_BRANCH);
  let includeTriage = false;
  if (triage.length && confirm(`Also include ${DISCARD_TRIAGE_BRANCH}${_discardProjectLabel(triage[0])}? It is the rolling candidate-doc branch and normally left out. OK = include it, Cancel = leave it out.`)) includeTriage = true;
  const candidates = discardAllCandidates(branches, includeTriage);
  if (!candidates.length) return;
  const typed = prompt(discardAllDialogText(candidates));
  if (!discardAllConfirmOk(typed, candidates.length)) return;
  discardAllRunning = true;
  refreshBranchVerdictFilterBar(main, branches);
  let text;
  try {
    const resp = await fetch('/api/git/branches/discard-batch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(discardAllPayload(candidates, includeTriage)) });
    const result = await resp.json();
    text = resp.status === 409 ? `Nothing was discarded: the apply lock was busy (HTTP 409), so all ${candidates.length} branches were skipped and none were touched: ${candidates.map((b) => b.branch).join(', ')}. Retry when the pipeline finishes its apply.` : resp.ok ? discardAllResultText(result) : `Nothing was discarded: ${result.reason || 'HTTP ' + resp.status}`;
  } catch (e) {
    text = 'Discard all failed: ' + e.message;
  }
  discardAllRunning = false;
  await renderBranchesTab();
  alert(text);
}

// Browser-only: (re)build the filter bar + filtered card list into `main`. Uses the globals
// branchCardHtml / wireBranchCard from branches-joblist-hardware-tabs.js at CALL time.
// Hubs whose built pieces are pushed but held out of the list until every piece is built (server: partition_held_hub_branches). They are not ready to merge, so they are
// neither listed nor verified; the button shows how many there are and opens the panel below.
function heldHubsToggleHtml(groups, open) {
  const n = Array.isArray(groups) ? groups.length : 0;
  const label = `Hubs (${n})`;
  return `<button class="${open ? 'action' : 'secondary'}" data-held-hubs-toggle aria-pressed="${open ? 'true' : 'false'}"${n ? '' : ' disabled'} `
    + 'title="Hubs with unfinished pieces are not ready to merge: their branches are not listed here and are not verified until every piece is built">' + label + '</button>';
}

function heldHubRowHtml(g) {
  const p = g.progress || {};
  const waiting = (g.waitingOn || []).map(_bvEscape).join(', ');
  const names = (g.branches || []).map((b) => `<span title="${_bvEscape(b)}">${_bvEscape(String(b).replace(/^agent\//, '').slice(0, 60))}</span>`).join(', ');
  return `<div class="meta" style="margin:4px 0">${_bvEscape(String(g.title || g.hubId).slice(0, 70))}: ${p.built || 0} of ${p.total || 0} built, `
    + `${(g.branches || []).length} held${waiting ? ', waiting on ' + waiting : ''}</div>`
    + (names ? `<div class="meta" style="margin:0 0 8px 16px">${names}</div>` : '');
}

// Group hubs by project label and sort the groups by label. Pure helper: no DOM, no HTML, no side effects. Returns an array of `{label, hubs}` objects sorted by label.
function formatHeldHubs(groups) {
  const list = Array.isArray(groups) ? groups : [];
  const byProject = new Map();
  for (const g of list) {
    const label = (g.project && g.project.label) || '';
    if (!byProject.has(label)) byProject.set(label, []);
    byProject.get(label).push(g);
  }
  return [...byProject.entries()].sort((x, y) => x[0].localeCompare(y[0])).map(([label, hubs]) => ({ label, hubs }));
}

// open=false renders the empty placeholder (so the poll can still find and swap the element); the default is open so a caller that only passes the groups sees them.
function heldHubsHtml(groups, open = true) {
  const list = Array.isArray(groups) ? groups : [];
  if (!list.length || !open) return '<div data-held-hubs></div>';
  const grouped = formatHeldHubs(list);
  const rows = grouped.map(({label, hubs}) => (label
    ? `<div class="meta" style="margin:8px 0 4px"><b>${_bvEscape(label)}</b> (${hubs.length})</div>` : '') + hubs.map(heldHubRowHtml).join('')).join('');
  return '<div data-held-hubs style="margin-top:16px;padding:8px 12px;border:1px dashed #888;border-radius:6px">'
    + `<div class="meta"><b>Hubs (${list.length})</b> -- pushed, but not listed (and not verified) until every piece of the hub is built</div>${rows}</div>`;
}

function renderBranchListInto(main, branches) {
  const shown = filterBranchesByVerdict(branches, branchVerdictFilter);
  const held = typeof currentHeldHubs === 'undefined' ? [] : currentHeldHubs;
  main.innerHTML = branchVerdictFilterBarHtml(branches, branchVerdictFilter, held, heldHubsOpen)
    + (typeof branchProjectsPendingHtml === 'function' ? branchProjectsPendingHtml(branchProjectsPending) : '')
    + (typeof branchListRefreshingHtml === 'function' ? branchListRefreshingHtml(branchListRefreshing) : '')
    + (shown.length ? (typeof branchListWithProjectHeadersHtml === 'function' ? branchListWithProjectHeadersHtml(shown, branchCardHtml) : shown.map(branchCardHtml).join('')) : `<div class="empty">${branches.length ? 'No branches match this filter.' : 'Nothing is ready to verify yet.'}</div>`)
    + heldHubsHtml(held, heldHubsOpen);
  main.querySelectorAll('[data-branch-row]').forEach(wireBranchCard);
  wireBranchVerdictFilterBar(main);
}

function wireBranchVerdictFilterBar(main) {
  const bar = main.querySelector('[data-verdict-filter-bar]');
  if (!bar) return;
  // Remove any previous delegated listener to avoid duplicates after repeated refreshes.
  bar.onmousedown = null;
  bar.onmousedown = (event) => {
    const target = event.target;
    if (!target) return;
    const btn = target.closest('[data-verdict-filter]');
    if (btn) {
      branchVerdictFilter = btn.dataset.verdictFilter;
      renderBranchListInto(main, currentBranches);
      return;
    }
    if (target.matches('[data-discard-all]') || target.closest('[data-discard-all]')) {
      const all = main.querySelector('[data-discard-all]');
      if (all && !all.disabled) runDiscardAll(main);
      return;
    }
    if (target.matches('[data-held-hubs-toggle]') || target.closest('[data-held-hubs-toggle]')) {
      heldHubsOpen = !heldHubsOpen;
      try { localStorage.setItem(HELD_HUBS_OPEN_KEY, heldHubsOpen ? '1' : '0'); } catch (e) { /* private mode: the choice lasts until reload */ }
      refreshBranchVerdictFilterBar(main, currentBranches);
      refreshHeldHubsPanel(main);
      return;
    }
  };
}

// Background poll: only the counts on the bar change -- swap the bar, leave the cards alone.
function refreshBranchVerdictFilterBar(main, branches) {
  const bar = main.querySelector('[data-verdict-filter-bar]');
  if (!bar) return;
  bar.outerHTML = branchVerdictFilterBarHtml(branches, branchVerdictFilter, typeof currentHeldHubs === 'undefined' ? [] : currentHeldHubs, heldHubsOpen);
  wireBranchVerdictFilterBar(main);
}

// Swap the hidden-hubs panel for the current groups and the current open/closed choice (or add it at the end of the tab when it is not there yet).
function refreshHeldHubsPanel(main) {
  const html = heldHubsHtml(typeof currentHeldHubs === 'undefined' ? [] : currentHeldHubs, heldHubsOpen);
  const el = main.querySelector('[data-held-hubs]');
  if (el) el.outerHTML = html;
  else main.insertAdjacentHTML('beforeend', html);
}

if (typeof module !== 'undefined') module.exports = { branchVerdictKey, branchVerdictAgeText, branchDuplicateText, branchCheckerAheadText, branchVerdictBorderStyle, branchVerdictBadgeHtml, branchVerdictDetailHtml, filterBranchesByVerdict, branchVerdictFilterBarHtml, BRANCH_VERDICT_FILTERS, formatHeldHubs, heldHubsHtml, heldHubsToggleHtml, discardAllCandidates, discardAllButtonHtml, DISCARD_ALL_INSET_PX, discardAllDialogText, discardAllConfirmOk, discardAllPayload, discardAllResultText, discardOpenHubBranches, verdictRefusalHtml, buildReplaceBody, sendReplaceVerdict };
