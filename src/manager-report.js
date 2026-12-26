'use strict';

// FF-28: a short record of what finished, what stalled and what waits, written when a question run ends.
// buildManagerReport is pure: it takes question records the caller already read and returns three lists of one-line entries.
// writeManagerReport writes one text file into a directory the caller gives. No timers, no watchers, no model call.
// A stalled-task question closed by claim-check (its task moved on) is already in the finished list: closeMovedOn put it in done/.

const fs = require('fs');
const path = require('path');

const REPORT_FILE = 'manager-report.txt';

function oneLine(record, note) {
  const title = String(record.title || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const head = `${record.id}: ${title || 'untitled'}`;
  return note ? `${head} (${note})` : head;
}

function buildManagerReport(records) {
  const report = { finished: [], stalled: [], waiting: [] };
  for (const record of records || []) {
    if (!record || !record.question) continue;
    const q = record.question;
    if (q.state === 'answered') {
      report.finished.push(oneLine(record, 'answered'));
    } else if (q.state === 'closed') {
      const movedOn = q.closed && q.closed.by === 'claim-check';
      report.finished.push(oneLine(record, movedOn ? 'closed: the task moved on' : 'closed'));
    } else if (q.state === 'waiting' && q.stalledTask) {
      const st = q.stalledTask;
      report.stalled.push(oneLine(record, `stalled at ${st.stage || 'unknown'}${st.id ? ` on ${st.id}` : ''}`));
    } else if (q.state === 'waiting') {
      report.waiting.push(oneLine(record, `held by ${q.holder || 'nobody'}`));
    }
  }
  return report;
}

function section(title, entries) {
  const body = entries.length ? entries.map((e) => `- ${e}`) : ['- none'];
  return [title, ...body, ''];
}

// Writes the report as one text file into reportDir (created if missing), replacing the one from the last run. Returns the file path.
function writeManagerReport(reportDir, report) {
  if (!reportDir) throw new Error('manager-report: a report directory is required');
  fs.mkdirSync(reportDir, { recursive: true });
  const lines = [
    ...section('Finished', report.finished),
    ...section('Stalled', report.stalled),
    ...section('Waiting', report.waiting),
  ];
  const target = path.join(reportDir, REPORT_FILE);
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, lines.join('\n'), 'utf8');
  fs.renameSync(tmp, target);
  return target;
}

module.exports = { buildManagerReport, writeManagerReport, REPORT_FILE };
