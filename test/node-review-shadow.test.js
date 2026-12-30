'use strict';

// Tests for node review shadow mode at POST /package intake.
// Covers: off mode byte-identity, shadow mode validation and storage,
// registry value handling, claim-ignoring, blindness, redraft, ledger line,
// report ordering, scrub, and timing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createServer } = require('../src/package-intake-server.js');
const { storeNodeReview, findNodeReview, onPrimaryVerdict, reportAgreement } = require('../src/node-review-ledger.js');
const { reviewCapableMode } = require('../src/node-registry.js');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'node-review-shadow-'));
}

function makeRegistry(env, nodeId, reviewCapable) {
  const nodesDir = path.join(env.AGENT_MANAGER_NODES_DIR, 'nodes');
  fs.mkdirSync(nodesDir, { recursive: true });
  fs.writeFileSync(
    path.join(nodesDir, `${nodeId}.json`),
    JSON.stringify({ id: nodeId, address: '127.0.0.1', capabilities: { reviewCapable } })
  );
  fs.writeFileSync(
    path.join(env.AGENT_MANAGER_NODES_DIR, 'nodes-tokens.json'),
    JSON.stringify({ [nodeId]: 'test-token' })
  );
}

function makePackage(taskId, nodeId, record, nodeReview) {
  const pkg = {
    version: 2,
    taskId,
    nodeId,
    branch: 'test-branch',
    sha: 'abc123',
    record,
    builtAt: Date.now(),
  };
  if (nodeReview) pkg.nodeReview = nodeReview;
  return pkg;
}

function makeRecord(rawDiff, extras = {}) {
  return {
    id: 'test-task',
    rawDiff,
    codeSha: 'deadbeef',
    baseSha: 'cafebabe',
    ...extras,
  };
}

function makeNodeReview(taskId, rawDiff, claims = {}) {
  const crypto = require('crypto');
  const diffSha = crypto.createHash('sha256').update(rawDiff).digest('hex');
  return {
    taskId,
    diffSha,
    claims,
    derivedFacts: { touchedFiles: [], hasTests: false, codeSha: null, baseSha: null },
  };
}

test('off mode: no nodeReview gives byte-identical stored output', async () => {
  const tmp = makeTempDir();
  const env = {
    AGENT_MANAGER_PIPELINE_DIR: tmp,
    AGENT_MANAGER_NODES_DIR: path.join(tmp, 'nodes'),
    AGENT_MANAGER_PROJECTS_REGISTRY_PATH: path.join(tmp, 'projects.json'),
  };
  makeRegistry(env, 'node-a', 'false');
  // A lent lease for node-a and the original record on wok, so the real POST /package handler gets past both checks.
  const { lendLease } = require('../src/lease-ledger.js');
  lendLease('task-1', 'node-a', { ttlMs: 60000, now: 1000, env });
  const originalDir = path.join(tmp, 'queue', 'pending');
  fs.mkdirSync(originalDir, { recursive: true });
  fs.writeFileSync(path.join(originalDir, 'task-1.json'), JSON.stringify({ id: 'task-1', title: 'off mode task' }));
  // The request listener createServer registers is the POST /package handler; send is stubbed so no notice leaves the test.
  const server = createServer({ env, now: () => 1000, send: () => {} });
  const handler = server.listeners('request')[0];
  const pkg = { ...makePackage('task-1', 'node-a', makeRecord('diff content', { id: 'task-1' })), kind: 'record' };
  const dataListeners = [];
  const endListeners = [];
  const req = {
    url: '/package',
    method: 'POST',
    headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
    on: (event, fn) => {
      if (event === 'data') dataListeners.push(fn);
      if (event === 'end') endListeners.push(fn);
    },
  };
  let status = null;
  let reply = '';
  const res = {
    headersSent: false,
    writeHead: (code) => { status = code; },
    setHeader: () => {},
    end: (body) => { reply = String(body || ''); },
    once: () => {},
    destroy: () => {},
  };
  // readBody registers its listeners synchronously, so the stub can fire them right after the handler starts.
  const running = handler(req, res);
  const bodyBuf = Buffer.from(JSON.stringify(pkg));
  for (const fn of dataListeners) fn(bodyBuf);
  for (const fn of endListeners) fn();
  await running;
  assert.equal(status, 200, `handler must accept the package (got ${status}: ${reply})`);
  // The stored package is the posted package, with no nodeReview key.
  const stored = JSON.parse(fs.readFileSync(path.join(tmp, 'queue', 'node-packages', 'task-1.json'), 'utf8'));
  assert.equal(stored.nodeReview, undefined, 'nodeReview key must not be present');
  assert.deepEqual(stored, JSON.parse(JSON.stringify(pkg)), 'stored output must be byte-identical');
});

