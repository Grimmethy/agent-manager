// Owner-holds strip: a thin banner at the top of the Workers tab that lists tasks
// waiting for the owner (stalled ledger, needswork HOLD-FOR-OWNER, queue/awaiting-confirm,
// hub owner gates, dry-run switches). Hidden when there is nothing to show.
//
// Triggered when the Workers tab loads (called from renderWorkers). No timer, no poll.
// Loaded as a plain <script> after workers-tab.js in index.html.

// HTML-escape a string for safe insertion into innerHTML.
function ownerHoldsEsc(value) {
  if (value == null) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Format age in seconds to a human string. Returns '' for missing/invalid ages so the
// caller can skip the age clause entirely (never emit "· NaNh ago").
function fmtOwnerHoldsAge(ageS) {
  if (ageS == null || ageS <= 0) return '';
  var s = Number(ageS);
  if (!isFinite(s)) return '';
  var total = Math.floor(s);
  if (total < 60) return total + 's';
  var mins = Math.floor(total / 60);
  if (mins < 60) return mins + 'm';
  var hours = Math.floor(mins / 60);
  if (hours < 24) return hours + 'h';
  var days = Math.floor(hours / 24);
  return days + 'd';
}

// Build the HTML for the owner-holds strip banner. Pure function of the API response
// body (the shape documented in routes/owner_holds.py:build_owner_holds). Returns ''
// when there is nothing to show. Never throws.
function buildOwnerHoldsStripHtml(body) {
  if (!body || !body.configured) return '';
  var rows = body.rows;
  if (!rows || !rows.length) return '';

  var items = '';
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    var source = r.source || 'unknown';
    var taskId = r.taskId || '';
    var title = r.title || r.question || '';
    var project = r.project || '';
    var age = fmtOwnerHoldsAge(r.ageS);
    var ageClause = age ? (' · ' + age + ' ago') : '';
    var projectClause = project ? (' · ' + ownerHoldsEsc(project)) : '';
    var titleClause = title ? (' — ' + ownerHoldsEsc(title)) : '';
    items += '<li data-owner-hold-source="' + ownerHoldsEsc(source) + '">' +
      (taskId ? '<a href="#" data-open-task-anywhere="' + ownerHoldsEsc(taskId) + '">' + ownerHoldsEsc(taskId) + '</a>' : ownerHoldsEsc(source)) +
      titleClause +
      projectClause +
      ageClause +
      '</li>';
  }

  return (
    '<div class="owner-holds-strip" style="margin-bottom:12px;padding:8px 12px;background:rgba(224,169,64,.1);border:1px solid var(--warn);border-radius:6px;">' +
    '<div style="font-weight:600;font-size:12px;color:var(--warn);margin-bottom:4px">Owner holds (' + (body.total || rows.length) + ')</div>' +
    '<ul style="margin:0;padding-left:18px;font-size:12px;line-height:1.6">' + items + '</ul>' +
    '</div>'
  );
}

// Fetch /api/owner-holds and return the rendered strip HTML (or '' when empty/unavailable).
// Called from renderWorkers on Workers tab load.
async function renderOwnerHoldsStrip() {
  try {
    var resp = await fetch('/api/owner-holds');
    if (!resp.ok) return '';
    var body = await resp.json();
    return buildOwnerHoldsStripHtml(body);
  } catch (e) {
    return '';
  }
}
