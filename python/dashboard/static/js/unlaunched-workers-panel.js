// Unlaunched-workers card for the Workers tab (step 5 of 5): built triggers and workers that nothing launches, plus the ones deliberately switched off.
// Reads GET /api/workers/unlaunched (routes/unlaunched_workers.py): {items: [{plugin, script, state: 'unlaunched' | 'off', since, reason}]}.
// Event, not poll: refreshUnlaunchedCard() runs once per non-poll Workers render (the tab opening). It has no timer.
// A plain global <script> (no require/module.exports), loaded by index.html after cloud-spend-panel.js. renderWorkers() appends renderUnlaunchedSection().
// buildUnlaunchedHtml is a pure string builder, so it is unit-testable in a bare vm context.

let unlaunchedCardState = { status: 'idle' };

function unlaunchedEsc(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function unlaunchedSince(value) {
  return value ? unlaunchedEsc(value) : 'unknown';
}

// Pure: card state -> html. state is {status: 'idle' | 'loading' | 'ok' | 'error', items?, error?}.
function buildUnlaunchedHtml(state) {
  const box = 'padding:12px 16px; background:var(--panel); border:1px solid var(--border); border-radius:8px; margin:12px 0; min-width:0; max-width:100%; box-sizing:border-box;';
  const rowStyle = 'margin-top:6px; overflow-wrap:anywhere; word-break:normal; min-width:0;';
  const open = '<div id="unlaunched-workers-card" style="' + box + '">';
  if (!state || state.status === 'idle' || state.status === 'loading') {
    return open + '<div style="font-weight:600">Built, not running</div>'
      + '<div class="meta" style="margin-top:4px">Checking…</div></div>';
  }
  if (state.status === 'error') {
    return open + '<div style="font-weight:600">Built, not running</div>'
      + '<div class="meta" style="margin-top:4px; overflow-wrap:anywhere">could not check: ' + unlaunchedEsc(state.error) + '</div></div>';
  }
  const items = Array.isArray(state.items) ? state.items.filter((i) => i && typeof i === 'object') : [];
  const live = items.filter((i) => i.state !== 'off');
  const off = items.filter((i) => i.state === 'off');
  const head = '<div style="font-weight:600">Built, not running <span class="badge warn" style="margin-left:6px">' + live.length + '</span></div>';
  let body = '';
  if (live.length === 0) {
    body = '<div class="meta" style="margin-top:4px">All built triggers are launched</div>';
  } else {
    body = live.map((i) => '<div class="unlaunched-row" style="' + rowStyle + '">'
      + '<span>' + unlaunchedEsc(i.plugin) + ' · ' + unlaunchedEsc(i.script) + '</span>'
      + ', built not running since ' + unlaunchedSince(i.since) + '</div>').join('');
  }
  let offHtml = '';
  if (off.length > 0) {
    offHtml = '<details style="margin-top:8px"><summary>' + 'switched off (' + off.length + ')' + '</summary>'
      + off.map((i) => '<div class="unlaunched-off-row" style="' + rowStyle + '">'
        + unlaunchedEsc(i.plugin) + ' · ' + unlaunchedEsc(i.script)
        + ' -- reason: ' + (i.reason ? unlaunchedEsc(i.reason) : 'unknown')
        + ', since ' + unlaunchedSince(i.since) + '</div>').join('')
      + '</details>';
  }
  return open + head + body + offHtml + '</div>';
}

// What renderWorkers() appends: the card as it stands now (its own element is repainted in place by paintUnlaunchedCard).
function renderUnlaunchedSection() {
  return buildUnlaunchedHtml(unlaunchedCardState);
}

// Fetch once per non-poll Workers render, fail soft: a failure becomes the error state, nothing else on the tab changes.
async function refreshUnlaunchedCard() {
  unlaunchedCardState = { status: 'loading' };
  try {
    const res = await fetch('/api/workers/unlaunched');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const body = await res.json();
    // The route answers HTTP 200 with {error} when the detector cannot run; that is a failed check, not an empty list.
    if (body && body.error) throw new Error(String(body.error));
    unlaunchedCardState = { status: 'ok', items: Array.isArray(body && body.items) ? body.items : [] };
  } catch (e) {
    unlaunchedCardState = { status: 'error', error: e && e.message ? e.message : String(e) };
  }
  paintUnlaunchedCard();
}

// Repaint only the card element, so a finished fetch never forces a full Workers redraw.
function paintUnlaunchedCard() {
  if (typeof document === 'undefined' || !document.getElementById) return;
  const el = document.getElementById('unlaunched-workers-card');
  if (el) el.outerHTML = buildUnlaunchedHtml(unlaunchedCardState);
}
