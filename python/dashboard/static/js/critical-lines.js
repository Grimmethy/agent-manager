// Lines that show the critical items and their lanes (feature carries-go-to-grimm-first, FF-22). A plain global <script> holding only declarations:
// no network call, no timer. The caller passes the data, and its own data event drives a re-render.
//   items  - the `items` array from GET /api/critical: up to five { type: 'task' | 'feature', id, setAt, setBy, project? } (src/critical-state.js).
//   claims - critical-claim-audit.log entries { ts, taskId, lane, critical: '<type> <id>' } (src/critical-state.js recordCriticalAudit).
// caller: pending later FF item - feature plan Milestone lines. /api/critical carries no lane, so that caller also supplies the audit entries.

function criticalLineTs(claim) {
  const t = claim && claim.ts != null ? Date.parse(claim.ts) : NaN;
  return Number.isFinite(t) ? t : (claim && typeof claim.ts === 'number' ? claim.ts : -Infinity);
}

// One line per critical item, in the given order, with the task and lane of its latest claim. ['Critical: idle'] when nothing is critical.
function criticalLines(items, claims) {
  if (!Array.isArray(items) || items.length === 0) return ['Critical: idle'];
  const list = Array.isArray(claims) ? claims : [];
  const lines = [];
  for (const item of items) {
    if (!item) continue;
    const key = `${item.type} ${item.id}`;
    let best = null;
    for (const c of list) {
      if (!c || c.critical !== key) continue;
      if (!best || criticalLineTs(c) >= criticalLineTs(best)) best = c;
    }
    const task = best && best.taskId ? best.taskId : 'none';
    const lane = best && best.lane ? best.lane : 'none';
    lines.push(`Critical: ${key} · task ${task} · lane ${lane}`);
  }
  return lines.length ? lines : ['Critical: idle'];
}

// Draw the lines into `container`: one block element per line, plain text only, wrapping inside a 375 px column instead of scrolling sideways.
function renderCriticalLines(container, lines, doc, numbers) {
  const d = doc || (container && container.ownerDocument) || (typeof document !== 'undefined' ? document : null);
  if (typeof container.replaceChildren === 'function') container.replaceChildren();
  else while (container.firstChild) container.removeChild(container.firstChild);
  const nums = Array.isArray(numbers) ? numbers : [];
  const rows = Array.isArray(lines) && lines.length ? lines : ['Critical: idle'];
  rows.forEach((line, i) => {
    const el = d.createElement('div');
    el.className = 'critical-line';
    el.style.overflowWrap = 'anywhere';
    el.style.whiteSpace = 'normal';
    if (nums[i] != null) {
      // The number is text (not only a colour): the position from GET /api/critical, 1 = oldest.
      const no = d.createElement('span');
      no.className = 'critical-line-no';
      no.textContent = `${nums[i]}. `;
      el.appendChild(no);
      el.appendChild(d.createTextNode(String(line)));
    } else {
      el.textContent = String(line);
    }
    container.appendChild(el);
  });
  return container;
}

if (typeof module !== 'undefined' && module.exports) module.exports = { criticalLines, renderCriticalLines };
