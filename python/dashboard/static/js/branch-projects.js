'use strict';

// Project labelling for the Unmerged Branches tab (backend: python/dashboard/branch_projects.py, `?projects=all`).
// Kept out of branches-joblist-hardware-tabs.js on purpose (hot file) -- that file only calls the helpers below.
// Pure string/array functions, no DOM, so they are testable from Node. Rows without a `project` tag (the plain
// active-project list) count as the active project.

const BRANCHES_URL = '/api/git/unmerged-branches?projects=all';
// Labels of registered projects the server has not finished scanning yet (response header); the tab's own poll picks them up.
let branchProjectsPending = [];
let branchListRefreshing = false;     // X-Branch-Refreshing: the served list is the last good one while the server recomputes it in the background

function _bpEscape(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function branchIsActiveProject(b) {
  return !b || !b.project || b.project.active === true;
}

// One identity per branch: two projects can both hold agent/triage-queue.
function branchRowKey(b) {
  return `${(b.project && b.project.repoRoot) || ''}|${b.branch}`;
}

// Same label -> same color every time and on every page (a hash, not a palette index that shifts when a project is added).
// The repos opened every day are pinned so they never clash (hues at least 26 degrees apart, clear of the danger red);
// every other repo keeps its hashed color. The pins mirror `project.pins` in uiforge's brands/agent-manager/tokens.json.
const BRANCH_PROJECT_PINS = {
  questforge: 133, 'agent-manager': 253, tokenfold: 186, 'pf-backend': 221, uiforge: 279, 'agent-manager-chat-plugin-am': 160,
  'lead-call-desk': 71, 'pf-admin-ui': 107, 'taxharvest-scrapers': 305, 'trade-calculator': 331, uxforge: 15,
};

function branchProjectHue(label) {
  if (Object.prototype.hasOwnProperty.call(BRANCH_PROJECT_PINS, label)) return BRANCH_PROJECT_PINS[label];
  let h = 0;
  for (const ch of String(label || '')) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

// Lightness 30 (was 32): white text on this background reaches 4.5:1 for every hue; at 32 five repo labels fell just below.
function branchProjectColorCss(label) {
  return `hsl(${branchProjectHue(label)} 55% 30%)`;
}

function branchProjectChipHtml(b) {
  const p = (b && b.project) || null;
  if (!p) return '';
  return `<span class="badge" data-project-chip="${_bpEscape(p.label)}" style="background:${branchProjectColorCss(p.label)};color:#fff;font-weight:600"`
    + ` title="Project: ${_bpEscape(p.label)}${p.active ? ' (active project)' : ''}\n${_bpEscape(p.repoRoot)}">${_bpEscape(p.label)}${p.active ? ' ● active' : ''}</span>`;
}

// Consecutive runs of the same project, in the order the server sent them (active project first).
function groupBranchesByProject(branches) {
  const groups = [];
  for (const b of branches) {
    const label = (b.project && b.project.label) || '';
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.branches.push(b);
    else groups.push({ label, project: b.project || null, branches: [b] });
  }
  return groups;
}

function branchProjectHeaderHtml(group) {
  const p = group.project;
  const n = group.branches.length;
  return `<div data-project-header="${_bpEscape(p.label)}" style="margin:16px 0 8px;padding:8px 12px;border-radius:6px;background:${branchProjectColorCss(p.label)};color:#fff;display:flex;gap:10px;align-items:baseline">`
    + `<strong>${_bpEscape(p.label)}</strong>${p.active ? '<span>● active project</span>' : ''}`
    + `<span style="opacity:.8">${n} branch${n === 1 ? '' : 'es'}</span>`
    + `<span style="opacity:.6;font-family:monospace;font-size:12px;margin-left:auto">${_bpEscape(p.repoRoot)}</span></div>`;
}

// Headers only earn their space when more than one project is on screen.
function branchListWithProjectHeadersHtml(branches, cardHtml) {
  const groups = groupBranchesByProject(branches);
  if (groups.length <= 1 && (!groups[0] || !groups[0].project || groups[0].project.active)) return branches.map(cardHtml).join('');
  return groups.map((g) => (g.project ? branchProjectHeaderHtml(g) : '') + g.branches.map(cardHtml).join('')).join('');
}

function branchProjectsPendingHtml(pending) {
  const list = Array.isArray(pending) ? pending.filter(Boolean) : [];
  if (!list.length) return '';
  return `<div class="meta" data-projects-pending style="margin:0 0 8px">Still scanning ${list.length} other project${list.length === 1 ? '' : 's'} for branches: ${list.map(_bpEscape).join(', ')} -- they appear here as each finishes.</div>`;
}

// The list is served at once from the cache; while it is being recomputed (after a merge, discard or verdict, or on a cold start) say so instead of looking stuck.
function branchListRefreshingHtml(refreshing) {
  if (!refreshing) return '';
  return '<div class="meta" data-list-refreshing style="margin:0 0 8px">Refreshing the branch list -- showing the last result; it updates by itself.</div>';
}

// Merge/discard/verdict act on the card's OWN project: the buttons carry the project's repoRoot (empty for the active project) and the request appends
// ?project=<repoRoot>, which the server resolves against the registry (an unknown project is a 404, never a fallback to the active one).
function branchProjectRequestRoot(b) {
  return branchIsActiveProject(b) ? '' : ((b.project && b.project.repoRoot) || '');
}

function branchActionUrl(branch, action, project) {
  return `/api/git/branches/${encodeURIComponent(branch)}/${action}` + (project ? `?project=${encodeURIComponent(project)}` : '');
}

// Discard permanently deletes a remote branch and merge pushes to a project's main: a card from another project says so in the confirm.
function branchConfirmWithProject(message, btn) {
  const root = btn && btn.dataset && btn.dataset.project;
  if (!root) return message;
  const row = btn.closest && btn.closest('[data-branch-row]');
  const chip = row && row.querySelector && row.querySelector('[data-project-chip]');
  const label = (chip && chip.dataset && chip.dataset.projectChip) || root;
  return `PROJECT: ${label}\n(not the active project -- this runs in ${root})\n\n${message}`;
}

// The route answers in two shapes: the bare list, or { branches, scan } whenever a project scan is pending or has failed (python/dashboard/routes/pipeline_1_more.py, since
// HUB0846 1/5). The piece that taught this page the second shape (HUB0846 4/5) was archived unbuilt, so the page read `.length` of an object, got undefined, and showed
// 'Nothing pushed-but-unmerged' under a tab count of 180 (owner report 2026-11-30, one project's scan had a standing error). Every reader of the list goes through these two.
function branchListFrom(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object' && Array.isArray(payload.branches)) return payload.branches;
  throw new Error('the branch list answer is neither a list nor { branches: [...] }');
}
function branchScanFrom(payload) {
  return payload && !Array.isArray(payload) && typeof payload === 'object' && payload.scan && typeof payload.scan === 'object' ? payload.scan : null;
}
let branchScanStatus = null;   // { pending: [...], errors: [...] } of the last answer, or null: kept for the pending-list renderer, not shown yet

// Same as fetchJson (core-ui.js) but also reads which projects the server is still scanning.
async function fetchBranchList({ kick = false } = {}) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 30000);
  let r;
  try {
    r = await fetch(kick ? BRANCHES_URL + '&kick=1' : BRANCHES_URL, { signal: controller.signal });
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(BRANCHES_URL + ' -> timed out after 30s');
    throw e;
  } finally {
    clearTimeout(timeoutId);
  }
  if (!r.ok) throw new Error(BRANCHES_URL + ' -> ' + r.status);
  branchProjectsPending = (r.headers.get('X-Branch-Projects-Pending') || '').split(',').filter(Boolean);
  branchListRefreshing = r.headers.get('X-Branch-Refreshing') === '1';
  const payload = await r.json();
  branchScanStatus = branchScanFrom(payload);
  return branchListFrom(payload);
}

if (typeof module !== 'undefined') module.exports = { fetchBranchList, branchListFrom, branchScanFrom, branchListRefreshingHtml, branchIsActiveProject, branchRowKey, BRANCH_PROJECT_PINS, branchProjectHue, branchProjectColorCss, branchProjectChipHtml, groupBranchesByProject, branchProjectHeaderHtml, branchListWithProjectHeadersHtml, branchProjectsPendingHtml, branchProjectRequestRoot, branchActionUrl, branchConfirmWithProject };
