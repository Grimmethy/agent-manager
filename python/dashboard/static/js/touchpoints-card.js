'use strict';

// Header chip: owner touchpoints per day (HUB0361 piece 4). It reads GET /api/stats/touchpoints-per-day ONCE when the page loads and again only when the event stream
// announces 'touchpoints-changed' (live-updates.js -> applyLivePlan -> refreshTouchpointsChip). No timer. Only operator-manual requeues are counted today; the response's
// notCountable list says why the other actions are not (docs/design-notes/owner-touchpoints.md).

// -> { text, title } for the chip, or null when there is nothing to show.
function touchpointsChipModel(data) {
  if (!data || !Array.isArray(data.days) || data.days.length === 0) return null;
  const today = data.days[data.days.length - 1].requeues || 0;
  const total = data.days.reduce((n, d) => n + (d.requeues || 0), 0);
  const gaps = Array.isArray(data.notCountable) ? data.notCountable.map((n) => `${n.action}: ${n.gap}`).join('\n') : '';
  return {
    text: `owner requeues today: ${today}`,
    title: `${total} operator requeues in the last ${data.days.length} days.\nNot countable yet:\n${gaps}`,
  };
}

async function refreshTouchpointsChip() {
  const el = typeof document !== 'undefined' ? document.getElementById('touchpoints-chip') : null;
  if (!el) return;
  try {
    const res = await fetch('/api/stats/touchpoints-per-day');
    const model = res.ok ? touchpointsChipModel(await res.json()) : null;
    el.hidden = !model;
    if (model) { el.textContent = model.text; el.title = model.title; }
  } catch (err) {
    el.hidden = true;
  }
}

if (typeof document !== 'undefined') refreshTouchpointsChip();

// Open findings: one-shot reader of GET /failures/no-response. Writes the open_count into the
// #open-findings span of the health line. Shows "N open findings" on success (including 0),
// "open findings: not loaded" on any failure (network error, non-200, missing open_count).
// No timer, no second reader of the ledger.
function refreshOpenFindingsChip() {
  const el = typeof document !== 'undefined' ? document.getElementById('open-findings') : null;
  if (!el) return;
  fetch('/failures/no-response').then(function (res) {
    if (!res.ok) {
      el.textContent = 'open findings: not loaded';
      el.title = 'status ' + res.status;
      el.hidden = false;
      if (typeof console !== 'undefined' && console.error) console.error('open-findings: non-200 from /failures/no-response:', res.status, res.statusText);
      return;
    }
    res.json().then(function (data) {
      if (data == null || typeof data !== 'object' || !('open_count' in data)) {
        el.textContent = 'open findings: not loaded';
        el.title = 'response missing open_count';
        el.hidden = false;
        if (typeof console !== 'undefined' && console.error) console.error('open-findings: /failures/no-response missing open_count');
        return;
      }
      var n = data.open_count;
      if (typeof n !== 'number' || n !== n) {
        el.textContent = 'open findings: not loaded';
        el.title = 'open_count is not a number';
        el.hidden = false;
        if (typeof console !== 'undefined' && console.error) console.error('open-findings: open_count is not a number');
        return;
      }
      el.textContent = n + ' open findings';
      el.title = n + ' open findings (source: /failures/no-response)';
      el.hidden = false;
    }).catch(function (err) {
      el.textContent = 'open findings: not loaded';
      el.title = err && err.message ? err.message : 'parse error';
      el.hidden = false;
      if (typeof console !== 'undefined' && console.error) console.error('open-findings: failed to parse /failures/no-response:', err);
    });
  }).catch(function (err) {
    el.textContent = 'open findings: not loaded';
    el.title = err && err.message ? err.message : 'fetch failed';
    el.hidden = false;
    if (typeof console !== 'undefined' && console.error) console.error('open-findings: fetch failed:', err);
  });
}

if (typeof document !== 'undefined') refreshOpenFindingsChip();
if (typeof module !== 'undefined') module.exports = { touchpointsChipModel, refreshTouchpointsChip, refreshOpenFindingsChip };
