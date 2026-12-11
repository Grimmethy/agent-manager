// FF-2: renders task.plan.principles ([{id, answer}]). Pure string builders, no DOM, network or timers.
// A plain global <script> in the browser; the guarded module.exports below lets Node require() it for tests.
// The answers are model output, so everything is escaped here.

function principlesList(task) {
  const list = task && task.plan && task.plan.principles;
  return Array.isArray(list) ? list.filter((p) => p && p.id) : [];
}

function principlesEscape(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Task card / list row: 'Principles: P-1, P-4, P-5' as one line that wraps. '' when there is none.
function principlesCardHtml(task) {
  const list = principlesList(task);
  if (!list.length) return '';
  return `<div class="meta" style="white-space:normal;overflow-wrap:anywhere">Principles: ${list.map((p) => principlesEscape(p.id)).join(', ')}</div>`;
}

// Task detail: one 'P-n: answer' per row, one column.
function principlesDetailHtml(task) {
  const list = principlesList(task);
  if (!list.length) return '';
  const rows = list.map((p) => `<div style="min-width:0;white-space:normal;overflow-wrap:anywhere">${principlesEscape(p.id)}: ${principlesEscape(p.answer)}</div>`).join('');
  return `<div class="field-label">Principles</div><div style="display:flex;flex-direction:column;gap:4px;min-width:0">${rows}</div>`;
}

if (typeof module !== 'undefined' && module.exports) module.exports = { principlesCardHtml, principlesDetailHtml };