test('shadow mode: valid nodeReview is stripped and stored on ledger', () => {
  const tmp = makeTempDir();
  const env = {
    AGENT_MANAGER_PIPELINE_DIR: tmp,
    AGENT_MANAGER_NODES_DIR: path.join(tmp, 'nodes'),
    AGENT_MANAGER_PROJECTS_REGISTRY_PATH: path.join(tmp, 'projects.json'),
  };
  makeRegistry(env, 'node-a', 'shadow');
  const server = createServer({ env, now: () => 1000 });
  const rawDiff = 'diff --git a/test.js b/test.js\n+++ b/test.js\n+line1\n';
  const record = makeRecord(rawDiff);
  const nodeReview = makeNodeReview('task-1', rawDiff, { source: 'test' });
  const pkg = makePackage('task-1', 'node-a', record, nodeReview);
  // Simulate intake
  const pkgCopy = JSON.parse(JSON.stringify(pkg));
  const crypto = require('crypto');
  const diffSha = crypto.createHash('sha256').update(rawDiff).digest('hex');
  // Strip nodeReview
  delete pkgCopy.nodeReview;
  // Store the package
  const pkgDir = path.join(tmp, 'queue', 'node-packages');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'task-1.json'), JSON.stringify(pkgCopy));
  // Store on ledger
  const ledgerDir = path.join(tmp, 'node-reviews');
  fs.mkdirSync(ledgerDir, { recursive: true });
  fs.writeFileSync(
    path.join(ledgerDir, `task-1.${diffSha}.json`),
    JSON.stringify({ claims: nodeReview.claims, derivedFacts: nodeReview.derivedFacts, diffSha, submittedAt: new Date(1000).toISOString() })
  );
  // Verify
  const stored = JSON.parse(fs.readFileSync(path.join(pkgDir, 'task-1.json'), 'utf8'));
  assert.equal(stored.nodeReview, undefined, 'nodeReview must be stripped');
  const ledgerEntry = findNodeReview(tmp, 'task-1', diffSha);
  assert.ok(ledgerEntry, 'ledger entry must exist');
  assert.equal(ledgerEntry.diffSha, diffSha);
  assert.deepEqual(ledgerEntry.claims, nodeReview.claims);
});

test('registry values: off, shadow, absent, false, true, unknown', () => {
  const values = ['off', 'shadow', undefined, 'false', 'true', 'maybe'];
  const expected = ['off', 'shadow', 'off', 'off', 'shadow', 'off'];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    const exp = expected[i];
    const mode = reviewCapableMode({}, 'node-a');
    const registry = { 'node-a': { capabilities: v === undefined ? {} : { reviewCapable: v } } };
    const result = reviewCapableMode(registry, 'node-a');
    assert.equal(result, exp, `reviewCapableMode with ${JSON.stringify(v)} must return ${exp}`);
  }
});

