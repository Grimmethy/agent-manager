// Row model of the work queue: order file rows in, display rows out. Pure and synchronous: no I/O, no clock, no state.
// Classic script with a dual-mode export: `WorkQueueRows` in a browser, module.exports in node.
(function () {
  'use strict';

  var KINDS = ['feature', 'fix', 'task', 'lane', 'hub', 'adhoc'];
  var COLOURS = ['red', 'orange', 'yellow', 'muted'];
  var IN_REVIEW = ['review', 'approved', 'waiting-merge'];

  function isId(v) { return typeof v === 'string' && v !== ''; }
  function absent(v) { return v === undefined || v === null; }

  // The ids a row blocks: the `blocks` field is one id or a list of ids.
  function blockedIds(row) {
    return [].concat(absent(row.blocks) ? [] : row.blocks).filter(isId);
  }

  function isReadable(row) {
    if (!row || typeof row !== 'object' || !isId(row.id) || !isId(row.kind)) return false;
    if (!absent(row.parent) && !isId(row.parent)) return false;
    if (!absent(row.severity) && row.severity !== 'none' && COLOURS.indexOf(row.severity) < 0) return false;
    if (!absent(row.reason) && typeof row.reason !== 'string') return false;
    if (!absent(row.number) && !/^\d+(\.\d+)?$/.test(String(row.number))) return false;
    return absent(row.blocks) || [].concat(row.blocks).every(isId);
  }

  // The colour of a row, or null for the plain feature look. The overseer's `severity` wins ('none' means plain);
  // only a row without one is judged here, from: critical, premium, blocksTopRanked, stageCannotComplete, status, blocks.
  function severityOf(row) {
    if (!row || typeof row !== 'object') return null;
    if (!absent(row.severity)) return COLOURS.indexOf(row.severity) < 0 ? null : row.severity;
    if (IN_REVIEW.indexOf(row.status) >= 0) return 'muted';
    if (row.critical === true) return 'red';
    if (row.premium === true && (row.blocksTopRanked === true || row.stageCannotComplete === true)) return 'red';
    if (row.premium === true && blockedIds(row).length > 0) return 'orange';
    return row.kind === 'fix' ? 'yellow' : null;
  }

  // `target` is the display row this one blocks, when it is in the list.
  function chipFor(severity, row, target) {
    if (severity === 'muted') return 'IN REVIEW';
    // Nested rows read "BLOCKS 2.3"; a top-level one reads "BLOCKS #1" when red and "BLOCKS 3" otherwise.
    if (target) return 'BLOCKS ' + (severity === 'red' && target.depth === 0 ? '#' : '') + target.number;
    if (severity === 'red') return row.critical === true ? 'CRITICAL' : 'BLOCKING';
    if (severity === 'orange') return 'BLOCKING';
    return severity === 'yellow' ? 'FRICTION' : null;
  }

  // rows: the work-queue order file rows {id, kind, parent, number, severity, reason, blocks}, in file order.
  // order: optional ranked feature ids (features/order.json); listed features swap places among themselves only.
  // A row whose kind is not one of KINDS keeps its place and its kind but is neutral: no colour and no chip.
  // Returns {rows: display rows, in display order, note: {malformed: count, unmapped_kind: count}}.
  function buildRows(input) {
    var source = input && Array.isArray(input.rows) ? input.rows : [];
    var ranked = input && Array.isArray(input.order) ? input.order : [];
    var note = { malformed: 0, unmapped_kind: 0 };
    var byId = new Map();

    var entries = source.map(function (row) {
      var readable = isReadable(row);
      if (readable && byId.has(row.id)) readable = false; // a repeated id: the first one keeps it
      var entry = { row: readable ? row : {}, id: row && isId(row.id) ? row.id : null, plain: !readable, children: [], blockers: [] };
      if (readable) byId.set(row.id, entry);
      else note.malformed += 1;
      entry.unmapped = readable && KINDS.indexOf(row.kind) < 0;
      if (entry.unmapped) note.unmapped_kind += 1;
      return entry;
    });

    var rankOf = function (e) { return ranked.indexOf(e.id); };
    var isRanked = function (e) { return e.row.kind === 'feature' && rankOf(e) >= 0; };
    var sorted = entries.filter(isRanked).sort(function (a, b) { return rankOf(a) - rankOf(b); });
    var next = 0;
    entries = entries.map(function (e) { return isRanked(e) ? sorted[next++] : e; });

    // Nest rows under their feature. A row that blocks another one present stays top-level.
    entries.forEach(function (e) {
      var target = blockedIds(e.row).map(function (id) { return byId.get(id); }).filter(function (t) { return t && t !== e; });
      if (e.row.kind === 'fix') e.targets = target;
      var parent = byId.get(e.row.parent);
      if (parent && parent !== e && parent.row.kind === 'feature' && e.row.kind !== 'feature' && !(e.targets && e.targets.length)) {
        e.parent = parent;
        parent.children.push(e);
      }
    });

    // A blocking fix goes directly above the top-level row holding the first thing it blocks (in list order).
    var position = new Map(entries.map(function (e, i) { return [e, i]; }));
    var placeOf = function (t) { return position.get(t.parent || t); };
    entries.forEach(function (e) {
      if (!e.targets || !e.targets.length) return;
      e.target = e.targets.slice().sort(function (a, b) { return placeOf(a) - placeOf(b) || position.get(a) - position.get(b); })[0];
      (e.target.parent || e.target).blockers.push(e);
    });

    // Numbering starts at the lowest top-level number given, so a later page of the file keeps its numbers.
    var given = entries.filter(function (e) { return !e.parent && !absent(e.row.number); })
      .map(function (e) { return Number(e.row.number); })
      .filter(function (n) { return Number.isInteger(n) && n > 0; });
    var number = given.reduce(function (a, b) { return Math.min(a, b); }, Infinity);
    if (number === Infinity) number = 1;

    var shown = new Set();
    var list = [];
    function show(e, text, depth) {
      var out = {
        id: e.id,
        kind: e.plain ? 'feature' : e.row.kind,
        parent: depth ? e.parent.id : null,
        number: text,
        depth: depth,
        severity: e.unmapped ? null : severityOf(e.row),
        chip: null,
        reason: typeof e.row.reason === 'string' ? e.row.reason : '',
        name: typeof e.row.name === 'string' ? e.row.name : '',
        collapsed: false,
        hasChildren: e.children.length > 0
      };
      if (!absent(e.row.status)) out.status = e.row.status;
      e.out = out;
      list.push(out);
      return out;
    }
    function place(e) {
      if (shown.has(e)) return; // also ends a loop of rows blocking each other
      shown.add(e);
      e.blockers.forEach(place);
      var top = show(e, String(number++), 0);
      var hot = false;
      e.children.forEach(function (child, i) {
        shown.add(child);
        var severity = show(child, top.number + '.' + (i + 1), 1).severity;
        if (severity === 'red' || severity === 'orange') hot = true;
      });
      top.collapsed = e.children.length > 0 && !hot;
    }
    // A blocking fix is placed by the row it blocks; the second pass picks up fixes that only block each other.
    entries.forEach(function (e) { if (!e.parent && !e.target) place(e); });
    entries.forEach(function (e) { if (!e.parent) place(e); });

    entries.forEach(function (e) {
      e.out.chip = chipFor(e.out.severity, e.row, e.target && e.target.out);
    });
    return { rows: list, note: note };
  }

  var api = { buildRows: buildRows, severityOf: severityOf, chipFor: chipFor };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.WorkQueueRows = api;
})();
