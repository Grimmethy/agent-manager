'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { takeShadowReview } = require('./package-intake-server.js');
const { recordPrimaryVerdict, reportAgreement } = require('./node-review-ledger.js');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'node-shadow-'));
const ledger = (dir) => path.join(dir, 'node-reviews', 'ledger.jsonl');
const pkgFor = (taskId, rawDiff, claims) => ({ taskId, record: { id: taskId, rawDiff }, nodeReview: { taskId, diffSha: sha(rawDiff), claims, derivedFacts: {} } });

test('a node review taken by the intake is compared with the primary verdict of the same diff', () => {
  const dir = tmp();
  assert.equal(takeShadowReview(dir, pkgFor('t1', 'diff-a', { verdict: 'approved' })).ok, true);
  assert.equal(recordPrimaryVerdict(dir, { id: 't1', rawDiff: 'diff-a' }, { succeeded: true, verdict: 'needs-work', reasons: ['r'] }), true);
  const r = reportAgreement(ledger(dir));
  assert.equal(r.valid, 1);
  assert.equal(r.nodeApprovedPrimaryRejected.count, 1);
});

test('a primary verdict sent inside the package writes no line, and the real one is counted', () => {
  const dir = tmp();
  const pkg = pkgFor('t1', 'diff-a', { verdict: 'approved' });
  pkg.record.primaryVerdict = 'approved';
  assert.equal(takeShadowReview(dir, pkg).ok, true);
  assert.equal(fs.existsSync(ledger(dir)), false);
  assert.equal(recordPrimaryVerdict(dir, { id: 't1', rawDiff: 'diff-a' }, { succeeded: true, verdict: 'blocked' }), true);
  assert.equal(reportAgreement(ledger(dir)).nodeApprovedPrimaryRejected.count, 1);
});

test('a changed diff or a failed review writes no line', () => {
  const dir = tmp();
  takeShadowReview(dir, pkgFor('t1', 'diff-a', { verdict: 'approved' }));
  assert.equal(recordPrimaryVerdict(dir, { id: 't1', rawDiff: 'diff-b' }, { succeeded: true, verdict: 'approved' }), false);
  assert.equal(recordPrimaryVerdict(dir, { id: 't1', rawDiff: 'diff-a' }, { succeeded: false }), false);
  assert.equal(fs.existsSync(ledger(dir)), false);
});

test('a node review with no verdict is refused and not stored', () => {
  const dir = tmp();
  assert.equal(takeShadowReview(dir, pkgFor('t1', 'diff-a', {})).ok, false);
  assert.equal(fs.existsSync(path.join(dir, 'node-reviews')), false);
});

test('running review-task.js writes the comparison line for its own verdict', () => {
  const dir = tmp();
  const repo = tmp();
  execFileSync('git', ['init', '-q'], { cwd: repo });
  // An empty adhoc draft is rejected by review without any model call.
  takeShadowReview(dir, pkgFor('t2', '', { verdict: 'approved' }));
  const file = path.join(dir, 't2.json');
  fs.writeFileSync(file, JSON.stringify({ id: 't2', domain: 'adhoc', source: 'manual', title: 't', promptContext: { rawText: 'x' }, rawDiff: '', implementResponse: '', history: [] }));
  const out = execFileSync('node', [path.join(__dirname, 'review-task.js'), file], { env: { ...process.env, AGENT_MANAGER_PIPELINE_DIR: dir, AGENT_MANAGER_REPO_ROOT: repo }, encoding: 'utf8' });
  assert.equal(JSON.parse(out).verdict, 'needs-work');
  assert.equal(reportAgreement(ledger(dir)).nodeApprovedPrimaryRejected.count, 1);
});