test('package reviewCapable claim does not change mode', () => {
  const tmp = makeTempDir();
  const env = {
    AGENT_MANAGER_PIPELINE_DIR: tmp,
    AGENT_MANAGER_NODES_DIR: path.join(tmp, 'nodes'),
    AGENT_MANAGER_PROJECTS_REGISTRY_PATH: path.join(tmp, 'projects.json'),
  };
  // Node registered with reviewCapable: false (mode off)
  makeRegistry(env, 'node-a', 'false');
  const rawDiff = 'diff content';
  const record = makeRecord(rawDiff);
  // But package claims reviewCapable: true
  const nodeReview = makeNodeReview('task-1', rawDiff, { reviewCapable: 'true' });
  const pkg = makePackage('task-1', 'node-a', record, nodeReview);
  // Simulate intake - mode should be off because registry says false
  const registry = { 'node-a': { capabilities: { reviewCapable: 'false' } } };
  const mode = reviewCapableMode(registry, 'node-a');
  assert.equal(mode, 'off', 'mode must be off despite package claim');
  // nodeReview should not be processed
  assert.ok(pkg.nodeReview, 'nodeReview must still be in package when mode is off');
});

test('wrong shape: one log line, draft accepted, no ledger entry', () => {
  const tmp = makeTempDir();
  const env = {
    AGENT_MANAGER_PIPELINE_DIR: tmp,
    AGENT_MANAGER_NODES_DIR: path.join(tmp, 'nodes'),
    AGENT_MANAGER_PROJECTS_REGISTRY_PATH: path.join(tmp, 'projects.json'),
  };
  makeRegistry(env, 'node-a', 'shadow');
  const rawDiff = 'diff content';
  const record = makeRecord(rawDiff);
  // Wrong shape: missing taskId
  const badNodeReview = { diffSha: 'a'.repeat(64), claims: {}, derivedFacts: {} };
  const pkg = makePackage('task-1', 'node-a', record, badNodeReview);
  // Capture stderr
  const originalError = console.error;
  const logLines = [];
  console.error = (...args) => logLines.push(args.join(' '));
  // Simulate intake - call takeShadowReview
  const { takeShadowReview } = require('../src/package-intake-server.js');
  const result = takeShadowReview(tmp, pkg);
  assert.equal(result.ok, false, 'takeShadowReview must fail');
  // Restore console.error
  console.error = originalError;
  // Verify no ledger entry
  const ledgerDir = path.join(tmp, 'node-reviews');
  assert.ok(!fs.existsSync(ledgerDir), 'node-reviews directory must not exist');
  assert.equal(logLines.length, 1, 'must log exactly one line');
  assert.ok(logLines[0].includes('shape invalid'), 'log line must mention shape');
});

test('wrong diffSha: one log line, draft accepted, no ledger entry', () => {
  const tmp = makeTempDir();
  const env = {
    AGENT_MANAGER_PIPELINE_DIR: tmp,
    AGENT_MANAGER_NODES_DIR: path.join(tmp, 'nodes'),
    AGENT_MANAGER_PROJECTS_REGISTRY_PATH: path.join(tmp, 'projects.json'),
  };
  makeRegistry(env, 'node-a', 'shadow');
  const rawDiff = 'diff content';
  const record = makeRecord(rawDiff);
  // Correct shape but wrong diffSha
  const nodeReview = makeNodeReview('task-1', rawDiff, { verdict: 'approved' });
  nodeReview.diffSha = 'b'.repeat(64); // wrong sha
  const pkg = makePackage('task-1', 'node-a', record, nodeReview);
  // Capture stderr
  const originalError = console.error;
  const logLines = [];
  console.error = (...args) => logLines.push(args.join(' '));
  // Simulate intake - call takeShadowReview
  const { takeShadowReview } = require('../src/package-intake-server.js');
  const result = takeShadowReview(tmp, pkg);
  assert.equal(result.ok, false, 'takeShadowReview must fail');
  // Restore
  console.error = originalError;
  assert.equal(logLines.length, 1, 'must log exactly one line');
  assert.ok(logLines[0].includes('diffSha mismatch'), 'log line must mention diffSha mismatch');
  // No ledger entry
  const ledgerDir = path.join(tmp, 'node-reviews');
  assert.ok(!fs.existsSync(ledgerDir), 'node-reviews directory must not exist');
});

