'use strict';
require('./test-tmp-cleanup');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { sweepKnownFixedFailures } = require('./fix-signature-sweep.js');
const { sweep } = require('./redo-supersede-sweep.js');
const { loadDoneFacts } = require('./done-record-index.js');

const quiet = () => {};
const tmp = (label) => fs.mkdtempSync(path.join(os.tmpdir(), `wire-${label}-`));

// A pipeline folder whose queue/done holds one record per key of records.
function pipelineWith(records) {
  const dir = tmp('pipe');
  const done = path.join(dir, 'queue', 'done');
  fs.mkdirSync(done, { recursive: true });
  for (const [id, body] of Object.entries(records)) fs.writeFileSync(path.join(done, `${id}.json`), JSON.stringify({ id, ...body }));
  return dir;
}

// Counts the done-folder record files read while fn runs. The index file is not inside a folder named done, so it is not counted.
async function countDoneReads(fn) {
  const orig = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function (p, ...rest) {
    const s = String(p);
    if (s.endsWith('.json') && path.basename(path.dirname(s)) === 'done') reads += 1;
    return orig.call(fs, p, ...rest);
  };
  try { return { out: await fn(), reads }; } finally { fs.readFileSync = orig; }
}

const FIX_FIXTURE = {
  'plain-1': {},
  'plain-2': {},
  cand: { supersededBy: { state: 'pending' }, history: [{ stage: 'applied', detail: 'agent/x' }] },
};

test('fix-signature-sweep: a second run over an unchanged done folder reads no done record, the facts decide every candidate', async () => {
  const opts = { pipelineDir: pipelineWith(FIX_FIXTURE), entries: [], dryRun: true, indexDir: tmp('idx') };
  await countDoneReads(() => sweepKnownFixedFailures(opts));
  const second = await countDoneReads(() => sweepKnownFixedFailures(opts));
  assert.equal(second.reads, 0);
});

test('fix-signature-sweep: the same outcome with the index as without it', async () => {
  const withIndex = await sweepKnownFixedFailures({ pipelineDir: pipelineWith(FIX_FIXTURE), entries: [], dryRun: true, indexDir: tmp('idx') });
  const without = await sweepKnownFixedFailures({ pipelineDir: pipelineWith(FIX_FIXTURE), entries: [], dryRun: true, indexDir: null });
  assert.deepEqual(withIndex.mergedDiscards, without.mergedDiscards);
  assert.deepEqual(withIndex.requeued, without.requeued);
});

const REDO_FIXTURE = {
  'redo-1': { promptContext: { redoOf: 'old-1' }, terminalDisposition: 'merged', mergedAt: '2026-10-31T00:07:23+00:00' },
  plain: {},
};

function redoRun(dir, posts, indexDir) {
  const project = { label: 'w', repoRoot: dir, pipelineDir: dir };
  const rows = [{ branch: 'agent/old', headSha: 'abc123', taskId: 'old-1', verdict: 'needs-work', hub: null, project: { label: 'w', repoRoot: dir } }];
  const request = async (method, url, body) => {
    if (method === 'GET') return { status: 200, json: rows };
    posts.push({ url, body });
    return { status: 200, json: {} };
  };
  return sweep({ projects: [project], request, env: { AGENT_MANAGER_QUEUE_EVENTS: 'off' }, log: quiet, indexDir });
}

test('redo-supersede-sweep: a second run over an unchanged done folder reads no done record and still acts', async () => {
  const dir = pipelineWith(REDO_FIXTURE);
  const idx = tmp('idx');
  await countDoneReads(() => redoRun(dir, [], idx));
  const second = await countDoneReads(() => redoRun(dir, [], idx));
  assert.equal(second.reads, 0);
  assert.equal(second.out.redos, 1);
});

test('redo-supersede-sweep: the same outcome with the index as without it', async () => {
  const withPosts = [];
  const withoutPosts = [];
  const withIndex = await redoRun(pipelineWith(REDO_FIXTURE), withPosts, tmp('idx'));
  const without = await redoRun(pipelineWith(REDO_FIXTURE), withoutPosts, null);
  assert.deepEqual([withIndex.redos, withIndex.recorded], [without.redos, without.recorded]);
  assert.deepEqual(withPosts.map((p) => p.body), withoutPosts.map((p) => p.body));
});

test('done-record-index: a record rewritten at the same size with its mtime restored is read again', () => {
  const done = path.join(tmp('pipe'), 'done');
  fs.mkdirSync(done, { recursive: true });
  const idx = tmp('idx');
  const f = path.join(done, 'r.json');
  fs.writeFileSync(f, JSON.stringify({ id: 'r', title: 'aaaa' }));
  const before = fs.statSync(f);
  assert.equal(loadDoneFacts(done, { indexDir: idx, log: quiet })[0].title, 'aaaa');
  fs.writeFileSync(f, JSON.stringify({ id: 'r', title: 'bbbb' }));
  fs.utimesSync(f, before.atime, before.mtime);
  assert.equal(fs.statSync(f).size, before.size);
  assert.equal(loadDoneFacts(done, { indexDir: idx, log: quiet })[0].title, 'bbbb');
});
