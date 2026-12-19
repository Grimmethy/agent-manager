// List renderer: pure HTML builders for the unified list view.
// Classic script with a dual-mode export: globals in a browser, module.exports in node.
(function () {
  'use strict';

  var WorkQueueRows = typeof globalThis !== 'undefined' && globalThis.WorkQueueRows
    ? globalThis.WorkQueueRows
    : require('./row-model.js');

  var chipFor = WorkQueueRows.chipFor;
  var severityOf = WorkQueueRows.severityOf;

  // Escape text for safe insertion into HTML text or a quoted attribute.
  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Render a filter chip (severity key) as an HTML button.
  function chipHtml(key, label, count, active) {
    var cls = 'filter-chip' + (key === active ? ' active' : '') + (count === 0 ? ' empty' : '');
    return '<button type="button" class="' + cls + '" data-severity="' + key + '" aria-pressed="' + (key === active) + '">' +
      label + ' <span class="count">' + count + '</span></button>';
  }

  // counts: { red: N, orange: N, yellow: N, muted: N, none: N }
  // active: current active filter severity key or null
  function filterChipsHtml(counts, active) {
    var keys = ['none', 'red', 'orange', 'yellow', 'muted'];
    var labels = { none: 'All', red: 'Critical', orange: 'Blocking', yellow: 'Friction', muted: 'In Review' };
    var html = '<div class="filter-chips">';
    keys.forEach(function (key) {
      html += chipHtml(key, labels[key], counts[key] || 0, active);
    });
    html += '</div>';
    return html;
  }

  // The host's buttons and the row's last failure, or nothing.
  function actionsHtml(actions, error) {
    var html = '';
    (actions || []).forEach(function (action, i) {
      html += '<button type="button" class="row-action" data-action="row-action" data-index="' + i + '"' +
        (action.busy ? ' disabled aria-busy="true"' : '') + '>' + escapeHtml(action.label) + '</button>';
    });
    if (error) html += '<span class="row-error" role="alert">' + escapeHtml(error) + '</span>';
    return html ? '<span class="row-actions">' + html + '</span>' : '';
  }

  // Render a single display row as HTML.
  // row: { id, kind, parent, number, depth, severity, chip, reason, name, collapsed, hasChildren }
  // Uses severityOf and chipFor from WorkQueueRows to compute values if not provided.
  // parts (optional): { openable: the name is a button that opens the row, actions: [{label, busy}],
  //                     error: a failure to say on the row, handle: the drag handle's HTML }
  function rowHtml(row, parts) {
    var extra = parts || {};
    var severity = row.severity !== undefined ? row.severity : severityOf(row);
    var chip = row.chip !== undefined ? row.chip : chipFor(severity, row, null);
    var severityClass = severity ? ' severity-' + severity : '';
    var collapsedClass = row.collapsed ? ' collapsed' : '';
    var draggableClass = row.kind === 'feature' ? ' draggable' : '';
    var name = typeof row.name === 'string' ? row.name : '';
    var html = '<div class="row' + severityClass + collapsedClass + draggableClass + '" data-id="' + escapeHtml(row.id) + '" data-kind="' + escapeHtml(row.kind) + '" data-depth="' + row.depth + '"' + (row.hasChildren ? ' aria-expanded="' + (row.collapsed ? 'false' : 'true') + '"' : '') + '>';
    html += '<span class="row-number">' + escapeHtml(row.number) + '</span>';
    // A tap on a parent row opens and closes it, so a parent without a name still needs a way into the host.
    if (extra.openable && (name || row.hasChildren)) {
      html += '<button type="button" class="row-name" data-action="open">' + escapeHtml(name || 'Open') + '</button>';
    } else if (name) {
      html += '<span class="row-name">' + escapeHtml(name) + '</span>';
    }
    if (chip) {
      html += '<span class="chip">' + escapeHtml(chip) + '</span>';
    }
    if (row.hasChildren) {
      html += '<button type="button" class="row-toggle" data-action="toggle" aria-label="' +
        (row.collapsed ? 'Show items' : 'Hide items') + '">' + (row.collapsed ? '&#9656;' : '&#9662;') + '</button>';
    }
    html += actionsHtml(extra.actions, extra.error);
    html += extra.handle || '';
    html += '</div>';
    return html;
  }

  // Check if a row is draggable (only features).
  function dragable(row) {
    return !!(row && row.kind === 'feature');
  }

  var api = { filterChipsHtml: filterChipsHtml, rowHtml: rowHtml, dragable: dragable };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.WorkQueueRenderer = api;
})();