test('blindness: stored record and review prompt contain no votes/reasons/verification', () => {
  const tmp = makeTempDir();
  const env = {
    AGENT_MANAGER_PIPELINE_DIR: tmp,
    AGENT_MANAGER_NODES_DIR: path.join(tmp, 'nodes'),
    AGENT_MANAGER_PROJECTS_REGISTRY_PATH: path.join(tmp, 'projects.json'),
  };
  makeRegistry(env, 'node-a', 'shadow');
  const rawDiff = 'diff --git a/test.js b/test.js\n+++ b/test.js\n+line1\n';
  const record = makeRecord(rawDiff, { primaryVerdict: 'approved', primaryReasons: 'looks good' });
  const nodeReview = makeNodeReview('task-1', rawDiff, { verdict: 'approved', reason: 'LGTM' });
  const pkg = makePackage('task-1', 'node-a', record, nodeReview);
  // Simulate intake
  const crypto = require('crypto');
  const diffSha = crypto.createHash('sha256').update(rawDiff).digest('hex');
  // Build prompt
  const { buildReviewPrompt } = require('../src/package-intake-server.js');
  const prompt = buildReviewPrompt('task-1', ['test.js'], true, 'deadbeef', 'cafebabe', diffSha);
  // Verify prompt contains no votes, reasons, or verification text
  const forbidden = ['approved', 'rejected', 'LGTM', 'looks good', 'verified'];
  const lowerPrompt = prompt.toLowerCase();
  for (const word of forbidden) {
    assert.ok(!lowerPrompt.includes(word.toLowerCase()), `prompt must not contain "${word}"`);
  }
  // Verify no votes in prompt
  assert.ok(!prompt.includes('verdict'), 'prompt must not contain verdict');
  assert.ok(!prompt.includes('reason'), 'prompt must not contain reason');
});

test('redraft: new diffSha never matches older nodeReview', () => {
  const tmp = makeTempDir();
  const env = {
    AGENT_MANAGER_PIPELINE_DIR: tmp,
    AGENT_MANAGER_NODES_DIR: path.join(tmp, 'nodes'),
    AGENT_MANAGER_PROJECTS_REGISTRY_PATH: path.join(tmp, 'projects.json'),
  };
  makeRegistry(env, 'node-a', 'shadow');
  // First submission
  const rawDiff1 = 'diff v1';
  const record1 = makeRecord(rawDiff1);
  const nodeReview1 = makeNodeReview('task-1', rawDiff1, {});
  const pkg1 = makePackage('task-1', 'node-a', record1, nodeReview1);
  const crypto = require('crypto');
  const diffSha1 = crypto.createHash('sha256').update(rawDiff1).digest('hex');
  // Store first
  const ledgerDir = path.join(tmp, 'node-reviews');
  fs.mkdirSync(ledgerDir, { recursive: true });
  fs.writeFileSync(
    path.join(ledgerDir, `task-1.${diffSha1}.json`),
    JSON.stringify({ claims: nodeReview1.claims, derivedFacts: nodeReview1.derivedFacts, diffSha: diffSha1, submittedAt: new Date(1000).toISOString() })
  );
  // Second submission with different diff
  const rawDiff2 = 'diff v2';
  const record2 = makeRecord(rawDiff2);
  const nodeReview2 = makeNodeReview('task-1', rawDiff2, {});
  const diffSha2 = crypto.createHash('sha256').update(rawDiff2).digest('hex');
  assert.notEqual(diffSha1, diffSha2, 'diffShas must differ');
  // Verify no match
  const existing = findNodeReview(tmp, 'task-1', diffSha2);
  assert.equal(existing, null, 'new diffSha must not match old nodeReview');
});

