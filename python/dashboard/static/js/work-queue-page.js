'use strict';

// The "Work queue" page of the dashboard's Queue group (Feature Forge entry work-queue-data-and-page, FF-5): features and friction fixes in one list with the
// overseer's numbers, nesting and severity colours, drawn by the work-queue module through work-queue-host.js. A plain global <script> with a dual-mode export
// for node tests. renderMain() calls renderWorkQueueTab() when the page is opened and on the dashboard's queue events; there is no timer and no poll.

(function () {
  var FRAME = 'data-work-queue-page';
  var page = null; // {frame, noteEl, listEl, view}: kept while its elements are still the ones on screen

  // What the page says above the list: a failed request's message, and how many rows of the loaded page were shown with less than the full data.
  function noteText(note, failure) {
    var parts = [];
    if (failure) parts.push(failure);
    if (note) {
      if (note.withoutFields) parts.push(note.withoutFields + ' without the friction fields (shown plain)');
      if (note.noRecord) parts.push(note.noRecord + ' without a task record or entry');
      if (note.unreadable) parts.push(note.unreadable + ' with an unreadable record');
      if (note.malformed) parts.push(note.malformed + ' unreadable rows in the order file');
    }
    return parts.join('. ');
  }

  // The fallback when the list view cannot start: the first page as plain rows, number and title, with the reason above it.
  async function plainList(deps, listEl, noteEl, why) {
    var note = 'The work queue list could not start (' + why + '). Showing a plain list.';
    noteEl.textContent = note;
    try {
      var res = await deps.fetch('/api/work-queue?kinds=feature,fix');
      var body = await res.json();
      if (!res.ok) throw new Error((body && (body.error || body.description)) || String(res.status));
      listEl.textContent = '';
      body.rows.forEach(function (row) {
        var line = deps.document.createElement('div');
        line.textContent = '#' + row.number + ' ' + row.title + (row.status ? ' · ' + row.status : '') + (row.chip ? ' [' + row.chip + ']' : '');
        listEl.appendChild(line);
      });
      if (body.totalCount > body.rows.length) noteEl.textContent = note + ' First ' + body.rows.length + ' of ' + body.totalCount + ' rows.';
    } catch (e) {
      deps.log('work queue: ' + e.message);
      noteEl.textContent = note + ' It could not be loaded either: ' + e.message;
    }
  }

  // deps: { document, main, fetch, host (WorkQueueHost), openTask, openFeature, log }
  function showWorkQueue(deps) {
    if (page && page.view && deps.main.contains(page.frame)) return page.view.render();

    var doc = deps.document;
    var frame = doc.createElement('div');
    frame.setAttribute(FRAME, '1');
    var noteEl = doc.createElement('div');
    noteEl.className = 'meta';
    noteEl.setAttribute('role', 'status');
    var listEl = doc.createElement('div');
    frame.appendChild(noteEl);
    frame.appendChild(listEl);
    deps.main.textContent = '';
    deps.main.appendChild(frame);
    page = { frame: frame, noteEl: noteEl, listEl: listEl, view: null };

    var lastNote = null;
    var failure = '';
    var show = function () { noteEl.textContent = noteText(lastNote, failure); };
    try {
      var adapter = deps.host.createWorkQueueAdapter({
        fetch: deps.fetch,
        openTask: deps.openTask,
        openFeature: deps.openFeature,
        onNote: function (note) { lastNote = note; failure = ''; show(); },
        onError: function (message) { failure = message; deps.log('work queue: ' + message); show(); }
      });
      page.view = deps.host.mountWorkQueue(listEl, adapter);
    } catch (e) {
      deps.log('work queue: ' + e.message);
      return plainList(deps, listEl, noteEl, e.message);
    }
    return page.view.render();
  }

  function renderWorkQueueTab() {
    return showWorkQueue({
      document: document,
      main: document.getElementById('main'),
      fetch: function (url, options) { return fetch(url, options); },
      host: globalThis.WorkQueueHost,
      openTask: function (id) { return openTaskAnywhere(id); },
      openFeature: function () { switchToTab('featureforge'); },
      log: function (message) { console.error(message); }
    });
  }

  var api = { showWorkQueue: showWorkQueue, renderWorkQueueTab: renderWorkQueueTab, noteText: noteText };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.renderWorkQueueTab = renderWorkQueueTab;
})();
