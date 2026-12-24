'use strict';

// Pure row builder for the no-response section of the failures page.
// Input: the parsed JSON from GET /failures/no-response ({ rows, open_count, skipped_lines }).
// Output: row markup made only of text and <a> elements. No DOM, no network, no timers.
// Browser: a plain global <script>. Node: the guarded module.exports below lets require() load it for tests.

function nrEsc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Only http(s) URLs and site-relative paths may become hrefs. Anything else (javascript:, data:, ...) is dropped.
function nrSafeHref(href) {
  if (typeof href !== 'string') return null;
  const h = href.trim();
  if (/^https?:\/\//i.test(h) || h.charAt(0) === '/') return h;
  return null;
}

function nrRowHtml(row) {
  const r = row && typeof row === 'object' ? row : {};
  const merged = r.merged === true;
  const statusLabel = merged ? 'merged' : 'open';
  const statusClass = merged ? 'nr-status nr-status-merged' : 'nr-status nr-status-open';
  const fix = r.fix_task_id ? nrEsc(r.fix_task_id) : '';
  const stage = r.stage ? ' ' + nrEsc(r.stage) : '';
  const href = nrSafeHref(r.link);
  const link = href
    ? '<a href="' + nrEsc(href) + '">details</a>'
    : '<span class="nr-nolink">no link</span>';
  return '<li class="nr-row">'
    + '<span class="nr-what">' + nrEsc(r.what_failed) + '</span> '
    + '<span class="nr-sightings">sightings: ' + nrEsc(r.sightings) + '</span> '
    + '<span class="nr-fix">' + fix + stage + '</span> '
    + '<span class="' + statusClass + '">' + statusLabel + '</span> '
    + link
    + '</li>';
}

// Returns '' for a missing or non-array rows field; never throws.
function buildNoResponseRows(response) {
  const rows = response && Array.isArray(response.rows) ? response.rows : null;
  if (!rows) return '';
  return rows.map(nrRowHtml).join('');
}

if (typeof module !== 'undefined' && module.exports) module.exports = { buildNoResponseRows };