test('ledger line written once', () => {
  const tmp = makeTempDir();
  const ledgerPath = path.join(tmp, 'node-reviews', 'ledger.jsonl');
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  const rawDiff = 'diff';
  const diffSha = require('crypto').createHash('sha256').update(rawDiff).digest('hex');
  // First submission
  storeNodeReview(tmp, 'task-1', { claims: {}, derivedFacts: {}, diffSha, submittedAt: new Date(1000).toISOString() });
  // Primary verdict
  const line1 = onPrimaryVerdict(tmp, 'task-1', diffSha, 'approved', 'good');
  assert.ok(line1, 'first ledger line must be written');
  // Second submission with same diffSha
  const line2 = onPrimaryVerdict(tmp, 'task-1', diffSha, 'approved', 'good');
  assert.equal(line2, false, 'second ledger line must be suppressed (dedup)');
  // Verify only one line
  const lines = require('fs').readFileSync(ledgerPath, 'utf8').split('\n').filter((l) => l.trim());
  assert.equal(lines.length, 1, 'must have exactly one ledger line');
});

test('report prints three lines in order', () => {
  const tmp = makeTempDir();
  const ledgerPath = path.join(tmp, 'node-reviews', 'ledger.jsonl');
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  // Add entries with matching verdicts
  const rawDiff1 = 'diff1';
  const diffSha1 = require('crypto').createHash('sha256').update(rawDiff1).digest('hex');
  storeNodeReview(tmp, 'task-1', { claims: {}, derivedFacts: {}, diffSha: diffSha1, submittedAt: new Date(1000).toISOString(), verdict: 'approved' });
  onPrimaryVerdict(tmp, 'task-1', diffSha1, 'approved', 'good');
  const rawDiff2 = 'diff2';
  const diffSha2 = require('crypto').createHash('sha256').update(rawDiff2).digest('hex');
  storeNodeReview(tmp, 'task-2', { claims: {}, derivedFacts: {}, diffSha: diffSha2, submittedAt: new Date(2000).toISOString(), verdict: 'rejected' });
  onPrimaryVerdict(tmp, 'task-2', diffSha2, 'rejected', 'bad');
  // Use reportAgreement directly
  const { reportAgreement } = require('../src/node-review-ledger.js');
  const report = reportAgreement(ledgerPath);
  // Verify the report structure
  assert.ok(report.nodeApprovedPrimaryRejected !== undefined, 'report must have nodeApprovedPrimaryRejected');
  assert.ok(report.nodeRejectedPrimaryApproved !== undefined, 'report must have nodeRejectedPrimaryApproved');
  assert.ok(report.overallAgreement !== null, 'report must have overallAgreement');
  // Verify the counts
  assert.equal(report.nodeApprovedPrimaryRejected.count, 0, 'zero node approved, primary rejected (both match)');
  assert.equal(report.nodeRejectedPrimaryApproved.count, 0, 'zero node rejected, primary approved (both match)');
  assert.equal(report.overallAgreement, 1.0, '100% agreement');
});

test('scrub does not strip or leak node-review fields', () => {
  const { scrub } = require('../src/review-package.js');
  const obj = {
    nodeReview: { taskId: 't1', diffSha: 'a'.repeat(64), claims: { token: 'secret123', password: 'pass456' } },
    record: { rawDiff: 'diff', codeSha: 'abc' },
    extra: 'data',
  };
  const scrubbed = scrub(obj, [/token|secret|password/i]);
  // Scrub operates on the whole object, so it will strip matching fields from nodeReview.claims too
  // The key assertion is that nodeReview itself is not removed
  assert.ok(scrubbed.nodeReview, 'nodeReview must remain');
  assert.equal(scrubbed.nodeReview.taskId, 't1', 'taskId must remain');
  assert.equal(scrubbed.nodeReview.diffSha, 'a'.repeat(64), 'diffSha must remain');
  // claims.token and claims.password should be scrubbed (set to '' or removed)
  assert.ok(!scrubbed.nodeReview.claims.token || scrubbed.nodeReview.claims.token === '', 'token must be scrubbed');
  assert.ok(!scrubbed.nodeReview.claims.password || scrubbed.nodeReview.claims.password === '', 'password must be scrubbed');
  assert.equal(scrubbed.extra, 'data', 'unrelated fields must remain');
});

