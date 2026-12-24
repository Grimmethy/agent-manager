'use strict';

// Workers-tab card for a node's undeliverable records (multi-node plan, step 3): reads node-undeliverable/history.jsonl (written by src/node-package-send.js)
// and renders the count plus, per record, the task id, the refusal reason and since when. Read-only: nothing is moved or deleted, and no timer lives here;
// the card is redrawn by the Workers page's existing refresh.
//
//   node src/node-undeliverable-card.js <node-undeliverable dir> [node id]   prints {count, unreadable, items, html} as one JSON line.
//
// Nothing is dropped silently: a history line that is not JSON or has no string task id is counted in `unreadable` and shown as "N unreadable lines".
// Two lines are one record only when task id, time and draft sha all match (the same task refused twice with different drafts lists twice).

const fs = require('fs');
const path = require('path');

const HISTORY_FILE = 'history.jsonl';

// Single column, wraps long ids, no fixed width: fits 375 px.
const CARD_CSS = '.node-undeliverable-card{box-sizing:border-box;max-width:100%;padding:8px 10px;margin:8px 0;border:1px solid #c66;border-radius:6px}'
  + '.node-undeliverable-card ul{list-style:none;margin:6px 0 0;padding:0}'
  + '.node-undeliverable-card li{display:block;margin:0 0 8px;overflow-wrap:anywhere;word-break:break-word}';

function esc(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// dir = the node-undeliverable folder. -> { count, items: [{taskId, reason, since, noticeSent}], unreadable, missing }
function readUndeliverable(dir) {
  const view = { count: 0, items: [], unreadable: 0, missing: false };
  let text = '';
  try { text = fs.readFileSync(path.join(dir, HISTORY_FILE), 'utf8'); } catch (e) { view.missing = true; return view; }
  const seen = new Set();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry = null;
    try { entry = JSON.parse(line); } catch (e) { entry = null; }
    if (!entry || typeof entry !== 'object' || typeof entry.task !== 'string' || !entry.task) { view.unreadable += 1; continue; }
    const key = `${entry.task}\u0000${entry.at}\u0000${entry.draftSha}`;
    if (seen.has(key)) continue;
    seen.add(key);
    view.items.push({ taskId: entry.task, reason: String(entry.reason || ''), since: String(entry.at || ''), noticeSent: entry.noticeSent !== false });
  }
  view.count = view.items.length;
  return view;
}

function renderUndeliverableCard(nodeId, view) {
  const v = view || { count: 0, items: [], unreadable: 0 };
  const rows = (v.items || []).map((it) => `<li><b>${esc(it.taskId)}</b><br>${esc(it.reason)}<br>since ${esc(it.since)}${it.noticeSent ? '' : ' (wok not yet told)'}</li>`).join('');
  const bad = v.unreadable ? `<div>${esc(v.unreadable)} unreadable lines</div>` : '';
  return `<style>${CARD_CSS}</style><section class="node-undeliverable-card" data-node="${esc(nodeId)}"><h3>${esc(nodeId)}: ${esc(v.count)} undeliverable</h3>${rows ? `<ul>${rows}</ul>` : ''}${bad}</section>`;
}

// One stderr line for the send log: `undeliverable <N>: <task> "<reason>" since <ISO>; ...`, or '' when there is nothing to say.
function logLine(view) {
  if (!view || (!view.count && !view.unreadable)) return '';
  const parts = view.items.map((it) => `${it.taskId} "${it.reason}" since ${it.since}`);
  if (view.unreadable) parts.push(`${view.unreadable} unreadable lines`);
  return `undeliverable ${view.count}: ${parts.join('; ')}\n`;
}

if (require.main === module) {
  const dir = process.argv[2];
  if (!dir) { process.stderr.write('usage: node src/node-undeliverable-card.js <node-undeliverable dir> [node id]\n'); process.exitCode = 2; } else {
    const view = readUndeliverable(dir);
    process.stdout.write(`${JSON.stringify({ ...view, html: renderUndeliverableCard(process.argv[3] || 'this node', view) })}\n`);
  }
}

module.exports = { readUndeliverable, renderUndeliverableCard, logLine, CARD_CSS };
