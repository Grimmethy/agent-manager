'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Silent noops (src/silent-noop.js) and the three places that read them: the dependency gate
// (task-sources.js), the hub sibling check (hub-priority.js) and apply (apply-task.js).
// Run: node --test src/silent-noop.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isSilentNoop, newestReviewVerdict } = require('./silent-noop.js');
const { hubHasUnmergedEarlierSibling } = require('./hub-priority.js');
const { dependencyReleased } = require('./dependency-release.js');

const EMPTY = { terminalDisposition: 'noop', branch: null, mergedAt: null, rawDiff: '' };
// Real deep_dive and no-changes-needed noops carry this apply row too (queue/done survey 2026-12-06: 335 deep_dive noops).
const UNCLASSIFIED = [{ stage: 'noop', detail: 'outcome=unclassified: adhoc agentic draft produced no diff' }];

test('isSilentNoop: an adhoc noop with no branch, merge or diff is silent unless the model said no-changes-needed', () => {
  assert.equal(isSilentNoop({ ...EMPTY, domain: 'adhoc', adhocResolution: 'needs-human-decision' }), true);
  assert.equal(isSilentNoop({ ...EMPTY, domain: 'adhoc', adhocResolution: null, history: [{ stage: 'noop', detail: 'outcome=unclassified: adhoc agentic draft produced no diff' }] }), true);
  assert.equal(isSilentNoop({ ...EMPTY, status: 'done' }), false, 'marked done by hand (no draft evidence) stays resolved');
  assert.equal(isSilentNoop({ ...EMPTY, domain: 'adhoc', adhocResolution: 'implemented' }), true);
  assert.equal(isSilentNoop({ ...EMPTY, adhocResolution: 'implemented' }), true, 'a record without a domain is treated as adhoc');
  assert.equal(isSilentNoop({ ...EMPTY, domain: 'adhoc', adhocResolution: 'no-changes-needed', history: UNCLASSIFIED }), false);
});

test('isSilentNoop: noops of domains that never produce code stay resolved', () => {
  assert.equal(isSilentNoop({ ...EMPTY, domain: 'deep_dive', history: UNCLASSIFIED }), false);
  assert.equal(isSilentNoop({ ...EMPTY, domain: 'brain_dump_sort' }), false);
  assert.equal(isSilentNoop({ ...EMPTY, domain: 'default' }), false);
});

test('isSilentNoop: anything that built something is not silent', () => {
  assert.equal(isSilentNoop({ ...EMPTY, domain: 'adhoc', mergedAt: '2026-12-06T00:00:00Z' }), false);
  assert.equal(isSilentNoop({ ...EMPTY, domain: 'adhoc', branch: 'agent/x' }), false);
  assert.equal(isSilentNoop({ ...EMPTY, domain: 'adhoc', rawDiff: 'diff --git a/x b/x\n' }), false);
  assert.equal(isSilentNoop({ ...EMPTY, domain: 'adhoc', terminalDisposition: 'merged' }), false);
  assert.equal(isSilentNoop(null), false);
});

test('newestReviewVerdict: the last approved or blocked history row wins', () => {
  assert.equal(newestReviewVerdict({ history: [{ stage: 'approved' }, { stage: 'blocked', detail: 'missing file' }, { stage: 'applied' }] }).verdict, 'blocked');
  assert.equal(newestReviewVerdict({ history: [{ stage: 'blocked' }, { stage: 'requeued' }, { stage: 'approved' }] }).verdict, 'approved');
  assert.equal(newestReviewVerdict({ history: [{ stage: 'blocked', detail: 'why' }] }).detail, 'why');
  assert.equal(newestReviewVerdict({ history: [{ stage: 'applied' }] }), null);
  assert.equal(newestReviewVerdict({}), null);
});

function hubPipeline(siblingRecord) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silent-noop-hub-'));
  fs.mkdirSync(path.join(dir, 'queue', 'coordinating'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'queue', 'done'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'coordinating', 'HUB-T.json'), JSON.stringify({
    id: 'HUB-T', subTasks: [{ id: 'sib-1', status: 'noop' }, { id: 'child-2', status: 'pending' }],
  }));
  fs.writeFileSync(path.join(dir, 'queue', 'done', 'sib-1.json'), JSON.stringify({ id: 'sib-1', ...siblingRecord }));
  return dir;
}
const CHILD = { id: 'child-2', parentHub: 'HUB-T', dependsOn: ['sib-1'] };

test('hub sibling check: a silent-noop earlier sibling holds a child that depends on it', () => {
  const dir = hubPipeline({ ...EMPTY, domain: 'adhoc', adhocResolution: 'needs-human-decision' });
  const r = hubHasUnmergedEarlierSibling(dir, CHILD);
  assert.equal(r.blocked, true);
  assert.equal(r.blockingSiblingId, 'sib-1');
});