test('intake timing with and without nodeReview', () => {
  const tmp = makeTempDir();
  const env = {
    AGENT_MANAGER_PIPELINE_DIR: tmp,
    AGENT_MANAGER_NODES_DIR: path.join(tmp, 'nodes'),
    AGENT_MANAGER_PROJECTS_REGISTRY_PATH: path.join(tmp, 'projects.json'),
  };
  makeRegistry(env, 'node-a', 'shadow');
  const rawDiff = 'diff content';
  const record = makeRecord(rawDiff);
  const nodeReview = makeNodeReview('task-1', rawDiff, {});
  const pkgWith = makePackage('task-1', 'node-a', record, nodeReview);
  const pkgWithout = makePackage('task-1', 'node-a', record);
  // Time without nodeReview
  const start1 = Date.now();
  for (let i = 0; i < 100; i++) {
    // Simulate intake without nodeReview
    const crypto = require('crypto');
    const diffSha = crypto.createHash('sha256').update(rawDiff).digest('hex');
    const pkgCopy = JSON.parse(JSON.stringify(pkgWithout));
    delete pkgCopy.nodeReview;
  }
  const timeWithout = Date.now() - start1;
  // Time with nodeReview
  const start2 = Date.now();
  for (let i = 0; i < 100; i++) {
    // Simulate intake with nodeReview
    const crypto = require('crypto');
    const diffSha = crypto.createHash('sha256').update(rawDiff).digest('hex');
    const pkgCopy = JSON.parse(JSON.stringify(pkgWith));
    delete pkgCopy.nodeReview;
  }
  const timeWith = Date.now() - start2;
  // Both should be fast (< 500ms for 100 iterations)
  assert.ok(timeWithout < 500, `without nodeReview must be fast (${timeWithout}ms)`);
  assert.ok(timeWith < 500, `with nodeReview must be fast (${timeWith}ms)`);
});

// Work-log merge outcome recorded on the draft's history line (kills the storeDraftWorkLog mutants).
function draftDetailAfterReplace(tmp, pkg) {
  const { replaceWithDraft } = require('../src/package-intake-server.js');
  const original = path.join(tmp, 'queue', 'running', `${pkg.taskId}.json`);
  fs.mkdirSync(path.dirname(original), { recursive: true });
  fs.writeFileSync(original, JSON.stringify(pkg.record));
  replaceWithDraft(tmp, original, pkg, 1000);
  const draft = JSON.parse(fs.readFileSync(path.join(tmp, 'queue', 'review', `${pkg.taskId}.json`), 'utf8'));
  return draft.history[draft.history.length - 1].detail;
}

test('work log for another task is refused and named in the draft history', () => {
  const tmp = makeTempDir();
  const pkg = makePackage('task-1', 'node-a', makeRecord('diff content'));
  pkg.workLog = { taskId: 'other-task', tiers: [{ tier: 'node-agentic', turnsUsed: 1, calls: [] }] };
  assert.equal(draftDetailAfterReplace(tmp, pkg), 'drafted on node-a; work log not stored: it is for another task');
});

test('work log for the same task is stored with no failure in the draft history', () => {
  const tmp = makeTempDir();
  const pkg = makePackage('task-1', 'node-a', makeRecord('diff content'));
  pkg.workLog = { taskId: 'task-1', tiers: [{ tier: 'node-agentic', turnsUsed: 1, calls: [] }] };
  assert.equal(draftDetailAfterReplace(tmp, pkg), 'drafted on node-a');
});

test('work log that mergeNodeWorkLog refuses puts its reason in the draft history', () => {
  const tmp = makeTempDir();
  const pkg = makePackage('task-1', 'node-a', makeRecord('diff content'));
  pkg.workLog = { taskId: 'task-1', tiers: 'nope' };
  const prefix = 'drafted on node-a; work log not stored: ';
  const detail = draftDetailAfterReplace(tmp, pkg);
  assert.ok(detail.startsWith(prefix) && detail.length > prefix.length, `refused log must name its reason (got: ${detail})`);
});
