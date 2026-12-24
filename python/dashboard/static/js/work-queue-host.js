'use strict';

// The dashboard's host adapter for the work-queue module (static/js/work-queue/, a pinned copy of https://github.com/Grimmethy/work-queue; see its
// VERSION). Feature Forge entry work-queue-data-and-page, FF-4. A plain global <script> with a dual-mode export for node tests; it needs the four module
// scripts loaded before it. No timers and no polling: the module asks when its page renders, taps or drops.
//
// Stage 2 (FF-6) lists every task. Rows come from GET /api/work-queue (the overseer's order, then the tasks it does not name) for the page's view (a queue
// filter, a search, a project), a dragged feature is saved into Feature Forge's own order through /api/work-queue/feature-order, a tapped row opens its task
// panel or the Feature Forge tab, and a task row carries the buttons its old queue tab had. Every row, features too, has a Pin button (the owner pins it to
// a number; work-queue-page.js asks for the number), and a pinned row's line starts with PINNED #n and ends with the owner's note.

(function () {
  // The buttons a task row has in each queue folder, as its old queue tab had them. A folder not named here had none.
  var ROW_BUTTONS = {
    blocked: [['archive', 'Archive'], ['requeue', 'Requeue']],
    done: [['archive', 'Archive'], ['requeue', 'Requeue']],
    'needs-clarification': [['requeue', 'Requeue'], ['done', 'Mark done'], ['reject', 'Reject'], ['discuss', 'Discuss']]
  };
  var STYLESHEET = '/static/js/work-queue/list-view.css';
  // The module's stylesheet is written for a light page. These are the host's own rules for the dashboard: its text colour on uncoloured rows, and the
  // module's own colours on the coloured ones.
  // The last rule keeps a long name beside its number, with room for the expand and drag buttons, at phone width.
  var HOST_CSS = ':host{display:block;color:var(--text);font:inherit}.row .row-name,.row .row-number{color:inherit}.row .row-name{max-width:calc(100% - 8em)}';

  // The heading of the waiting group, drawn above its first row: the module has no group rows. '' when nothing waits.
  function waitingCss(waiting) {
    if (!waiting || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(String(waiting.first))) return '';
    return '.row[data-id="' + waiting.first + '"]::before{content:"Waiting on a question, a merge, sub-tasks or a block (' + Number(waiting.count) +
      '). No numbers.";flex:1 0 100%;padding:16px 0 4px;border-top:3px solid currentColor;font-weight:600}';
  }

  function paging() {
    return typeof globalThis.WorkQueueListPaging !== 'undefined' ? globalThis.WorkQueueListPaging : require('./work-queue/list-paging.js');
  }

  // What a row's line says: its pin, its title, its status (a fix's queue state; open or done for a feature) and the pin's note. The module has no columns for
  // the first and the last two.
  function rowLabel(row) {
    var text = row.status ? row.name + ' · ' + row.status : row.name;
    if (row.triage) text += ' · ' + row.triage.month + ' · ' + row.triage.cause;
    if (!row.pinned) return text;
    return 'PINNED #' + row.pinned + ' · ' + text + (row.pinNote ? ' · note: ' + row.pinNote : '');
  }

  // The query-string tail of the page's view: only what is set.
  function viewQuery(view) {
    var parts = [];
    if (view.filter) parts.push('filter=' + encodeURIComponent(view.filter));
    if (view.q) parts.push('q=' + encodeURIComponent(view.q));
    if (view.project && view.project !== 'all') parts.push('project=' + encodeURIComponent(view.project));
    if (view.group) parts.push('group=' + encodeURIComponent(view.group));
    return parts.join('&');
  }

  // deps: { fetch, openTask(id), openFeature(slug), onNote(note), view() -> {filter, q, project}, onFilterCounts(counts), onTotal(total), act(kind, row),
  //         pin(row), onTriage({groups, total}) }
  function createWorkQueueAdapter(deps) {
    async function call(url, options) {
      var res = await deps.fetch(url, options);
      var body = null;
      try { body = await res.json(); } catch (e) { body = null; }
      if (!res.ok || !body) {
        var message = (body && (body.error || body.description)) || (url + ' answered ' + res.status);
        if (deps.onError) deps.onError(message);
        throw new Error(message);
      }
      return body;
    }

    function severityQuery(filter) {
      return filter ? '&severity=' + encodeURIComponent(filter) : '';
    }

    function view() {
      return viewQuery(deps.view ? deps.view() : {});
    }

    function filterCounts(body) {
      if (deps.onFilterCounts && body.filterCounts) deps.onFilterCounts(body.filterCounts);
    }

    var adapter = {
      fetchPage: async function (filter, offset, limit) {
        if (offset % limit !== 0) throw new Error('the offset ' + offset + ' is not the start of a page of ' + limit);
        var tail = view();
        var body = await call('/api/work-queue?page=' + (offset / limit + 1) + '&pageSize=' + limit + severityQuery(filter) + (tail ? '&' + tail : ''));
        if (deps.onNote) deps.onNote(body.note || null);
        filterCounts(body);
        if (adapter.drawWaitingHead) adapter.drawWaitingHead(body.waiting || null);
        if (deps.onTriage && body.triage) deps.onTriage(body.triage);
        if (deps.onTotal && !filter) deps.onTotal(body.totalCount);
        return { rows: body.rows.map(function (row) { return row.status || row.pinned ? Object.assign({}, row, { name: rowLabel(row) }) : row; }), counts: body.counts };
      },
      fetchCounts: async function () {
        var tail = view();
        var body = await call('/api/work-queue/counts' + (tail ? '?' + tail : ''));
        filterCounts(body);
        return body.counts;
      },
      // `moved` holds only the features on screen: they take each other's places in the whole ranking, and every other feature keeps its own.
      reorderFeatures: async function (moved) {
        var current = (await call('/api/work-queue/feature-order')).order;
        var unranked = moved.filter(function (id) { return current.indexOf(id) < 0; });
        if (unranked.length) {
          var message = 'Not saved: ' + unranked.join(', ') + ' has no place in Feature Forge\'s order yet. Place it in Feature Forge first.';
          if (deps.onError) deps.onError(message);
          throw new Error(message);
        }
        await call('/api/work-queue/feature-order', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ order: paging().mergeFeatureOrder(current, moved) })
        });
      },
      rowActions: function (row) {
        var buttons = [];
        if (deps.act && row.kind !== 'feature') {
          buttons = ROW_BUTTONS[row.state] || [];
          // A plain requeue writes to pending/, which strands an ad-hoc task (the server refuses it too); those are answered in the task panel.
          if (row.state === 'needs-clarification' && row.adhocShaped) buttons = buttons.filter(function (b) { return b[0] !== 'requeue'; });
        }
        var actions = buttons.map(function (b) {
          return { label: b[1], run: function (now) { return deps.act(b[0], now); } };
        });
        if (deps.pin) actions.push({ label: row.pinned ? 'Change pin' : 'Pin', run: function (now) { return deps.pin(now); } });
        return actions;
      },
      openRow: function (row) {
        if (row.kind === 'feature') return deps.openFeature(row.id);
        return deps.openTask(row.id);
      }
    };
    return adapter;
  }

  // Draws the list inside `container`, in a shadow root so that the module's class names (.row, .chip) and page-wide box sizing do not meet the
  // dashboard's styles. Returns the module's view ({render, drop}).
  function mountWorkQueue(container, adapter) {
    var doc = container.ownerDocument;
    container.textContent = '';
    var frame = doc.createElement('div');
    container.appendChild(frame);
    var shadow = frame.attachShadow({ mode: 'open' });
    var link = doc.createElement('link');
    link.rel = 'stylesheet';
    link.href = STYLESHEET;
    var style = doc.createElement('style');
    style.textContent = HOST_CSS;
    var root = doc.createElement('div');
    shadow.appendChild(link);
    shadow.appendChild(style);
    var head = doc.createElement('style');
    shadow.appendChild(root);
    shadow.appendChild(head);
    adapter.drawWaitingHead = function (waiting) { head.textContent = waitingCss(waiting); };
    // The module finds the row under a finger with root.ownerDocument.elementFromPoint; inside a shadow root only the shadow root can answer that.
    Object.defineProperty(root, 'ownerDocument', { configurable: true, value: shadow });
    return globalThis.ListView.createListView({ root: root }, adapter);
  }

  var api = { createWorkQueueAdapter: createWorkQueueAdapter, mountWorkQueue: mountWorkQueue, waitingCss: waitingCss };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.WorkQueueHost = api;
})();
