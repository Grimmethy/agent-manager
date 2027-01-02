// Pure helpers for the blocked-task listing: paging, row markup and the archive call. No timers, no global state.
// Top-level function declarations are browser globals; the guard at the bottom lets node:test require them.
// This module is not wired into any page yet; the blocked-task page adopts it in a later step.

var PAGE_SIZE = 25;

function blockedPageCount(rows, pageSize) {
  var size = Number(pageSize) > 0 ? Math.floor(Number(pageSize)) : PAGE_SIZE;
  var n = Array.isArray(rows) ? rows.length : 0;
  return Math.max(1, Math.ceil(n / size));
}

function clampBlockedPage(page, pageCount) {
  var p = Math.floor(Number(page));
  if (!isFinite(p) || p < 1) p = 1;
  var last = Math.max(1, Math.floor(Number(pageCount)) || 1);
  if (p > last) p = last;
  return p;
}

// Slices by position only: no filtering, so every row is reachable by some page.
function pageBlockedRows(rows, page, pageSize) {
  if (!Array.isArray(rows)) return [];
  var size = Number(pageSize) > 0 ? Math.floor(Number(pageSize)) : PAGE_SIZE;
  var p = clampBlockedPage(page, blockedPageCount(rows, size));
  return rows.slice((p - 1) * size, p * size);
}

function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// One row: the id (wraps within narrow widths), the block reason, and Archive and Requeue buttons carrying the id.
function renderBlockedRow(row) {
  var id = row && row.id !== undefined ? row.id : '';
  var reason = row && row.blockedReason !== undefined ? row.blockedReason : '';
  var safeId = escapeHtml(id);
  return '<div class="blocked-row" data-id="' + safeId + '">' +
    '<div class="blocked-row-id" style="overflow-wrap: anywhere; word-break: break-all;">' + safeId + '</div>' +
    '<div class="blocked-row-reason">' + escapeHtml(reason) + '</div>' +
    '<div class="blocked-row-actions">' +
      '<button type="button" class="blocked-archive" data-id="' + safeId + '">Archive</button>' +
      '<button type="button" class="blocked-requeue" data-id="' + safeId + '">Requeue</button>' +
    '</div>' +
  '</div>';
}

// One page of rows as markup, plus the page label and Prev/Next state.
function renderBlockedPage(rows, page) {
  var count = blockedPageCount(rows, PAGE_SIZE);
  var p = clampBlockedPage(page, count);
  var items = pageBlockedRows(rows, p, PAGE_SIZE);
  var html = '';
  for (var i = 0; i < items.length; i++) html += renderBlockedRow(items[i]);
  return {
    html: html,
    page: p,
    pageCount: count,
    label: 'page ' + p + ' of ' + count,
    prevDisabled: p <= 1,
    nextDisabled: p >= count
  };
}

// Calls post(url) for the archive route. Returns {ok:true} only when the server accepted it.
// Never touches the rows array: the caller removes a row only when ok is true.
// post is injected so tests need no network; it resolves to a response-like {ok, status} or throws.
function archiveBlockedRow(id, post) {
  var url = '/api/task/blocked/' + encodeURIComponent(String(id)) + '/archive';
  return Promise.resolve()
    .then(function () { return post(url); })
    .then(function (res) {
      if (res && res.ok) return { ok: true };
      var status = res && typeof res.status === 'number' ? res.status : 0;
      return { ok: false, status: status, error: 'archive failed with HTTP ' + status };
    }, function (err) {
      return { ok: false, status: 0, error: String(err && err.message ? err.message : err) };
    });
}

if (typeof module !== 'undefined' && module.exports) module.exports = {
  PAGE_SIZE, blockedPageCount, clampBlockedPage, pageBlockedRows, renderBlockedRow, renderBlockedPage, archiveBlockedRow
};