test('hub sibling check: a no-changes-needed noop sibling still releases the child', () => {
  const dir = hubPipeline({ ...EMPTY, domain: 'adhoc', adhocResolution: 'no-changes-needed' });
  assert.equal(hubHasUnmergedEarlierSibling(dir, CHILD).blocked, false);
});

test('hub sibling check: a noop sibling with no done record keeps today\'s rule (resolved)', () => {
  const dir = hubPipeline({ ...EMPTY, domain: 'adhoc', adhocResolution: 'implemented' });
  fs.unlinkSync(path.join(dir, 'queue', 'done', 'sib-1.json'));
  assert.equal(hubHasUnmergedEarlierSibling(dir, CHILD).blocked, false);
});

test('noop-done-report lists silent noops and the open tasks waiting on them, and changes nothing', () => {
  const { silentNoopReport } = require('../scripts/noop-done-report.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silent-noop-report-'));
  for (const s of ['done', 'pending']) fs.mkdirSync(path.join(dir, 'queue', s), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'done', 'a.json'), JSON.stringify({ id: 'a', ...EMPTY, domain: 'adhoc', adhocResolution: 'needs-human-decision' }));
  fs.writeFileSync(path.join(dir, 'queue', 'done', 'b.json'), JSON.stringify({ id: 'b', ...EMPTY, domain: 'adhoc', adhocResolution: 'no-changes-needed' }));
  fs.writeFileSync(path.join(dir, 'queue', 'pending', 'c.json'), JSON.stringify({ id: 'c', dependsOn: ['a', 'b'] }));
  const before = fs.readdirSync(path.join(dir, 'queue', 'done')).sort();
  const rows = silentNoopReport(dir);
  assert.deepEqual(rows.map((r) => r.id), ['a']);
  assert.deepEqual(rows[0].waitingDependents, [{ id: 'c', state: 'pending' }]);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'queue', 'done')).sort(), before);
});

// A silent noop stamped by the built-elsewhere route names the commit that built it, so it is resolved.
const STAMPED = { ...EMPTY, domain: 'adhoc', adhocResolution: 'needs-human-decision', builtElsewhere: { commit: 'abc123', by: 'dashboard', at: '2026-12-26T00:00:00Z', reason: 'built on main' } };

function releasePipeline(depRecord) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silent-noop-release-'));
  fs.mkdirSync(path.join(dir, 'queue', 'done'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'done', 'dep.json'), JSON.stringify({ id: 'dep', ...depRecord }));
  return dir;
}

test('noop-done-report drops a stamped silent noop, keeps an unstamped one, and keeps the json row keys', () => {
  const { silentNoopReport } = require('../scripts/noop-done-report.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silent-noop-report-stamp-'));
  for (const s of ['done', 'pending']) fs.mkdirSync(path.join(dir, 'queue', s), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'done', 's.json'), JSON.stringify({ id: 's', ...STAMPED }));
  fs.writeFileSync(path.join(dir, 'queue', 'done', 'u.json'), JSON.stringify({ id: 'u', ...STAMPED, builtElsewhere: undefined }));
  fs.writeFileSync(path.join(dir, 'queue', 'pending', 'p.json'), JSON.stringify({ id: 'p', dependsOn: ['s', 'u'] }));
  const rows = silentNoopReport(dir);
  assert.deepEqual(rows.map((r) => r.id), ['u']);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['adhocResolution', 'id', 'title', 'waitingDependents']);
});

test('stamped silent noop: builtElsewhere.commit makes it not silent', () => {
  assert.equal(isSilentNoop(STAMPED), false);
});

test('stamped silent noop: its dependent is released by the dependency-release check', () => {
  const dir = releasePipeline(STAMPED);
  assert.equal(dependencyReleased(dir, 'dep', { repoRoot: null }), true);
});

test('unstamped silent noop still blocks its dependent', () => {
  const dir = releasePipeline({ ...STAMPED, builtElsewhere: undefined });
  assert.equal(isSilentNoop({ ...STAMPED, builtElsewhere: undefined }), true);
  assert.equal(dependencyReleased(dir, 'dep', { repoRoot: null }), false);
});

test('malformed builtElsewhere.commit fails closed: still silent and still blocks', () => {
  for (const commit of ['', '   ', 42, null]) {
    const rec = { ...STAMPED, builtElsewhere: { commit } };
    assert.equal(isSilentNoop(rec), true, `commit=${JSON.stringify(commit)}`);
    assert.equal(dependencyReleased(releasePipeline(rec), 'dep', { repoRoot: null }), false, `commit=${JSON.stringify(commit)}`);
  }
});

test('isSilentNoop: a non-noop terminalDisposition is never silent, even with an implemented adhoc resolution', () => {
  assert.equal(isSilentNoop({ ...EMPTY, terminalDisposition: 'merged', domain: 'adhoc', adhocResolution: 'implemented' }), false);
});

