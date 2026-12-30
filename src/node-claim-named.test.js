'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for claimNamed (node-claim.js): the named pull for one task id. Each test builds its own temp pipeline dir (the records and
// queue) and temp nodes folder (the leases). No registry server or live service is touched, and AGENT_MANAGER_PROJECTS_PATH points
// at a missing file so no real projects.json is read.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { claimNamed } = require('./node-claim.js');
const { lendLease } = require('./lease-ledger.js');
const { SOURCE: QUESTION_SOURCE } = require('./question.js');

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-claim-named-'));
  const pipe = path.join(root, 'pipe');
  const pending = path.join(pipe, 'queue', 'pending');
  fs.mkdirSync(pending, { recursive: true });
  const nodesDir = path.join(root, 'nodes');
  fs.mkdirSync(nodesDir, { recursive: true });
  const env = {
    AGENT_MANAGER_NODE_ID: 'wok',
    AGENT_MANAGER_NODES_DIR: nodesDir,
    AGENT_MANAGER_PROJECTS_PATH: path.join(root, 'no-projects.json'),
  };
  return { root, pipe, pending, nodesDir, env };
}

function writeTask(ctx, id, fields = {}) {
  const file = path.join(ctx.pending, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify({ id, title: id, source: 'manual', domain: 'adhoc', ...fields }));
  return file;
}

// Everything a refusal must leave alone: the queue listing, the record bytes, and the ledger bytes.
function snapshot(ctx, id) {
  const ledgerFile = path.join(ctx.nodesDir, 'leases.json');
  return {
    queue: fs.readdirSync(ctx.pending).sort(),
    record: id ? fs.readFileSync(path.join(ctx.pending, `${id}.json`), 'utf8') : null,
    ledger: fs.existsSync(ledgerFile) ? fs.readFileSync(ledgerFile, 'utf8') : null,
  };
}

function named(ctx, id, extra = {}) {
  return claimNamed(id, {
    nodeId: 'wok',
    claimant: 'wok',
    pipelineDirs: [ctx.pipe],
    env: ctx.env,
    now: Date.now(),
    readRemote: () => '',
    skipped: [],
    ...extra,
  });
}

function assertRefused(ctx, id, reason, extra = {}) {
  const before = snapshot(ctx, id);
  const skipped = [];
  const result = named(ctx, id, { ...extra, skipped });
  assert.equal(result.task, null);
  assert.equal(result.reason, reason);
  assert.ok(skipped.some((s) => s.taskId === id && s.reason === reason), `skipped records ${reason}`);
  assert.deepEqual(snapshot(ctx, id), before, 'record, queue and ledger are unchanged');
}

test('a named free task is returned, and its record shows it leased and stamped', () => {
  const ctx = setup();
  const file = writeTask(ctx, 'free-task');
  const result = named(ctx, 'free-task');
  assert.equal(result.reason, null);
  assert.equal(result.task.id, 'free-task');
  assert.equal(result.task.leasedTo, 'wok');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).leasedTo, 'wok', 'the record on disk is stamped');
  const leases = JSON.parse(fs.readFileSync(path.join(ctx.nodesDir, 'leases.json'), 'utf8'));
  assert.ok(leases['free-task'], 'the lease is in the temp nodes folder');
});

test('refusal: a question is never offered to a node', () => {
  const ctx = setup();
  writeTask(ctx, 'q-task', { source: QUESTION_SOURCE });
  assertRefused(ctx, 'q-task', 'question-stays-on-primary');
});

test('refusal: premium task when skipPremium is on', () => {
  const ctx = setup();
  writeTask(ctx, 'p-task', { premiumPriority: true });
  assertRefused(ctx, 'p-task', 'premium-skipped', { env: { ...ctx.env, AGENT_MANAGER_NODE_SKIP_PREMIUM: 'true' } });
});

test('refusal: past the cloud pass cap for a cloud-only node', () => {
  const ctx = setup();
  writeTask(ctx, 'c-task');
  assertRefused(ctx, 'c-task', 'past-cloud-pass-cap', {
    env: { ...ctx.env, AGENT_MANAGER_NODE_CLOUD_ONLY: 'wok' },
    pastCloudCap: () => true,
  });
});

test('refusal: pinned to another worker', () => {
  const ctx = setup();
  writeTask(ctx, 'pin-task', { pinnedWorker: 'other' });
  assertRefused(ctx, 'pin-task', 'pinned-to-another-worker');
});

test('refusal: blocked twice on this node', () => {
  const ctx = setup();
  writeTask(ctx, 'blk-task', {
    history: [{ stage: 'node-blocked wok' }, { stage: 'node-blocked wok' }],
  });
  assertRefused(ctx, 'blk-task', 'node-blocked-twice');
});

test('refusal: class not offered', () => {
  const ctx = setup();
  writeTask(ctx, 'cls-task', { taskClass: 'alpha' });
  assertRefused(ctx, 'cls-task', 'class-not-offered', { classes: ['beta'] });
});

test('refusal: dependsOn not merged (an id that is not merged anywhere)', () => {
  const ctx = setup();
  writeTask(ctx, 'dep-task', { dependsOn: ['HUB9999-unmerged-test-dep'] });
  assertRefused(ctx, 'dep-task', 'dependency-not-merged');
});

test('refusal: already leased (the record names another claimant)', () => {
  const ctx = setup();
  writeTask(ctx, 'held-task', { leasedTo: 'other' });
  assertRefused(ctx, 'held-task', 'already-leased');
});

test('refusal: already leased (the ledger has a live lent row for another node)', () => {
  const ctx = setup();
  writeTask(ctx, 'lent-task');
  lendLease('lent-task', 'other', { ttlMs: 3600000, now: Date.now(), env: ctx.env });
  assertRefused(ctx, 'lent-task', 'already-leased');
});

test('a missing id returns null with task-not-found and changes nothing', () => {
  const ctx = setup();
  writeTask(ctx, 'other-free');
  const before = snapshot(ctx, null);
  const result = named(ctx, 'no-such-task');
  assert.equal(result.task, null);
  assert.equal(result.reason, 'task-not-found');
  assert.deepEqual(snapshot(ctx, null), before);
});

test('a named request never returns a different task', () => {
  const ctx = setup();
  writeTask(ctx, 'refused-task', { pinnedWorker: 'other' });
  writeTask(ctx, 'free-task-2');
  const refused = named(ctx, 'refused-task');
  assert.equal(refused.task, null, 'the refused id gives null, not the free task');
  assert.notEqual(refused.task && refused.task.id, 'free-task-2');
  const missing = named(ctx, 'no-such-task');
  assert.equal(missing.task, null, 'a missing id gives null, not the free task');
  const leasesFile = path.join(ctx.nodesDir, 'leases.json');
  assert.equal(fs.existsSync(leasesFile), false, 'no lease was written for either refusal');
});
