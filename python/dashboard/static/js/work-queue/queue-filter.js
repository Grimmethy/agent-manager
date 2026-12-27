// Queue filters for the work queue: which filter buttons a row counts under, the counts for the buttons, and search.
// Pure and synchronous: no I/O, no clock, no state. The host supplies the rows and draws the buttons.
// Classic script with a dual-mode export: `WorkQueueFilter` in a browser, module.exports in node.
(function () {
  'use strict';

  var KINDS = ['feature', 'fix', 'task', 'lane', 'hub', 'adhoc'];

  // The filter keys, in button order. The queue-state keys are the dashboard's own tab names, so that an old tab name
  // is the filter it opens.
  var FILTERS = ['pending', 'drafting', 'review', 'approved', 'blocked', 'needs-clarification', 'coordinating',
    'awaiting-confirm', 'done', 'adhoc', 'fixes'];

  // Which row statuses count under a filter. 'queued' is the order file's word for a task waiting in the queue, and
  // 'waiting-merge' its word for a done task whose branch is not merged yet.
  var STATUSES = {
    pending: ['pending', 'queued'],
    drafting: ['drafting'],
    review: ['review'],
    approved: ['approved'],
    blocked: ['blocked'],
    'needs-clarification': ['needs-clarification'],
    coordinating: ['coordinating'],
    'awaiting-confirm': ['awaiting-confirm'],
    done: ['done', 'waiting-merge'],
    adhoc: ['adhoc'],
    fixes: []
  };

  // Which row kinds count under a filter, whatever their status.
  var FILTER_KINDS = { coordinating: 'hub', adhoc: 'adhoc', fixes: 'fix' };

  var SEARCHED = ['id', 'name', 'title', 'reason', 'chip', 'number'];

  // The row's kind, or 'unknown' for a kind the module does not know.
  function kindOf(row) {
    return row && KINDS.indexOf(row.kind) >= 0 ? row.kind : 'unknown';
  }

  // A filter the module does not know (an old or mistyped link) shows every row, as does no filter.
  // `status` is one status or a list: a row that is both Blocked and Needs Clarification counts under both.
  function matchesFilter(row, filter) {
    if (FILTERS.indexOf(filter) < 0) return true;
    if (!row || typeof row !== 'object') return false;
    if (FILTER_KINDS[filter] === kindOf(row)) return true;
    return [].concat(row.status).some(function (status) { return STATUSES[filter].indexOf(status) >= 0; });
  }

  // {all, pending, drafting, ...}: every filter is present, with 0 when nothing matches.
  function countFilters(rows) {
    var list = Array.isArray(rows) ? rows : [];
    var counts = { all: list.length };
    FILTERS.forEach(function (filter) {
      counts[filter] = list.filter(function (row) { return matchesFilter(row, filter); }).length;
    });
    return counts;
  }

  // The rows that hold every word of the query, in any of their searched fields, whatever the case. No words: all rows.
  function searchRows(rows, query) {
    var list = Array.isArray(rows) ? rows : [];
    var words = String(query === undefined || query === null ? '' : query).toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return list.slice();
    return list.filter(function (row) {
      if (!row || typeof row !== 'object') return false;
      var text = SEARCHED.map(function (field) { return row[field]; })
        .filter(function (value) { return typeof value === 'string' || typeof value === 'number'; })
        .join('\n').toLowerCase();
      return words.every(function (word) { return text.indexOf(word) >= 0; });
    });
  }

  var api = { FILTERS: FILTERS, kindOf: kindOf, matchesFilter: matchesFilter, countFilters: countFilters, searchRows: searchRows };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.WorkQueueFilter = api;
})();
