'use strict';

// work-queue-triage.js -- the Triage view of the Work queue page (Feature Forge entry one-work-queue, FF-6, decision Q15): every open task grouped by the
// month it was created and by cause, oldest month first. The cause is the failure class of the task's last failure, else the kind of its newest friction
// ledger row, else 'no failure recorded'. It reads what it is given and changes nothing; the bulk actions are the dashboard's own requeue and archive routes,
// called by the page after the owner has confirmed the list.

const UNKNOWN_MONTH = 'unknown date';

function causeFor(record, ledgerKinds) {
  if (!record.summary) return 'unreadable record';
  if (record.summary.cause) return record.summary.cause;
  const kind = ledgerKinds.get(record.id);
  return kind ? `friction: ${kind}` : 'no failure recorded';
}

function monthOf(record) {
  const at = record.summary && record.summary.createdAt;
  return /^\d{4}-\d{2}/.test(at || '') ? at.slice(0, 7) : UNKNOWN_MONTH;
}

// records: the rows of work-queue-records.js (summarize run on them). -> {tasks, groups}: every record not in done/, in group order (oldest month first, in a
// month the largest group first), each {id, project, state, title, month, cause, group, adhocShaped, dependents}; dependents counts the open tasks of the same
// project that wait on it.
function triage(records, ledgerKinds = new Map()) {
  const open = records.filter((r) => r.state !== 'done');
  const waiting = new Map(); // project dir + id -> how many open tasks depend on it
  for (const r of open) {
    for (const dep of new Set((r.summary && r.summary.dependsOn) || [])) waiting.set(`${r.dir}\n${dep}`, (waiting.get(`${r.dir}\n${dep}`) || 0) + 1);
  }
  const tasks = open.map((r) => {
    const month = monthOf(r);
    const cause = causeFor(r, ledgerKinds);
    return {
      id: r.id, project: r.project, state: r.state, title: (r.summary && r.summary.title) || r.id, month, cause, group: `${month}|${cause}`,
      adhocShaped: !!(r.summary && r.summary.adhoc), dependents: waiting.get(`${r.dir}\n${r.id}`) || 0,
    };
  });
  const counts = new Map();
  for (const t of tasks) counts.set(t.group, (counts.get(t.group) || 0) + 1);
  const groups = [...counts].map(([key, count]) => ({ key, month: key.slice(0, key.indexOf('|')), cause: key.slice(key.indexOf('|') + 1), count }))
    .sort((a, b) => a.month.localeCompare(b.month) || b.count - a.count || a.cause.localeCompare(b.cause));
  const place = new Map(groups.map((g, i) => [g.key, i]));
  tasks.sort((a, b) => place.get(a.group) - place.get(b.group));
  return { tasks, groups };
}

module.exports = { triage, UNKNOWN_MONTH };
