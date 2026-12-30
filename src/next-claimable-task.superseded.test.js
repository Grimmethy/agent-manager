'use strict';
require('./test-tmp-cleanup');
delete process.env.AGENT_MANAGER_CRITICAL_STATE_DIR;
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const CACHE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'nct-superseded-cache-'));
process.env.AGENT_MANAGER_QUEUE_CACHE_DIR = CACHE_ROOT;
delete process.env.AGENT_MANAGER_PRIORITY_MODE;
process.on('exit', () => { try { fs.rmSync(CACHE_ROOT, { recursive: true, force: true }); } catch (_) { /* best-effort */ } });
const { pickClaimableTasks } = require('./next-claimable-task.js');

function pending() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nct-superseded-'));
  const dir = path.join(root, 'queue', 'pending');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function put(dir, id, extra = {}) {
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, source: 'trouble_log', promptContext: {}, ...extra }));
}
const sup = { kind: 'replaced-by', taskId: 'HUB0027-02', note: 'superseded by inventory-plugin HUB0027 merged abc123' };

test('a pending record with a replaced-by link noted "superseded by ..." is not claimable, and the skip says why', () => {
  const dir = pending();
  put(dir, 'sup-1', { links: [sup] });
  put(dir, 'plain-1');
  const skips = [];
  const got = pickClaimableTasks(dir, 'lane-a', { onSkip: (s) => skips.push(s) });
  assert.deepEqual(got, ['plain-1.json']);
  assert.equal(skips.length, 1);
  assert.equal(skips[0].name, 'sup-1.json');
  assert.match(skips[0].reason, /^superseded by inventory-plugin HUB0027/);
});

test('the same record without the link is claimable', () => {
  const dir = pending();
  put(dir, 'a-1');
  assert.deepEqual(pickClaimableTasks(dir, 'lane-a'), ['a-1.json']);
});

test('a replaced-by link whose note does not start "superseded by " does not stop a claim', () => {
  const dir = pending();
  put(dir, 'b-1', { links: [{ kind: 'replaced-by', taskId: 'x', note: 'needs-work replacement' }] });
  put(dir, 'b-2', { links: [{ kind: 'repairs', taskId: 'x', note: 'superseded by something' }] });
  put(dir, 'b-3', { links: 'not a list' });
  assert.deepEqual(pickClaimableTasks(dir, 'lane-a').sort(), ['b-1.json', 'b-2.json', 'b-3.json']);
});

test('a record pinned to this lane by the operator is still offered', () => {
  const dir = pending();
  put(dir, 'c-1', { links: [sup], pinnedWorker: 'lane-a' });
  assert.deepEqual(pickClaimableTasks(dir, 'lane-a'), ['c-1.json']);
});
