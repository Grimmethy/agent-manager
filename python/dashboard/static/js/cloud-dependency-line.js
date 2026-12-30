// Cloud-dependency line and list rows: pure builders for the phone-view strip.
// Plain global script (no module, no require). No timers: it runs once per route response.
// Loaded as a plain <script> from index.html.

function cloudDependencyEsc(value) {
  if (value == null) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// The one-line summary, matching the server line. Unknown when the ledger could not be read.
function cloudDependencyLine(summary) {
  if (!summary || summary.unknown) return 'cloud-dependent: unknown';
  return 'cloud-dependent: ' + summary.call_sites + ' call sites \u00b7 ' + summary.promoted_this_week + ' promoted this week';
}

function cloudDependencyYesNo(value) {
  if (value === undefined || value === null) return '';
  return value ? 'yes' : 'no';
}

function cloudDependencyTrials(value) {
  if (value === undefined || value === null || value === '') return '';
  var n = Math.floor(Number(value));
  if (!isFinite(n)) return '';
  if (n < 0) n = 0;
  if (n > 3) n = 3;
  return n + '/3';
}

// One link-only row per call site. Returns '' when there is nothing to show.
function cloudDependencyRows(summary) {
  if (!summary || summary.unknown) return '';
  var rows = summary.rows;
  if (!rows || !rows.length) return '';
  var items = '';
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i] || {};
    var task = r.size_reduction_task || '';
    var stage = r.size_reduction_stage || '';
    var taskHtml = task
      ? '<a href="#" data-open-task-anywhere="' + cloudDependencyEsc(task) + '">' + cloudDependencyEsc(task) + '</a>'
      : '';
    items += '<li class="cloud-dependency-row">' +
      '<span>' + cloudDependencyEsc(r.what_it_is) + '</span>' +
      ' · <span>model ' + cloudDependencyEsc(r.model) + '</span>' +
      ' · <span>uses this week ' + cloudDependencyEsc(r.uses_this_week) + '</span>' +
      ' · <span>size reduction ' + taskHtml + (stage ? ' (' + cloudDependencyEsc(stage) + ')' : '') + '</span>' +
      ' · <span>local trials passed ' + cloudDependencyEsc(cloudDependencyTrials(r.local_trials_passed)) + '</span>' +
      ' · <span>local-capable ' + cloudDependencyEsc(cloudDependencyYesNo(r.local_capable)) + '</span>' +
      '</li>';
  }
  return '<ul class="cloud-dependency-list">' + items + '</ul>';
}
