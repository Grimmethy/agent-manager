'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  storeNodeReview,
  findNodeReview,
  onPrimaryVerdict,
  reportAgreement,
} = require('./node-review-ledger');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nrl-test-'));
}

function ledgerOf(dir) {
  return path.join(dir, 'node-reviews', 'ledger.jsonl');
}

function withSilencedConsoleError(fn) {
  const orig = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(' '));
  try {
    return { result: fn(), logged };
  } finally {
    console.error = orig;
  }
}

test('store then find round-trips for the exact taskId and diffSha, and misses on another diffSha', () => {
  const dir = tmpDir();
  const nr = { diffSha: 'abc123', verdict: 'approved' };
  assert.equal(storeNodeReview(dir, 'T1', nr), true);
  assert.deepEqual(findNodeReview(dir, 'T1', 'abc123'), nr);
  assert.equal(findNodeReview(dir, 'T1', 'other'), null);
  assert.equal(findNodeReview(dir, 'T2', 'abc123'), null);
});

test('onPrimaryVerdict appends one line, dedupes on taskId+diffSha, and no-ops without a stored node review', () => {
  const dir = tmpDir();
  assert.equal(onPrimaryVerdict(dir, 'T1', 'sha1', 'approved', ['ok']), false);
  assert.equal(fs.existsSync(ledgerOf(dir)), false);

  storeNodeReview(dir, 'T1', { diffSha: 'sha1', verdict: 'approved' });
  assert.equal(onPrimaryVerdict(dir, 'T1', 'sha1', 'rejected', ['bad']), true);
  assert.equal(onPrimaryVerdict(dir, 'T1', 'sha1', 'rejected', ['bad']), false);

  const lines = fs.readFileSync(ledgerOf(dir), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const rec = JSON.parse(lines[0]);
  assert.equal(rec.taskId, 'T1');
  assert.equal(rec.diffSha, 'sha1');
  assert.equal(rec.nodeVerdict, 'approved');
  assert.equal(rec.primaryVerdict, 'rejected');
  assert.deepEqual(rec.reasons, ['bad']);
});

test('reportAgreement counts both disagreement classes, skips and counts corrupt lines', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'ledger.jsonl');
  const lines = [
    { taskId: 'a', diffSha: '1', nodeVerdict: 'approved', primaryVerdict: 'rejected' },
    { taskId: 'b', diffSha: '1', nodeVerdict: 'approved', primaryVerdict: 'approved' },
    { taskId: 'c', diffSha: '1', nodeVerdict: 'rejected', primaryVerdict: 'approved' },
    { taskId: 'd', diffSha: '1', nodeVerdict: 'rejected', primaryVerdict: 'rejected' },
  ].map((r) => JSON.stringify(r));
  lines.push('{not json');
  lines.push(JSON.stringify({ taskId: 'e' }));
  fs.writeFileSync(file, lines.join('\n') + '\n');

  const r = reportAgreement(file);
  assert.equal(r.corrupt, 2);
  assert.equal(r.valid, 4);
  assert.equal(r.nodeApprovedPrimaryRejected.count, 1);
  assert.equal(r.nodeApprovedPrimaryRejected.share, 0.25);
  assert.equal(r.nodeRejectedPrimaryApproved.count, 1);
  assert.equal(r.overallAgreement, 0.5);
});

test('reportAgreement returns null shares when there are no valid lines', () => {
  const dir = tmpDir();
  const r = reportAgreement(path.join(dir, 'missing.jsonl'));
  assert.equal(r.valid, 0);
  assert.equal(r.nodeApprovedPrimaryRejected.share, null);
  assert.equal(r.overallAgreement, null);
});

test('a write failure is logged and does not throw', () => {
  const dir = tmpDir();
  const blocker = path.join(dir, 'a-file');
  fs.writeFileSync(blocker, 'x');
  const badPipelineDir = path.join(blocker, 'sub');

  const store = withSilencedConsoleError(() =>
    storeNodeReview(badPipelineDir, 'T1', { diffSha: 's', verdict: 'approved' }),
  );
  assert.equal(store.result, false);
  assert.ok(store.logged.length >= 1);
  assert.ok(store.logged[0].includes('storeNodeReview failed for T1: '));
  assert.equal(store.logged[0].includes('Error:'), false);

  const verdict = withSilencedConsoleError(() =>
    onPrimaryVerdict(badPipelineDir, 'T1', 's', 'approved', []),
  );
  assert.equal(verdict.result, false);
});

test('storeNodeReview refuses an empty taskId, a missing diffSha, or a null nodeReview and writes nothing', () => {
  const dir = tmpDir();
  const cases = [
    ['', { diffSha: 's', verdict: 'approved' }],
    ['T1', { verdict: 'approved' }],
    ['T1', null],
  ];
  for (const [taskId, nr] of cases) {
    const { result, logged } = withSilencedConsoleError(() => storeNodeReview(dir, taskId, nr));
    assert.equal(result, false);
    assert.ok(logged.length >= 1);
    assert.equal(fs.existsSync(path.join(dir, 'node-reviews')), false);
  }
});

test('CLI prints the three agreement lines in order for a fixture ledger', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'ledger.jsonl');
  fs.writeFileSync(
    file,
    [
      { taskId: 'a', diffSha: '1', nodeVerdict: 'approved', primaryVerdict: 'rejected' },
      { taskId: 'b', diffSha: '1', nodeVerdict: 'approved', primaryVerdict: 'approved' },
      { taskId: 'c', diffSha: '1', nodeVerdict: 'rejected', primaryVerdict: 'approved' },
      { taskId: 'd', diffSha: '1', nodeVerdict: 'approved', primaryVerdict: 'approved' },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n',
  );
  const script = path.join(__dirname, 'node-review-ledger.js');
  const out = execFileSync(process.execPath, [script, file], { encoding: 'utf8' });
  assert.deepEqual(out.trim().split('\n'), [
    'node approved, primary rejected: 1 (25.0%)',
    'node rejected, primary approved: 1',
    'overall agreement: 50.0%',
  ]);
});