test('isSilentNoop: a derived_task noop with no branch, merge or diff is silent', () => {
  assert.equal(isSilentNoop({ ...EMPTY, domain: 'derived_task', adhocResolution: 'implemented' }), true);
  assert.equal(isSilentNoop({ ...EMPTY, domain: 'derived_task', history: UNCLASSIFIED }), true);
});

test('isSilentNoop: a non-empty builtElsewhere.commit makes an adhoc noop resolved; a whitespace-only one does not', () => {
  assert.equal(isSilentNoop({ ...EMPTY, domain: 'adhoc', adhocResolution: 'implemented', builtElsewhere: { commit: 'abc1234' } }), false);
  assert.equal(isSilentNoop({ ...EMPTY, domain: 'adhoc', adhocResolution: 'implemented', builtElsewhere: { commit: '   ' } }), true);
});

test('isSilentNoop: a whitespace-only rawDiff does not count as a diff', () => {
  assert.equal(isSilentNoop({ ...EMPTY, domain: 'adhoc', adhocResolution: 'implemented', rawDiff: '   \n' }), true);
});

test('isSilentNoop: each draft "no diff" phrase alone marks an adhoc noop as silent', () => {
  for (const detail of ['adhoc agentic draft produced no diff', 'outcome=unclassified', 'nothing landed on the branch']) {
    assert.equal(isSilentNoop({ ...EMPTY, domain: 'adhoc', adhocResolution: null, history: [{ stage: 'noop', detail }] }), true, detail);
  }
});

test('newestReviewVerdict: a null history entry is skipped, not a crash', () => {
  assert.equal(newestReviewVerdict({ history: [{ stage: 'blocked' }, null] }).verdict, 'blocked');
});

function reportPipeline(records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silent-noop-report-more-'));
  for (const s of ['done', 'adhoc', 'pending', 'needs-clarification', 'blocked']) fs.mkdirSync(path.join(dir, 'queue', s), { recursive: true });
  for (const [state, rec] of records) fs.writeFileSync(path.join(dir, 'queue', state, rec.id + '.json'), JSON.stringify(rec));
  return dir;
}

test('noop-done-report: a silent noop lists its open dependent with the state, and resolved or merged records stay out', () => {
  const { silentNoopReport } = require('../scripts/noop-done-report.js');
  const dir = reportPipeline([
    ['done', { id: 'a', title: 'Fix a', ...EMPTY, domain: 'adhoc', adhocResolution: 'needs-human-decision' }],
    ['done', { id: 'm', ...EMPTY, domain: 'adhoc', mergedAt: '2026-12-06T00:00:00Z' }],
    ['done', { id: 'r', ...STAMPED }],
    ['pending', { id: 'c', dependsOn: ['a', 'm', 'r'] }],
  ]);
  const rows = silentNoopReport(dir);
  assert.deepEqual(rows.map((r) => r.id), ['a']);
  assert.equal(rows[0].title, 'Fix a');
  assert.deepEqual(rows[0].waitingDependents, [{ id: 'c', state: 'pending' }]);
});

test('noop-done-report: dependents in adhoc, blocked and needs-clarification are listed by state; a dependent in done is not', () => {
  const { silentNoopReport } = require('../scripts/noop-done-report.js');
  const dir = reportPipeline([
    ['done', { id: 'a', ...EMPTY, domain: 'adhoc', adhocResolution: 'needs-human-decision' }],
    ['adhoc', { id: 'x1', dependsOn: ['a'] }],
    ['blocked', { id: 'x2', dependsOn: ['a'] }],
    ['needs-clarification', { id: 'x3', dependsOn: ['a'] }],
    ['done', { id: 'x4', dependsOn: ['a'] }],
  ]);
  const rows = silentNoopReport(dir);
  assert.deepEqual(rows[0].waitingDependents.map((d) => d.id + ':' + d.state).sort(), ['x1:adhoc', 'x2:blocked', 'x3:needs-clarification']);
});

test('noop-done-report: defaults fill a silent noop with no title or resolution; a non-array dependsOn and a corrupt file are skipped without throwing', () => {
  const { silentNoopReport } = require('../scripts/noop-done-report.js');
  const dir = reportPipeline([
    ['done', { id: 'n', ...EMPTY, domain: 'adhoc', history: UNCLASSIFIED }],
    ['pending', { id: 'p', dependsOn: 'n' }],
  ]);
  fs.writeFileSync(path.join(dir, 'queue', 'pending', 'bad.json'), '{not json');
  assert.deepEqual(silentNoopReport(dir), [{ id: 'n', title: '', adhocResolution: null, waitingDependents: [] }]);
});

test('noop-done-report: a pipeline with no queue/done folder returns an empty list', () => {
  const { silentNoopReport } = require('../scripts/noop-done-report.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silent-noop-report-empty-'));
  assert.deepEqual(silentNoopReport(dir), []);
});
