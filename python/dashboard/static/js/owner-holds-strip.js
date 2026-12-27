// Owner-holds strip: a banner at the top of the Workers tab listing tasks that wait for the owner.
// Hidden when there is nothing to show. The fetch is driven by renderWorkers on a non-poll render
// (tab load or operator action); the 5s poll only reuses the last result. No timer, no poll.
// Loaded as a plain <script> after workers-tab.js in index.html.

// Last successfully fetched strip HTML. Kept across renders so the poll path can redraw it.
var ownerHoldsStripLastHtml = '';

function ownerHoldsStripEsc(value) {
  if (value == null) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtOwnerHoldsAge(ageS) {
  if (ageS == null || !(ageS > 0)) return '';
  var total = Math.floor(Number(ageS));
  if (!isFinite(total)) return '';
  if (total < 60) return total + 's';
  var mins = Math.floor(total / 60);
  if (mins < 60) return mins + 'm';
  var hours = Math.floor(mins / 60);
  if (hours < 24) return hours + 'h';
  return Math.floor(hours / 24) + 'd';
}

// Pure: builds the strip HTML from an /api/owner-holds body. Returns '' when nothing to show.
function buildOwnerHoldsStripHtml(body) {
  if (!body || !body.configured) return '';
  var rows = body.rows;
  if (!rows || !rows.length) return '';
  var items = '';
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i] || {};
    var source = r.source || 'unknown';
    var taskId = r.taskId || '';
    var title = r.title || r.question || '';
    var project = r.project || '';
    var age = fmtOwnerHoldsAge(r.ageS);
    items += '<li data-owner-hold-source="' + ownerHoldsStripEsc(source) + '">' +
      (taskId ? '<a href="#" data-open-task-anywhere="' + ownerHoldsStripEsc(taskId) + '">' + ownerHoldsStripEsc(taskId) + '</a>' : ownerHoldsStripEsc(source)) +
      (title ? ' — ' + ownerHoldsStripEsc(title) : '') +
      (project ? ' · ' + ownerHoldsStripEsc(project) : '') +
      (age ? ' · ' + age + ' ago' : '') +
      '</li>';
  }
  return '<div class="owner-holds-strip" style="margin-bottom:12px;padding:8px 12px;background:rgba(224,169,64,.1);border:1px solid var(--warn);border-radius:6px;">' +
    '<div style="font-weight:600;font-size:12px;color:var(--warn);margin-bottom:4px">Owner holds (' + ownerHoldsStripEsc(body.total != null ? body.total : rows.length) + ')</div>' +
    '<ul style="margin:0;padding-left:18px;font-size:12px;line-height:1.6;overflow-wrap:anywhere">' + items + '</ul>' +
    '</div>';
}

// Non-poll only (called from renderWorkers). Fail soft: on error the last good result is kept.
async function refreshOwnerHoldsStrip() {
  try {
    var resp = await fetch('/api/owner-holds');
    if (!resp.ok) return;
    ownerHoldsStripLastHtml = buildOwnerHoldsStripHtml(await resp.json());
  } catch (e) {
    // keep the last good result
  }
}

// Read by renderWorkers on every render, including the poll path. Never fetches.
function getOwnerHoldsStripHtml() {
  return ownerHoldsStripLastHtml;
}
