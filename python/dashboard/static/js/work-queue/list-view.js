// List view: wires the list renderer and paging helpers to a host-supplied adapter.
// Classic script with a dual-mode export: `ListView` in a browser, module.exports in node.
// Reads no page globals: the host supplies its root element, its page size and the adapter.
// No timers and no loops: the list changes only on render(), a tap, or a completed drop.
//
// The host adapter contract. All five functions are required; README.md has the full types.
//   fetchPage(filter, offset, limit)  {rows, counts}: that slice of the display rows (what WorkQueueRows.buildRows
//                                     returns) that pass `filter` (null, or one severity), plus the order file's counts.
//   fetchCounts()                     the counts alone, from a small index, so the filter buttons appear at once.
//   reorderFeatures(order)            save a new order of features only: the loaded feature ids, best first.
//   rowActions(row)                   the buttons the host offers on a row: [{label, run(row)}].
//   openRow(row)                      open the row in the host.
// fetchPage, fetchCounts, reorderFeatures, openRow and run may return a value or a promise; rowActions returns at once.
(function () {
  'use strict';

  var Renderer = typeof globalThis !== 'undefined' && globalThis.WorkQueueRenderer
    ? globalThis.WorkQueueRenderer
    : require('./list-renderer.js');
  var Paging = typeof globalThis !== 'undefined' && globalThis.WorkQueueListPaging
    ? globalThis.WorkQueueListPaging
    : require('./list-paging.js');

  var ADAPTER_CALLS = ['fetchPage', 'fetchCounts', 'reorderFeatures', 'rowActions', 'openRow'];
  var SEVERITY_COUNTS = ['red', 'orange', 'yellow', 'muted'];
  var PAGE_SIZE = 50;
  var HANDLE_HTML = '<span class="drag-handle" data-drag-handle="1" aria-label="Drag to rank">&#8942;</span>';

  function attr(el, name) {
    return el && el.getAttribute ? el.getAttribute(name) : null;
  }

  // Calls the adapter so that a synchronous throw is a rejection like any other.
  function call(fn) {
    return new Promise(function (resolve) { resolve(fn()); });
  }

  function isCount(value) {
    return Number.isInteger(value) && value >= 0;
  }

  // Counts that are not whole numbers are a failed fetch: they are written into the filter buttons.
  function asCounts(value) {
    if (!value || typeof value !== 'object' || !isCount(value.all) ||
        !SEVERITY_COUNTS.every(function (key) { return value[key] === undefined || isCount(value[key]); })) {
      throw new Error('adapter reply has no usable counts');
    }
    return value;
  }

  // A reply that is not a page of rows with counts is a failed fetch: the rows on screen stay.
  function asPage(value) {
    if (!value || !Array.isArray(value.rows)) throw new Error('adapter reply has no list of rows');
    return { rows: value.rows, counts: asCounts(value.counts) };
  }

  // host: { root, pageLimit } -- root is the element to render into; pageLimit defaults to 50 rows.
  function createListView(host, adapter) {
    if (!host || !host.root) throw new Error('createListView: host.root is required');
    // A missing adapter function is named on the screen and in the error; no list is drawn and nothing is fetched.
    var missing = ADAPTER_CALLS.filter(function (name) { return !adapter || typeof adapter[name] !== 'function'; });
    if (missing.length) {
      var message = 'The work queue cannot start: the host adapter is missing ' + missing.join(', ') + '.';
      host.root.innerHTML = '<div class="list-status failed" role="alert">' + message + '</div>';
      throw new Error(message);
    }
    var limit = host.pageLimit === undefined ? PAGE_SIZE : host.pageLimit;
    if (!(Number.isInteger(limit) && limit > 0)) {
      throw new Error('createListView: host.pageLimit must be a positive integer');
    }

    var state = {
      rows: [], total: 0, more: false,
      counts: null,           // the last counts read, or null before the first
      activeSeverity: null,   // the filter the rows on screen belong to
      wantedSeverity: null,   // the filter being loaded
      loading: null,          // null, 'list' (first page) or 'page' (next page)
      error: null,            // { message, where: 'top'|'bottom', retry }
      sorting: false,
      busy: {},               // row actions that are running, by row id and label
      rowErrors: {}           // the last failed open or action of a row, by row id
    };
    var actionsShown = {};    // the buttons on screen, by row id: a tap runs what was drawn
    var seq = 0;        // a newer request makes older replies stale
    var dragging = null;

    function fetchRows(offset, severity) {
      return call(function () { return adapter.fetchPage(severity, offset, limit); }).then(asPage);
    }

    // How many rows the current filter has, by the last counts read.
    function totalOf(severity) {
      return severity ? (state.counts[severity] || 0) : state.counts.all;
    }

    function failedHtml() {
      return '<div class="list-status failed" role="alert">' + state.error.message +
        ' <button type="button" class="retry" data-action="retry">Retry</button></div>';
    }

    function topHtml() {
      var html = '';
      if (state.counts) {
        var counts = Object.assign({}, state.counts, { none: state.counts.all });
        var active = state.loading === 'list' ? state.wantedSeverity : state.activeSeverity;
        html += '<div class="list-tools"><button type="button" class="sort-toggle" data-action="sort" aria-pressed="' +
          state.sorting + '">Sort</button></div>' + Renderer.filterChipsHtml(counts, active || 'none');
      }
      if (state.loading === 'list') html += '<div class="list-status loading" role="status">Loading…</div>';
      else if (state.error && state.error.where === 'top') html += failedHtml();
      return html;
    }

    function bottomHtml() {
      if (state.loading === 'page') return '<div class="list-status loading" role="status">Loading more…</div>';
      if (state.error && state.error.where === 'bottom') return failedHtml();
      if (state.loading || !state.counts) return '';
      if (state.error && !state.rows.length) return '';   // a failed first page is not an empty list
      if (state.more) {
        return '<div class="list-status idle">Showing first ' + state.rows.length + ' of ' + state.total +
          ' <button type="button" class="show-more" data-action="show-more">Show more</button></div>';
      }
      var end = state.sorting
        ? '<div class="sort-end" data-drop="end">Drop a feature here to rank it last</div>' : '';
      return end + '<div class="list-status idle">' +
        (state.total ? state.total + ' rows' : 'No rows in this view.') + '</div>';
    }

    // A parent starts from the row model's `collapsed` and keeps the tapped choice across repaints.
    var expanded = {};
    function isExpanded(row) {
      return Object.prototype.hasOwnProperty.call(expanded, row.id) ? expanded[row.id] : !row.collapsed;
    }
    // A filtered list shows every matching row; otherwise a child shows only while its parent is expanded.
    function isShown(row) {
      if (state.activeSeverity) return row.severity === state.activeSeverity;
      if (!row.parent) return true;
      var parent = findRow(row.parent);
      return !parent || isExpanded(parent);
    }

    // The host's buttons for a row. `failed` when the host threw or answered with something that is not a button.
    function actionsOf(row) {
      var offered;
      var failed = false;
      try {
        offered = adapter.rowActions(Object.assign({}, row));
      } catch (e) {
        offered = null;
      }
      if (!Array.isArray(offered)) return { list: [], failed: true };
      var list = offered.filter(function (action) {
        var usable = !!action && typeof action.label === 'string' && action.label !== '' && typeof action.run === 'function';
        if (!usable) failed = true;
        return usable;
      });
      return { list: list, failed: failed };
    }

    // Only feature rows get a drag handle, and only in Sort mode.
    function rowsHtml() {
      actionsShown = {};
      return state.rows.filter(isShown).map(function (row) {
        var view = row;
        if (row.hasChildren) {
          view = Object.assign({}, row, state.activeSeverity
            ? { hasChildren: false, collapsed: false }
            : { collapsed: !isExpanded(row) });
        }
        var actions = actionsOf(row);
        actionsShown[row.id] = actions.list;
        return Renderer.rowHtml(view, {
          openable: true,
          actions: actions.list.map(function (action) {
            return { label: action.label, busy: state.busy[busyKey(row.id, action.label)] === true };
          }),
          error: state.rowErrors[row.id] || (actions.failed ? 'Some buttons are unavailable.' : ''),
          handle: state.sorting && Renderer.dragable(row) ? HANDLE_HTML : ''
        });
      }).join('');
    }

    function paint() {
      host.root.innerHTML = topHtml() + '<div class="list-rows' + (state.sorting ? ' sorting' : '') + '">' +
        rowsHtml() + '</div>' + bottomHtml();
    }

    // Loads the counts and the first page of one filter. On failure the previous rows stay on screen.
    function load(severity) {
      var mine = ++seq;
      state.loading = 'list';
      state.wantedSeverity = severity;
      state.error = null;
      paint();
      var counts = call(function () { return adapter.fetchCounts(); }).then(asCounts);
      // The filter buttons appear as soon as the small counts are here, without waiting for the page.
      counts.then(function (value) {
        if (mine !== seq || state.loading !== 'list') return;
        state.counts = value;
        paint();
      }, function () {});
      return Promise.all([counts, fetchRows(0, severity)]).then(function (replies) {
        if (mine !== seq) return;
        var page = replies[1];
        state.counts = page.counts;   // the page's counts come from the order file it was cut from
        state.rows = page.rows;
        state.rowErrors = {};
        state.activeSeverity = severity;
        state.total = totalOf(severity);
        state.more = state.rows.length > 0 && state.rows.length < state.total;
        state.loading = null;
        paint();
      }, function () {
        if (mine !== seq) return;
        state.loading = null;
        state.error = { message: 'Could not load the list.', where: 'top', retry: function () { return load(severity); } };
        paint();
      });
    }

    function fetchNextPage() {
      if (state.loading || !state.more) return Promise.resolve();
      var mine = ++seq;
      state.loading = 'page';
      state.error = null;
      paint();
      return fetchRows(state.rows.length, state.activeSeverity).then(function (page) {
        if (mine !== seq) return;
        state.rows = state.rows.concat(page.rows);
        state.counts = page.counts;
        state.total = totalOf(state.activeSeverity);
        state.more = page.rows.length > 0 && state.rows.length < state.total;
        state.loading = null;
        paint();
      }, function () {
        if (mine !== seq) return;
        state.loading = null;
        state.error = { message: 'Could not load more rows.', where: 'bottom', retry: fetchNextPage };
        paint();
      });
    }

    function findRow(id) {
      for (var i = 0; i < state.rows.length; i++) {
        if (state.rows[i].id === id) return state.rows[i];
      }
      return null;
    }

    // The number a "BLOCKS 2.3" chip points at, or null.
    function blockedNumber(row) {
      var match = /^BLOCKS #?(\S+)$/.exec(row.chip || '');
      return match ? match[1] : null;
    }

    // A feature moves with its children and with the blocking fixes that sit directly above it.
    function blockOf(rows, feature) {
      var at = rows.indexOf(feature);
      var start = at;
      var own = String(feature.number);
      var blocksIt = function (row) {
        var n = row && row.kind === 'fix' && !row.parent ? blockedNumber(row) : null;
        return n !== null && (n === own || n.indexOf(own + '.') === 0);
      };
      for (; start > 0 && blocksIt(rows[start - 1]); start -= 1);
      return rows.slice(start, at + 1).concat(rows.filter(function (r) { return r.parent === feature.id; }));
    }

    // Top-level numbers stay with their places; children and "BLOCKS" chips follow their row.
    function renumber(rows, before) {
      var slots = before.filter(function (r) { return !r.parent; }).map(function (r) { return r.number; });
      var moved = {};
      var tops = {};
      var next = 0;
      var out = rows.map(function (row) {
        if (row.parent) return row;
        var number = slots[next++];
        moved[row.number] = number;
        tops[row.id] = number;
        return Object.assign({}, row, { number: number });
      });
      out = out.map(function (row) {
        if (!row.parent || tops[row.parent] === undefined) return row;
        var dot = String(row.number).indexOf('.');
        if (dot < 0) return row;
        var number = tops[row.parent] + String(row.number).slice(dot);
        moved[row.number] = number;
        return Object.assign({}, row, { number: number });
      });
      return out.map(function (row) {
        var n = blockedNumber(row);
        if (n === null || moved[n] === undefined) return row;
        return Object.assign({}, row, { chip: row.chip.slice(0, row.chip.length - n.length) + moved[n] });
      });
    }

    // Moves ids so that `source` sits just before `target`, or last when `target` is null.
    function moveId(ids, source, target) {
      var out = ids.filter(function (id) { return id !== source; });
      out.splice(target === null ? out.length : out.indexOf(target), 0, source);
      return out;
    }

    // Moves the dragged feature to just before the target feature (targetId null: to the end).
    // Returns false (and calls nothing) unless both rows are features.
    function drop(sourceId, targetId) {
      var source = findRow(sourceId);
      var target = targetId === null ? null : findRow(targetId);
      if (!source || sourceId === targetId || !Renderer.dragable(source)) return false;
      if (targetId !== null && (!target || !Renderer.dragable(target))) return false;
      // The end of the loaded rows is the end of the ranking only when every row is loaded.
      if (targetId === null && (state.more || state.activeSeverity)) return false;

      // Only the features on screen are sent. The host writes them back into the places they held
      // (WorkQueueListPaging.mergeFeatureOrder), so a feature on a later page keeps its rank.
      var ids = moveId(state.rows.filter(Renderer.dragable).map(function (r) { return r.id; }), sourceId, targetId);

      var previous = state.rows;
      var block = blockOf(state.rows, source);
      var rest = state.rows.filter(function (r) { return block.indexOf(r) < 0; });
      var at = target ? rest.indexOf(blockOf(state.rows, target)[0]) : rest.length;
      rest.splice.apply(rest, [at, 0].concat(block));
      state.rows = renumber(rest, state.rows);
      state.error = null;
      paint();

      // The new order is sent at once; a rejected save restores the previous order.
      return call(function () { return adapter.reorderFeatures(ids.slice()); })
        .then(null, function () {
          state.rows = previous;
          state.error = { message: 'Could not save the new order.', where: 'top',
                          retry: function () { state.error = null; return drop(sourceId, targetId); } };
          paint();
        });
    }

    function busyKey(id, label) {
      return JSON.stringify([id, label]);
    }

    // Opens a row in the host. A failure is said on the row; tapping again tries again.
    function open(row) {
      // A success redraws nothing, so an earlier failure is taken off the row before trying again.
      if (state.rowErrors[row.id]) {
        delete state.rowErrors[row.id];
        paint();
      }
      call(function () { return adapter.openRow(Object.assign({}, row)); }).then(null, function () {
        state.rowErrors[row.id] = 'Could not open this row.';
        paint();
      });
    }

    // Runs a host button once: it stays disabled until the host's promise settles.
    function runAction(row, action) {
      var key = busyKey(row.id, action.label);
      if (state.busy[key]) return;
      state.busy[key] = true;
      delete state.rowErrors[row.id];
      paint();
      call(function () { return action.run(Object.assign({}, row)); }).then(function () {
        delete state.busy[key];
        paint();
      }, function () {
        delete state.busy[key];
        state.rowErrors[row.id] = action.label + ' failed.';
        paint();
      });
    }

    // The closest element, from `el` up to the root, that carries the attribute.
    function closest(el, name) {
      for (var n = el; n && n !== host.root; n = n.parentNode) {
        if (attr(n, name) !== null) return n;
      }
      return null;
    }

    function rowIdOf(el) {
      return attr(closest(el, 'data-id'), 'data-id');
    }

    host.root.addEventListener('pointerdown', function (e) {
      dragging = attr(e.target, 'data-drag-handle') ? rowIdOf(e.target) : null;
    });
    host.root.addEventListener('pointercancel', function () { dragging = null; });
    // The release point decides the drop target: a touch keeps delivering pointerup to the element it started on.
    host.root.addEventListener('pointerup', function (e) {
      var from = dragging;
      dragging = null;
      var doc = host.root.ownerDocument;
      if (!from || !doc || typeof doc.elementFromPoint !== 'function') return;
      var under = doc.elementFromPoint(e.clientX, e.clientY);
      if (closest(under, 'data-drop')) { drop(from, null); return; }
      var to = rowIdOf(under);
      if (to) drop(from, to);
    });
    host.root.addEventListener('click', function (e) {
      if (attr(e.target, 'data-drag-handle')) return;
      var control = closest(e.target, 'data-action');
      var action = attr(control, 'data-action');
      if (action === 'retry') { if (state.error) state.error.retry(); return; }
      if (action === 'show-more') { fetchNextPage(); return; }
      if (action === 'sort') {
        state.sorting = !state.sorting;
        // Sorting is over the whole ranking, so it leaves a severity filter.
        if (state.sorting && (state.loading === 'list' ? state.wantedSeverity : state.activeSeverity)) load(null);
        else paint();
        return;
      }
      var chip = closest(e.target, 'data-severity');
      if (chip) {
        var severity = attr(chip, 'data-severity');
        state.sorting = false;
        load(severity === 'none' ? null : severity);
        return;
      }
      var row = findRow(rowIdOf(e.target));
      if (!row) return;
      if (action === 'open') { open(row); return; }
      if (action === 'row-action') {
        var button = (actionsShown[row.id] || [])[Number(attr(control, 'data-index'))];
        if (button) runAction(row, button);
        return;
      }
      // Anywhere else on the row: a parent opens and closes, any other row opens in the host.
      if (row.hasChildren && !state.activeSeverity) {
        expanded[row.id] = !isExpanded(row);
        paint();
      } else {
        open(row);
      }
    });

    // render() loads the filter on screen again (the whole list the first time): the host calls it on its own events.
    function render() {
      return load(state.loading === 'list' ? state.wantedSeverity : state.activeSeverity);
    }

    return { render: render, drop: drop };
  }

  var api = { createListView: createListView, ADAPTER_CALLS: ADAPTER_CALLS.slice() };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.ListView = api;
})();
