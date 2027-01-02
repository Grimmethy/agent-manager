// The 'held ×N' line of a blocked task's card: the overseer stopped trying it again (python/dashboard/repeat_hold.py). A pure string builder.
// A plain global <script> in the browser; the guarded module.exports lets Node require() it for tests.
function repeatHoldHtml(task, esc) {
  const hold = task && task._repeatHold;
  if (!hold || !Number.isInteger(hold.count)) return '';
  const why = hold.reason ? `: ${esc(hold.reason)}` : '';
  return `<div class="meta repeat-hold" style="max-width:100%;white-space:normal;overflow-wrap:anywhere">held ×${hold.count}, not tried again until something changes${why}</div>`;
}

if (typeof module !== 'undefined' && module.exports) module.exports = { repeatHoldHtml };
