'use strict';

// The dashboard's host adapter for the work-queue module (static/js/work-queue/, a pinned copy of https://github.com/Grimmethy/work-queue; see its
// VERSION). Feature Forge entry work-queue-data-and-page, FF-4. A plain global <script> with a dual-mode export for node tests; it needs the four module
// scripts loaded before it. No timers and no polling: the module asks when its page renders, taps or drops.
//
// Stage 1 lists features and friction fixes. Rows come from GET /api/work-queue (the overseer's order), a dragged feature is saved into Feature Forge's
// own order through /api/work-queue/feature-order, and a tapped row opens its task panel or the Feature Forge tab.

(function () {
  var KINDS = 'feature,fix';
  var STYLESHEET = '/static/js/work-queue/list-view.css';
  // The module's stylesheet is written for a light page. These are the host's own rules for the dashboard: its text colour on uncoloured rows, and the
  // module's own colours on the coloured ones.
  // The last rule keeps a long name beside its number, with room for the expand and drag buttons, at phone width.
  var HOST_CSS = ':host{display:block;color:var(--text);font:inherit}.row .row-name,.row .row-number{color:inherit}.row .row-name{max-width:calc(100% - 8em)}';

  function paging() {
    return typeof globalThis.WorkQueueListPaging !== 'undefined' ? globalThis.WorkQueueListPaging : require('./work-queue/list-paging.js');
  }

  // What a row's line says: its title, then its status (a fix's queue state; open or done for a feature). The module has no status column of its own.
  function rowLabel(row) {
    return row.status ? row.name + ' · ' + row.status : row.name;
  }

  // deps: { fetch, openTask(id), openFeature(slug), onNote(note) }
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

    return {
      fetchPage: async function (filter, offset, limit) {
        if (offset % limit !== 0) throw new Error('the offset ' + offset + ' is not the start of a page of ' + limit);
        var body = await call('/api/work-queue?kinds=' + KINDS + '&page=' + (offset / limit + 1) + '&pageSize=' + limit + severityQuery(filter));
        if (deps.onNote) deps.onNote(body.note || null);
        return { rows: body.rows.map(function (row) { return row.status ? Object.assign({}, row, { name: rowLabel(row) }) : row; }), counts: body.counts };
      },
      fetchCounts: async function () {
        return (await call('/api/work-queue/counts?kinds=' + KINDS)).counts;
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
      // Stage 1 has no row buttons: the row's name opens it, and its actions are there.
      rowActions: function () { return []; },
      openRow: function (row) {
        if (row.kind === 'feature') return deps.openFeature(row.id);
        return deps.openTask(row.id);
      }
    };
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
    shadow.appendChild(root);
    // The module finds the row under a finger with root.ownerDocument.elementFromPoint; inside a shadow root only the shadow root can answer that.
    Object.defineProperty(root, 'ownerDocument', { configurable: true, value: shadow });
    return globalThis.ListView.createListView({ root: root }, adapter);
  }

  var api = { createWorkQueueAdapter: createWorkQueueAdapter, mountWorkQueue: mountWorkQueue };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.WorkQueueHost = api;
})();
