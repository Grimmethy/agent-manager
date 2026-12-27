// Cloud spend panel for the Workers tab: the cloud lane's month-to-date and today's calls and tokens through its gateway (the cloud-providers repo), and whether the
// gateway is reachable. Counts only. The API-equivalent cost estimate is shown by cloud-dial-panel.js (renderCloudEstimateLine).
// A plain global <script> (no require/module.exports), loaded by index.html right after workers-tab.js, whose renderWorkers() appends renderCloudSpendSection(meter).
// `meter` is the GET /api/cloud-meter payload (routes/cloud_meter.py): {cloudLane, available, monthToDate, today, cap, provider, model, error, switchedOff}.
// Both functions are pure string builders: no DOM, no fetch, so they are unit-testable in a bare vm context.

function cloudSpendEsc(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function cloudSpendInt(n) {
  return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// One period's totals ({calls, inputTokens, outputTokens, costUsd, unpriced}) as a single line -- counts only, no price.
// Old-style meter payloads may still carry costUsd/unpriced/cap fields; they are ignored, never rendered.
function cloudSpendPeriodLine(label, totals) {
  const t = totals || {};
  return '<div style="margin-top:4px"><strong>' + cloudSpendEsc(label) + '</strong> '
    + cloudSpendInt(t.calls) + ' calls · '
    + cloudSpendInt(t.inputTokens) + ' in / ' + cloudSpendInt(t.outputTokens) + ' out tokens</div>';
}

function buildCloudSpendHtml(meter) {
  if (!meter || !meter.cloudLane) return '';
  const box = 'padding:12px 16px; background:var(--panel); border:1px solid var(--border); border-radius:8px; margin:12px 0;';
  const title = '<div style="font-weight:600">☁ Cloud spend</div>';
  if (!meter.available && meter.switchedOff) {
    return '<div id="cloud-spend-panel" style="' + box + '">' + title
      + '<div class="meta" style="margin-top:4px">Cloud lane switched off -- no spend is being recorded. Turn the cloud worker back on and start the cloud-providers plugin to see spend.</div></div>';
  }
  if (!meter.available) {
    const why = meter.error ? ' (' + cloudSpendEsc(meter.error) + ')' : '';
    return '<div id="cloud-spend-panel" style="' + box + '">' + title
      + '<div class="meta" style="margin-top:4px">Cloud gateway not reachable' + why + '. Start the cloud-providers plugin to see spend.</div></div>';
  }
  const source = [meter.provider, meter.model].filter(Boolean).map(cloudSpendEsc).join(' · ');
  return '<div id="cloud-spend-panel" style="' + box + '">' + title
    + (source ? '<div class="meta" style="margin-top:4px">' + source + '</div>' : '')
    + cloudSpendPeriodLine('Month to date', meter.monthToDate)
    + cloudSpendPeriodLine('Today', meter.today)
    + '</div>';
}

// What renderWorkers() appends: nothing at all unless a cloud lane exists in the lane registry.
function renderCloudSpendSection(meter) {
  return meter && meter.cloudLane ? buildCloudSpendHtml(meter) : '';
}
