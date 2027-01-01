'use strict';

// The "Work queue" page of the dashboard's Queue group (Feature Forge entry work-queue-data-and-page, FF-5 and FF-6): every task in one list with the
// overseer's numbers, nesting and severity colours, drawn by the work-queue module through work-queue-host.js, with the queue filter buttons and a search
// above it. The old queue tab names open this page with their filter on. A plain global <script> with a dual-mode export for node tests. renderMain() calls
// workQueueRedirect() first and renderWorkQueueTab() when the page is opened and on the dashboard's queue events; there is no timer and no poll. A row's Pin
// button opens a small form at the bottom of the screen (FF-6); saving it posts to /api/work-queue/pin and draws the list again. The Triage filter adds the
// group picker and bulk actions of work-queue-triage.js above the list.

(function () {
  var FRAME = 'data-work-queue-page';
  var SAVED = 'agentManagerWorkQueueView';
  // The module's filter keys (queue-filter.js) with the names the old tabs had. `table` is the old tab that still draws the full table.
  var FILTERS = [
    ['pending', 'Pending'], ['drafting', 'Drafting'], ['review', 'Review'], ['approved', 'Approved'], ['blocked', 'Blocked'],
    ['needs-clarification', 'Needs Clarification'], ['coordinating', 'Hub Tasks'], ['awaiting-confirm', 'Awaiting confirm'], ['done', 'Done'],
    ['adhoc', 'Adhoc'], ['fixes', 'Fixes'], ['triage', 'Triage']
  ];
  var OLD_TABS = ['pending', 'drafting', 'review', 'approved', 'blocked', 'needs-clarification', 'coordinating', 'awaiting-confirm', 'done', 'adhoc'];
  var CSS = '.wq-bar{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:8px}.wq-bar button{min-height:40px}.wq-bar button[aria-pressed="true"]{outline:2px solid var(--link);font-weight:600}' +
    '.wq-scroll{flex-wrap:nowrap;overflow-x:auto;-webkit-overflow-scrolling:touch;touch-action:pan-x;scrollbar-width:thin}.wq-scroll button{flex:0 0 auto;white-space:nowrap}' +
    '.wq-search{width:100%;box-sizing:border-box;min-height:40px;margin-bottom:8px}' +
    '.wq-pin{position:fixed;left:0;right:0;bottom:0;z-index:40;box-sizing:border-box;max-height:80vh;overflow:auto;padding:12px;background:var(--panel,var(--bg,#fff));' +
    'color:var(--text);border-top:2px solid var(--link)}.wq-pin input{display:block;width:100%;box-sizing:border-box;min-height:40px;margin:4px 0 8px}' +
    '.wq-pin button{min-height:40px;margin-right:6px}' +
    '.wq-preview{max-height:45vh;overflow:auto;overflow-wrap:anywhere;margin:6px 0}.wq-preview label{display:block;min-height:40px}' +
    '.wq-triage button{min-height:40px;margin-right:6px}';
  var page = null; // {frame, noteEl, listEl, view, key}: kept while its elements are still the ones on screen
  var tableTab = null; // the old tab whose own table is on screen
  var askedTable = null; // the table the page just asked for

  function filterName(key) {
    var found = FILTERS.filter(function (f) { return f[0] === key; })[0];
    return found ? found[1] : '';
  }

  function cleanView(view) {
    var v = view || {};
    var clean = { filter: filterName(v.filter) ? v.filter : null, q: typeof v.q === 'string' ? v.q.trim() : '', project: v.project === 'active' ? 'active' : 'all' };
    if (clean.filter === 'triage' && typeof v.group === 'string' && v.group) clean.group = v.group;
    return clean;
  }

  function loadView(storage) {
    try { return cleanView(JSON.parse(storage.getItem(SAVED))); } catch (e) { return cleanView(null); }
  }

  function saveView(storage, view) {
    try { storage.setItem(SAVED, JSON.stringify(view)); } catch (e) { /* a full or blocked store only loses the choice on reload */ }
  }

  // What an old tab name opens: its filter over the active project's tasks, as the tab listed them. A name that is no filter opens every row.
  function viewOfTab(key) {
    return filterName(key) ? { filter: key, q: '', project: 'active' } : { filter: null, q: '', project: 'all' };
  }

  // What the page says above the list: a failed request's message, an empty view's name, and how many rows of the loaded page were shown with less than the
  // full data.
  function noteText(note, failure, empty) {
    var parts = [];
    if (failure) parts.push(failure);
    if (empty) parts.push(empty);
    if (note) {
      if (note.pins) parts.push('Pins not shown: ' + note.pins);
      if (note.withoutFields) parts.push(note.withoutFields + ' without the friction fields (shown plain)');
      if (note.noRecord) parts.push(note.noRecord + ' without a task record or entry');
      if (note.unreadable) parts.push(note.unreadable + ' with an unreadable record');
      if (note.malformed) parts.push(note.malformed + ' unreadable rows in the order file');
    }
    return parts.join('. ');
  }

  function emptyText(view) {
    var where = view.filter ? ' for the ' + filterName(view.filter) + ' filter' : '';
    return view.q ? 'No rows' + where + ' match "' + view.q + '"' : 'No rows' + where;
  }

  // The fallback when the list view cannot start: the first page as plain rows, number and title, with the reason above it.
  async function plainList(deps, listEl, noteEl, why) {
    var note = 'The work queue list could not start (' + why + '). Showing a plain list.';
    noteEl.textContent = note;
    try {
      var res = await deps.fetch('/api/work-queue');
      var body = await res.json();
      if (!res.ok) throw new Error((body && (body.error || body.description)) || String(res.status));
      listEl.textContent = '';
      body.rows.forEach(function (row) {
        var line = deps.document.createElement('div');
        line.textContent = (row.number ? '#' + row.number : 'Waiting') + ' ' + row.title + (row.status ? ' · ' + row.status : '') + (row.chip ? ' [' + row.chip + ']' : '');
        listEl.appendChild(line);
      });
      if (body.totalCount > body.rows.length) noteEl.textContent = note + ' First ' + body.rows.length + ' of ' + body.totalCount + ' rows.';
    } catch (e) {
      deps.log('work queue: ' + e.message);
      noteEl.textContent = note + ' It could not be loaded either: ' + e.message;
    }
  }

  // The filter buttons with their counts, the project choice and the search box. Built once per page; `update` writes the counts and what is pressed.
  function buildBar(deps, state, choose) {
    var doc = deps.document;
    function make(tag, className, text) {
      var el = doc.createElement(tag);
      if (className) el.className = className;
      if (text) el.textContent = text;
      return el;
    }
    function button(parent, text, onClick) {
      var b = make('button', 'secondary', text);
      b.type = 'button';
      b.onclick = onClick;
      parent.appendChild(b);
      return b;
    }
    var box = make('div');
    var style = make('style', '', CSS);
    var search = make('input', 'wq-search');
    search.type = 'search';
    search.placeholder = 'Search the work queue';
    search.setAttribute('aria-label', 'Search the work queue');
    search.value = state.view.q;
    search.onchange = function () { return choose({ q: search.value }); };
    var filters = make('div', 'wq-bar wq-scroll');
    var buttons = [['', 'All']].concat(FILTERS).map(function (f) {
      var key = f[0] || null;
      return { key: key, label: f[1], el: button(filters, f[1], function () { return choose({ filter: key }); }) };
    });
    var scope = make('div', 'wq-bar wq-scroll');
    var scopes = [['all', 'All projects'], ['active', 'This project']].map(function (s) {
      return { key: s[0], el: button(scope, s[1], function () { return choose({ project: s[0] }); }) };
    });
    var table = button(scope, '', function () { return deps.openTable(state.view.filter); });
    [style, search, filters, scope].forEach(function (el) { box.appendChild(el); });

    function update(counts) {
      buttons.forEach(function (b) {
        var count = counts ? counts[b.key || 'all'] : undefined;
        b.el.textContent = count === undefined ? b.label : b.label + ' ' + count;
        b.el.setAttribute('aria-pressed', String(state.view.filter === b.key));
      });
      scopes.forEach(function (s) { s.el.setAttribute('aria-pressed', String(state.view.project === s.key)); });
      var tabbed = !!deps.openTable && OLD_TABS.indexOf(state.view.filter) >= 0;
      table.hidden = !tabbed;
      table.textContent = tabbed ? 'Open the ' + filterName(state.view.filter) + ' table' : '';
    }
    return { box: box, update: update };
  }

  // The pin form. open(row) fills it for one row; saved() runs after the server took the change.
  function pinSheet(deps, saved) {
    var doc = deps.document;
    function make(tag, text, parent) {
      var el = doc.createElement(tag);
      if (text) el.textContent = text;
      if (parent) parent.appendChild(el);
      return el;
    }
    var box = make('div');
    box.className = 'wq-pin';
    box.hidden = true;
    var title = make('div', '', box);
    var numberLabel = make('label', 'Pin to number', box);
    var number = make('input', '', numberLabel);
    number.type = 'number';
    number.min = '1';
    number.inputMode = 'numeric';
    var noteLabel = make('label', 'Note (optional)', box);
    var note = make('input', '', noteLabel);
    note.type = 'text';
    var said = make('div', '', box);
    said.setAttribute('role', 'alert');
    var row = null;
    function button(text, onClick) {
      var b = make('button', text, box);
      b.type = 'button';
      b.className = 'secondary';
      b.onclick = onClick;
      return b;
    }
    async function send(value) {
      said.textContent = '';
      try {
        var res = await deps.fetch('/api/work-queue/pin', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: row.id, number: value, note: note.value })
        });
        var body = await res.json();
        if (!res.ok || !body.ok) throw new Error(body.error || body.description || String(res.status));
      } catch (e) {
        said.textContent = 'Not saved: ' + e.message;
        deps.log('work queue pin: ' + e.message);
        return;
      }
      box.hidden = true;
      return saved();
    }
    button('Save', function () {
      var value = Number(number.value);
      if (!Number.isInteger(value) || value < 1) { said.textContent = 'Give a whole number, 1 or more.'; return; }
      return send(value);
    });
    var unpin = button('Unpin', function () { return send(null); });
    button('Cancel', function () { box.hidden = true; });
    return {
      box: box,
      open: function (asked) {
        row = asked;
        title.textContent = (row.title || row.name || row.id) + (row.number ? ' (now #' + row.number + ')' : ' (waiting, no number)');
        number.value = row.pinned ? String(row.pinned) : (/^[0-9]+$/.test(String(row.number)) ? String(row.number) : '');
        note.value = row.pinNote || '';
        said.textContent = '';
        unpin.hidden = !row.pinned;
        box.hidden = false;
      }
    };
  }

  // deps: { document, main, fetch, host (WorkQueueHost), openTask, openFeature, openTable(key), act(kind, row), storage, log }
  function showWorkQueue(deps) {
    var view = loadView(deps.storage);
    var key = JSON.stringify(view);
    if (page && page.view && page.key === key && deps.main.contains(page.frame)) return page.view.render();

    var doc = deps.document;
    var frame = doc.createElement('div');
    frame.setAttribute(FRAME, '1');
    var noteEl = doc.createElement('div');
    noteEl.className = 'meta';
    noteEl.setAttribute('role', 'status');
    var listEl = doc.createElement('div');
    var state = { view: view, counts: page ? page.counts : null };
    var bar = buildBar(deps, state, function (change) {
      var next = cleanView(Object.assign({}, state.view, change));
      saveView(deps.storage, next);
      return showWorkQueue(deps);
    });
    frame.appendChild(bar.box);
    var triage = null;
    if (view.filter === 'triage' && deps.triage) {
      triage = deps.triage.triagePanel({
        document: doc, fetch: deps.fetch, group: view.group || '', project: view.project, log: deps.log,
        choose: function (group) { saveView(deps.storage, cleanView(Object.assign({}, state.view, { group: group }))); return showWorkQueue(deps); },
        done: function () { return mine.view && mine.view.render(); }
      });
      frame.appendChild(triage.box);
    }
    frame.appendChild(noteEl);
    frame.appendChild(listEl);
    var sheet = pinSheet(deps, function () { return mine.view && mine.view.render(); });
    frame.appendChild(sheet.box);
    deps.main.textContent = '';
    deps.main.appendChild(frame);
    var mine = page = { frame: frame, noteEl: noteEl, listEl: listEl, view: null, key: key, counts: state.counts };
    bar.update(mine.counts);

    var lastNote = null;
    var failure = '';
    var empty = '';
    var show = function () { noteEl.textContent = noteText(lastNote, failure, empty); };
    try {
      var adapter = deps.host.createWorkQueueAdapter({
        fetch: deps.fetch,
        openTask: deps.openTask,
        openFeature: deps.openFeature,
        act: deps.act,
        pin: sheet.open,
        onTriage: function (answer) { if (triage) triage.update(answer); },
        view: function () { return view; },
        onFilterCounts: function (counts) { mine.counts = counts; bar.update(counts); },
        onTotal: function (total) { empty = total === 0 ? emptyText(view) : ''; show(); },
        onNote: function (note) { lastNote = note; failure = ''; show(); },
        onError: function (message) { failure = message; deps.log('work queue: ' + message); show(); }
      });
      mine.view = deps.host.mountWorkQueue(listEl, adapter);
    } catch (e) {
      deps.log('work queue: ' + e.message);
      return plainList(deps, listEl, noteEl, e.message);
    }
    return mine.view.render();
  }

  // What a row button does: the same confirmed request its old queue tab sent, on the row's own project.
  function actOnRow(deps, kind, row) {
    var id = row.id;
    var where = row.project ? ' in ' + row.project : '';
    if (kind === 'discuss') return Promise.resolve(deps.openTask(id)).then(function () { return deps.discuss(id); });
    var say = {
      archive: "Archive '" + id + "'" + where + '? This frees up its underlying item for reconsideration but does not apply anything.',
      reject: "Reject '" + id + "'" + where + '? This holds it aside without ever drafting it -- the original brain-dump entry is unaffected.',
      requeue: "Requeue '" + id + "'" + where + ' for a fresh draft? This resets its retry history.',
      done: "Mark '" + id + "' as done" + where + '? Use this when the underlying work is already finished (e.g. done by hand) -- unlike Reject, this moves it to Done and stops it from being regenerated.'
    };
    return deps.post(row.state, id, kind === 'reject' ? 'archive' : kind, say[kind], undefined, row.project);
  }

  function renderWorkQueueTab() {
    var rowDeps = {
      openTask: function (id) { return openTaskAnywhere(id); },
      discuss: function (id) { return clarifyDiscussStart(id); },
      post: function (state, id, action, message, body, project) { return postTaskAction(state, id, action, message, body, project); }
    };
    return showWorkQueue({
      document: document,
      main: document.getElementById('main'),
      fetch: function (url, options) { return fetch(url, options); },
      host: globalThis.WorkQueueHost,
      triage: globalThis.WorkQueueTriage,
      storage: localStorage,
      openTask: rowDeps.openTask,
      openFeature: function () { switchToTab('featureforge'); },
      openTable: function (key) { openTable(key, switchToTab); },
      act: function (kind, row) { return actOnRow(rowDeps, kind, row); },
      log: function (message) { console.error(message); }
    });
  }

  // True when `tab` is an old queue tab name, which opens the Work queue page with its filter instead (unless its table was asked for from that page).
  // renderMain() asks before it draws anything, so a tapped tab button, a link and the tab remembered from last time all land here.
  function redirect(tab, deps) {
    if (OLD_TABS.indexOf(tab) < 0 || tab === tableTab) return false;
    saveView(deps.storage, viewOfTab(tab));
    deps.switchToTab('workqueue');
    return true;
  }

  // switchToTab() says which tab was asked for: its table only when this page asked for it, so a later tap on the tab's name opens the filter again.
  function tabAsked(key) {
    tableTab = key === askedTable ? key : null;
    askedTable = null;
  }

  // Opens the old tab's own table (its buttons and controls the list does not carry).
  function openTable(key, go) {
    askedTable = key;
    go(key);
  }

  function workQueueRedirect(tab) {
    return redirect(tab, { storage: localStorage, switchToTab: switchToTab });
  }

  var api = { showWorkQueue: showWorkQueue, renderWorkQueueTab: renderWorkQueueTab, noteText: noteText, redirect: redirect, tabAsked: tabAsked, openTable: openTable, actOnRow: actOnRow, viewOfTab: viewOfTab, OLD_TABS: OLD_TABS, FILTERS: FILTERS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else {
    globalThis.renderWorkQueueTab = renderWorkQueueTab;
    globalThis.workQueueRedirect = workQueueRedirect;
    globalThis.workQueueTabAsked = tabAsked;
  }
})();
