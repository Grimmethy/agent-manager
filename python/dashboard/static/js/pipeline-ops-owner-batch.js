// The dead-end OWNER BATCH on the dead-end register card (FF-33): the cases every tool has given up on, grouped by cause. Loaded by index.html after
// pipeline-ops-workers-panel.js, whose poWorkerEsc / poWorkerInt / poWorkerAge it uses. The card payload (routes/deadend_owner_batch_card.py) holds the causes only; a
// cause opens on tap and fetches one page of its cases from GET /api/pipeline-ops-workers/deadend/batch. Read only. Every text from the file is data and is escaped.
// One stacked column whose lines wrap, for a 375 px screen.

// What is open, kept outside the DOM so a redraw of the Workers tab keeps it: cause -> { page, data, error }.
const poOwnerBatchOpen = {};

function poOwnerBatchLine(html) {
  return '<div class="meta" style="margin-top:2px;overflow-wrap:anywhere">' + html + '</div>';
}

function poOwnerBatchButton(attrs, label) {
  return '<button type="button" class="secondary po-batch-btn" ' + attrs + ' style="margin-top:4px;max-width:100%;white-space:normal;text-align:left;overflow-wrap:anywhere">'
    + label + '</button>';
}

function poOwnerBatchCaseHtml(c) {
  const marks = (c.new ? '<span class="badge ok">new</span> ' : '') + (c.old ? '<span class="badge warn">old</span> ' : '');
  const said = (Array.isArray(c.ran) ? c.ran : []).map((r) => poOwnerBatchLine('<strong>' + poWorkerEsc(r.tool) + ':</strong> ' + poWorkerEsc(r.said))).join('');
  return '<div style="margin-top:6px;padding-left:8px;border-left:2px solid var(--border)">'
    + poOwnerBatchLine(marks + '<strong>' + poWorkerEsc(c.title || c.key) + '</strong>')
    + poOwnerBatchLine(poWorkerEsc(c.kind) + ' · ' + poWorkerEsc(c.key) + ' · in the batch since ' + poWorkerEsc(c.batchedAt))
    + (c.question ? poOwnerBatchLine('Asked: ' + poWorkerEsc(c.question)) : '')
    + said + '</div>';
}

// The open part of one cause: the fetched page and its Previous / Next buttons.
function poOwnerBatchPageHtml(cause, open, writtenAt) {
  if (open.error) return poOwnerBatchLine('<span class="badge warn">not loaded</span> ' + poWorkerEsc(open.error))
    + poOwnerBatchButton('data-po-batch-page="' + poWorkerEsc(cause) + '" data-page="' + poWorkerInt(open.page) + '"', 'Try again');
  if (!open.data) return poOwnerBatchLine('Loading…');
  const d = open.data;
  const go = (page, label) => poOwnerBatchButton('data-po-batch-page="' + poWorkerEsc(cause) + '" data-page="' + page + '"', label);
  const changed = d.writtenAt !== writtenAt ? poOwnerBatchLine('<span class="badge warn">changed</span> The list has changed since this page was loaded.') + go(d.page, 'Reload page') : '';
  return changed + (Array.isArray(d.cases) ? d.cases : []).map(poOwnerBatchCaseHtml).join('')
    + poOwnerBatchLine('Page ' + poWorkerInt(d.page) + ' of ' + poWorkerInt(d.pages) + ' (' + poWorkerInt(d.count) + ' cases)')
    + (d.page > 1 ? go(d.page - 1, '‹ Previous') : '') + (d.page < d.pages ? ' ' + go(d.page + 1, 'Next ›') : '');
}

