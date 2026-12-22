require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDependencySatisfied, isEmptyImplementedNoop } = require('./task-sources.js');

function makePipelineDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'noop-release-'));
  fs.mkdirSync(path.join(dir, 'queue', 'done'), { recursive: true });
  return dir;
}

function writeDone(dir, id, record) {
  fs.writeFileSync(path.join(dir, 'queue', 'done', `${id}.json`), JSON.stringify({ id, ...record }));
}

test('stuck empty implemented noop does not release dependents', () => {
  const dir = makePipelineDir();
  const id = 'HUB-NOOP-RELEASE-STUCK';
  const record = { terminalDisposition: 'noop', adhocResolution: 'implemented', branch: null, mergedAt: null, rawDiff: '' };
  writeDone(dir, id, record);
  assert.strictEqual(isEmptyImplementedNoop(record), true);
  assert.strictEqual(isDependencySatisfied(dir, id), false);
});

test('done record with mergedAt releases dependents', () => {
  const dir = makePipelineDir();
  const id = 'HUB-NOOP-RELEASE-MERGED';
  const record = { terminalDisposition: 'merged', adhocResolution: 'implemented', branch: 'agent/x', mergedAt: '2026-11-01T00:00:00.000Z', rawDiff: '' };
  writeDone(dir, id, record);
  assert.strictEqual(isEmptyImplementedNoop(record), false);
  assert.strictEqual(isDependencySatisfied(dir, id), true);
});

test('no-changes-needed noop still releases dependents', () => {
  const dir = makePipelineDir();
  const id = 'HUB-NOOP-RELEASE-NOCHANGE';
  const record = { terminalDisposition: 'noop', adhocResolution: 'no-changes-needed', branch: null, mergedAt: null, rawDiff: '' };
  writeDone(dir, id, record);
  assert.strictEqual(isEmptyImplementedNoop(record), false);
  assert.strictEqual(isDependencySatisfied(dir, id), true);
});

// 2026-12-06: the widened rule (src/silent-noop.js). A blocked draft closed as 'no diff' with
// adhocResolution 'needs-human-decision', and a noop with no resolution at all (the three
// 2026-11-16 node-code-sync pieces), must not release dependents; non-code domains still do.
test('needs-human-decision noop with no diff does not release dependents', () => {
  const dir = makePipelineDir();
  const id = 'NOOP-RELEASE-NHD';
  writeDone(dir, id, { domain: 'adhoc', terminalDisposition: 'noop', adhocResolution: 'needs-human-decision', branch: null, mergedAt: null, rawDiff: '' });
  assert.strictEqual(isDependencySatisfied(dir, id), false);
});

test('noop with no resolution and no diff does not release dependents', () => {
  const dir = makePipelineDir();
  const id = 'NOOP-RELEASE-NULL';
  writeDone(dir, id, { domain: 'adhoc', terminalDisposition: 'noop', adhocResolution: null, branch: null, mergedAt: null, rawDiff: '', history: [{ stage: 'noop', detail: 'outcome=unclassified: adhoc agentic draft produced no diff' }] });
  assert.strictEqual(isDependencySatisfied(dir, id), false);
});

test('a deep_dive noop (no code by design) still releases dependents', () => {
  const dir = makePipelineDir();
  const id = 'NOOP-RELEASE-DEEPDIVE';
  writeDone(dir, id, { domain: 'deep_dive', terminalDisposition: 'noop', branch: null, mergedAt: null, rawDiff: '' });
  assert.strictEqual(isDependencySatisfied(dir, id), true);
});
