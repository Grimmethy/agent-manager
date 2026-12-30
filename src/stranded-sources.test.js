'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const s = require('./stranded-sources.js');

const H = 3600 * 1000;
const NOW = Date.parse('2026-12-07T12:00:00Z');
const L3090 = { id: 'worker-3090', taskClasses: undefined };
const RX = { id: 'worker-rx580', provider: 'ollama', taskClasses: ['brain_dump_sort', 'change_review'] };
const CLOUD = { id: 'worker-cloud3', provider: 'cloud', taskClasses: ['brain_dump_sort'] };
const sort = (h, project = 'agent-manager') => ({ source: 'brain_dump_sort', project, waitedMs: h * H });

test('no-lane: the only lane that takes the source is switched off (2026-12-07: rx580 off, sorts with nowhere to go)', () => {
  const rows = s.strandedSources({ lanes: [RX], claiming: new Set(), pending: [sort(3), sort(30)], now: NOW });
  assert.deepEqual(rows.map((r) => [r.kind, r.source, r.count, r.oldestAgeH, r.lanes.length]), [['no-lane', 'brain_dump_sort', 2, 30, 0]]);
});

test('no-lane: a claiming lane whose taskClasses list leaves the source out does not count; a cloud lane ignores its list', () => {
  const rows = s.strandedSources({ lanes: [RX], claiming: new Set(['worker-rx580']), pending: [{ source: 'manual', project: 'a', waitedMs: H }], now: NOW });
  assert.equal(rows[0].kind, 'no-lane');
  assert.deepEqual(s.strandedSources({ lanes: [RX, CLOUD], claiming: new Set(['worker-rx580', 'worker-cloud3']), pending: [{ source: 'manual', project: 'a', waitedMs: H }], now: NOW }), []);
});

test('stalled: a lane could take it, but no attempt in the history for longer than the limit and the oldest task waited that long (the 3090 case)', () => {
  const claiming = new Set(['worker-3090']);
  const last = new Map([['brain_dump_sort', NOW - 26 * H]]);
  const rows = s.strandedSources({ lanes: [L3090], claiming, pending: [sort(30)], lastAttempt: last, now: NOW });
  assert.deepEqual(rows.map((r) => [r.kind, r.lastAttemptAgeH, r.watched, r.lanes]), [['stalled', 26, true, ['worker-3090']]]);
  // a recent attempt, or a young queue, is not stalled
  assert.deepEqual(s.strandedSources({ lanes: [L3090], claiming, pending: [sort(30)], lastAttempt: new Map([['brain_dump_sort', NOW - H]]), now: NOW }), []);
  assert.deepEqual(s.strandedSources({ lanes: [L3090], claiming, pending: [sort(2)], lastAttempt: last, now: NOW }), []);
  // no attempt in the history read at all counts as stalled, with a null age
  assert.equal(s.strandedSources({ lanes: [L3090], claiming, pending: [sort(30)], now: NOW })[0].lastAttemptAgeH, null);
});

test('rows: no-lane first, then watched stalled, then the rest by count; watched follows the watch list; projects are listed once', () => {
  const claiming = new Set(['worker-3090']);
  const pending = [sort(30, 'b'), sort(30, 'a'), sort(30, 'a'), { source: 'arch_import', project: 'c', waitedMs: 40 * H }, { source: 'arch_import', project: 'c', waitedMs: 40 * H }, { source: 'arch_import', project: 'c', waitedMs: 40 * H }];
  const rows = s.strandedSources({ lanes: [L3090, RX], claiming, pending, now: NOW });
  assert.deepEqual(rows.map((r) => [r.source, r.watched]), [['brain_dump_sort', true], ['arch_import', false]]);
  assert.deepEqual(rows[0].projects, ['a', 'b']);
  assert.equal(s.strandedSources({ lanes: [L3090], claiming, pending, now: NOW, watch: ['arch_import'] })[0].source, 'arch_import');
});

