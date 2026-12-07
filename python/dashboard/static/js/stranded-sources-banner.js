// Stranded sources banner: a warning at the top of the Workers tab when queued work is not being worked (2026-12-07: the owner's brain dumps sat
// unsorted for a day with nothing on the dashboard saying so). Rows come from GET /api/lanes/stranded-sources (routes/stranded_sources.py,
// src/stranded-sources.js). Shown: every 'no-lane' row (no claiming lane takes that task source) and every 'stalled' row of a watched source
// (STRANDED_WATCH_SOURCES, default brain_dump_sort); other stalled sources only add to a count line. Hidden when there is nothing to show.
// The route can take tens of seconds, so renderWorkers starts the fetch without waiting and the banner fills its slot when the answer comes;
// the 5s poll only redraws the last answer. Loaded as a plain <script> after workers-tab.js in index.html.

var strandedSourcesLastHtml = '';
var strandedSourcesInFlight = false;

function strandedSourcesEsc(value) {
  if (value == null) return '';
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function strandedSourcesAge(h) {
  if (typeof h !== 'number' || !isFinite(h)) return 'never in the history read';
  if (h < 48) return Math.round(h) + 'h ago';
  return Math.round(h / 24) + 'd ago';
}

// Pure: the banner HTML from an /api/lanes/stranded-sources body. '' when nothing to show.
function buildStrandedSourcesHtml(body) {
  var rows = body && Array.isArray(body.rows) ? body.rows : [];
  var shown = [];
  var others = 0;
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i] || {};
    if (r.kind === 'no-lane' || (r.kind === 'stalled' && r.watched)) shown.push(r); else if (r.kind === 'stalled') others++;
  }
  if (!shown.length) return '';
  var items = '';
  for (var j = 0; j < shown.length; j++) {
    var s = shown[j];
    var what = s.kind === 'no-lane'
      ? 'no running lane takes this source (switched off, stale, or its taskClasses list leaves it out)'
      : 'not worked: last draft attempt ' + strandedSourcesAge(s.lastAttemptAgeH) + '; lanes that could take it: ' + (s.lanes || []).join(', ');
    items += '<li data-stranded-source="' + strandedSourcesEsc(s.source) + '" data-stranded-kind="' + strandedSourcesEsc(s.kind) + '">' +
      '<b>' + strandedSourcesEsc(s.source) + '</b> · ' + strandedSourcesEsc(s.count) + ' waiting, oldest ' + strandedSourcesEsc(strandedSourcesAge(s.oldestAgeH).replace(' ago', '')) +
      ' · ' + strandedSourcesEsc(what) + '</li>';
  }
  var more = others ? '<div style="font-size:12px;margin-top:4px">' + others + ' other task source' + (others === 1 ? ' is' : 's are') + ' stalled too (not watched).</div>' : '';
  return '<div class="stranded-sources-banner" style="margin-bottom:12px;padding:8px 12px;background:rgba(224,96,64,.1);border:1px solid var(--warn);border-radius:6px;">' +
    '<div style="font-weight:600;font-size:12px;color:var(--warn);margin-bottom:4px">Queued work nobody is working</div>' +
    '<ul style="margin:0;padding-left:18px;font-size:12px;line-height:1.6;overflow-wrap:anywhere">' + items + '</ul>' + more + '</div>';
}

// The slot renderWorkers puts at the top of the tab, holding the last answer.
function getStrandedSourcesSlotHtml() {
  return '<div id="stranded-sources-slot">' + strandedSourcesLastHtml + '</div>';
}

// Non-poll only, not awaited. Fail soft: on error the last good answer stays.
async function refreshStrandedSources(doc) {
  if (strandedSourcesInFlight) return;
  strandedSourcesInFlight = true;
  try {
    var resp = await fetch('/api/lanes/stranded-sources');
    if (!resp.ok) return;
    strandedSourcesLastHtml = buildStrandedSourcesHtml(await resp.json());
    var d = doc || (typeof document !== 'undefined' ? document : null);
    var slot = d && d.getElementById('stranded-sources-slot');
    if (slot) slot.innerHTML = strandedSourcesLastHtml;
  } catch (e) {
    // keep the last good answer
  } finally {
    strandedSourcesInFlight = false;
  }
}