function poOwnerBatchHtml(b) {
  if (!b) return '';
  poOwnerBatchShown = b;
  // The whole block stops the click, so using it never opens or closes the card's history.
  const block = (html) => '<div class="po-owner-batch" style="margin-top:8px;cursor:auto" onclick="event.stopPropagation()">' + html + '</div>';
  if (b.state !== 'ok') {
    return block(poOwnerBatchLine('<span class="badge warn">no owner batch</span> ' + (b.state === 'missing' ? 'There is no owner batch file.' : 'The owner batch file cannot be read.'))
      + poOwnerBatchLine(b.lastGoodAt ? 'Last good read: ' + poWorkerEsc(b.lastGoodAt) : 'No good read since the dashboard started.'));
  }
  const aged = b.olderThanDays !== null && b.olderThanDays !== undefined;
  const groups = (Array.isArray(b.groups) ? b.groups : []).map((g) => {
    const open = poOwnerBatchOpen[g.cause];
    const label = (open ? '▾ ' : '▸ ') + poWorkerEsc(g.cause) + ': ' + poWorkerInt(g.count) + ' (' + poWorkerInt(g.new) + ' new'
      + (aged ? ', ' + poWorkerInt(g.old) + ' old' : '') + ')';
    return '<div style="margin-top:4px">' + poOwnerBatchButton('data-po-batch-cause="' + poWorkerEsc(g.cause) + '" aria-expanded="' + !!open + '"', label)
      + poOwnerBatchLine(poWorkerEsc(g.background)) + (open ? poOwnerBatchPageHtml(g.cause, open, b.writtenAt) : '') + '</div>';
  }).join('');
  const failed = b.failedCalls === null || b.failedCalls === undefined ? 'Failed tool calls: not recorded.'
    : 'Failed tool calls: ' + poWorkerInt(b.failedCalls) + ' open cases (they stay with that tool and are not in this batch).';
  return block(poOwnerBatchLine('<strong>Owner batch: ' + poWorkerInt(b.total) + ' cases every tool has given up on</strong>')
    + poOwnerBatchLine(poWorkerInt(b.new) + ' new · ' + (aged ? poWorkerInt(b.older) + ' old (more than ' + poWorkerEsc(b.olderThanDays) + ' days)' : 'no age limit is set, so none are marked old'))
    + poOwnerBatchLine(failed)
    + poOwnerBatchLine('List last changed ' + poWorkerEsc(poWorkerAge(b.writtenAgeS)) + ' ago.')
    + groups);
}

// Fetch one page and redraw only the batch blocks; the rest of the tab is left as it is.
async function poOwnerBatchLoad(cause, page, redraw) {
  const open = { page, data: null, error: null };
  poOwnerBatchOpen[cause] = open;
  redraw();
  try {
    const res = await fetch('/api/pipeline-ops-workers/deadend/batch?cause=' + encodeURIComponent(cause) + '&page=' + encodeURIComponent(page));
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (data.state !== 'ok') throw new Error('the owner batch file is ' + data.state);
    open.data = data;
  } catch (e) {
    open.error = e.message;
  }
  // A cause closed or paged again while this was loading keeps what it has now.
  if (poOwnerBatchOpen[cause] === open) redraw();
}

// The payload the block on screen was drawn from: kept so a tap can redraw it without refetching the whole tab.
let poOwnerBatchShown = null;

function wirePoOwnerBatch(root) {
  root.querySelectorAll('.po-owner-batch').forEach((el) => {
    const redraw = () => {
      // The Workers tab may have been redrawn meanwhile, so the block is looked up again.
      const now = root.querySelector('.po-owner-batch');
      if (!now || !poOwnerBatchShown) return;
      now.outerHTML = poOwnerBatchHtml(poOwnerBatchShown);
      wirePoOwnerBatch(root);
    };
    el.querySelectorAll('[data-po-batch-cause]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const cause = btn.dataset.poBatchCause;
        if (poOwnerBatchOpen[cause]) { delete poOwnerBatchOpen[cause]; redraw(); return; }
        poOwnerBatchLoad(cause, 1, redraw);
      };
    });
    el.querySelectorAll('[data-po-batch-page]').forEach((btn) => {
      btn.onclick = (e) => { e.stopPropagation(); poOwnerBatchLoad(btn.dataset.poBatchPage, Number(btn.dataset.page) || 1, redraw); };
    });
  });
}