test('a lane that also runs a reviewer still claims drafts; a reviewer-role lane does not', () => {
  assert.deepEqual(s.strandedSources({ lanes: [{ ...RX, reviewer: true }], claiming: new Set(['worker-rx580']), pending: [sort(1)], now: NOW }), []);
  assert.equal(s.strandedSources({ lanes: [{ ...L3090, role: 'reviewer' }], claiming: new Set(['worker-3090']), pending: [sort(1)], now: NOW })[0].kind, 'no-lane');
});

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'stranded-')); }

test('claimingLaneIds: switched off, stale heartbeat and a disabled heartbeat do not claim', () => {
  const dir = tmp(); const off = tmp();
  const beat = (id, status, ageMs) => fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ instanceId: id, status, lastHeartbeat: new Date(NOW - ageMs).toISOString() }));
  beat('worker-3090', 'working', 60000); beat('worker-rx580', 'paused', 60000); beat('worker-cloud3', 'disabled', 60000); beat('worker-cloud4', 'working', 3600000);
  beat('worker-cloud5', 'working', 60000); fs.writeFileSync(path.join(off, 'worker-cloud5'), '{}');
  const ids = ['worker-3090', 'worker-rx580', 'worker-cloud3', 'worker-cloud4', 'worker-cloud5', 'worker-cloud6'].map((id) => ({ id }));
  const env = { HOME: tmp(), AGENT_MANAGER_DISABLED_WORKERS_DIR: off };
  assert.deepEqual([...s.claimingLaneIds(ids, { instancesDir: dir, env, now: NOW })], ['worker-3090', 'worker-rx580']);
});

test('pendingTasks: one row per pending record, waited from createdAt, else the file time; a missing folder is skipped', () => {
  const root = tmp(); const q = path.join(root, 'queue', 'pending'); fs.mkdirSync(q, { recursive: true });
  fs.writeFileSync(path.join(q, 'a.json'), JSON.stringify({ source: 'brain_dump_sort', createdAt: new Date(NOW - 5 * H).toISOString() }));
  fs.writeFileSync(path.join(q, 'b.json'), JSON.stringify({ source: 'manual' }));
  fs.writeFileSync(path.join(q, 'c.json'), 'not json');
  const t = new Date(NOW - 2 * H); fs.utimesSync(path.join(q, 'b.json'), t, t);
  const rows = s.pendingTasks({ projects: [{ label: 'p', pipelineDir: root }, { label: 'gone', pipelineDir: path.join(root, 'nope') }], now: NOW });
  assert.deepEqual(rows.map((r) => [r.source, r.project, Math.round(r.waitedMs / H)]).sort(), [['brain_dump_sort', 'p', 5], ['manual', 'p', 2]]);
});

test('lastAttemptBySource: the latest attempt per source from the log tail, ignoring other event types and a cut first line', () => {
  const file = path.join(tmp(), 'pipeline-history.log');
  const lines = [
    { at: '2026-12-06T10:20:25.247Z', type: 'attempt', source: 'brain_dump_sort' },
    { at: '2026-12-05T10:00:00.000Z', type: 'attempt', source: 'brain_dump_sort' },
    { at: '2026-12-07T09:00:00.000Z', type: 'degenerate', source: 'brain_dump_sort' },
    { at: '2026-12-07T08:00:00.000Z', type: 'attempt', source: 'manual' },
  ].map((e) => JSON.stringify(e));
  fs.writeFileSync(file, `${'x'.repeat(50)}\n${lines.join('\n')}\n`);
  const last = s.lastAttemptBySource(file, { tailBytes: lines.join('\n').length + 20 });
  assert.equal(last.get('brain_dump_sort'), Date.parse('2026-12-06T10:20:25.247Z'));
  assert.equal(last.get('manual'), Date.parse('2026-12-07T08:00:00.000Z'));
  assert.equal(s.lastAttemptBySource(path.join(tmp(), 'missing.log')).size, 0);
});
