'use strict';
// Per-tick prefetch, fetch-count and time-budget behavior of adhoc-staleness-flag.js sweep.
// Uses a fake git runner and a fake clock against a temp pipeline dir: no live git remote or service.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { sweep } = require('../src/adhoc-staleness-flag.js');

function makePipeline(n) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adhoc-budget-'));
  const blocked = path.join(root, 'queue', 'blocked');
  fs.mkdirSync(blocked, { recursive: true });
  const createdAt = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
  const ids = [];
  for (let i = 0; i < n; i++) {
    const id = `adhoc-budget-${i}`;
    ids.push(id);
    const task = {
      id, title: `stale ${i}`, domain: 'adhoc', createdAt,
      promptContext: { rawText: `do thing ${i}` },
      stacked: { branch: `agent/branch-${i}` },
      history: [{ stage: 'exhausted', at: createdAt }],
    };
    fs.writeFileSync(path.join(blocked, `${id}.json`), JSON.stringify(task, null, 2));
  }
  return { root, ids, blocked };
}

function fakeRunner(impl) {
  const calls = [];
  return {
    calls,
    fetchBranches(repoRoot, branches, timeoutMs) {
      calls.push({ repoRoot, branches: [...branches], timeoutMs });
      return impl ? impl(repoRoot, branches, timeoutMs) : new Map(branches.map((b) => [b, true]));
    },
  };
}

function flaggedIds(pipe) {
  return pipe.ids.filter((id) => {
    const t = JSON.parse(fs.readFileSync(path.join(pipe.blocked, `${id}.json`), 'utf8'));
    return Boolean(t.stalenessFlag);
  });
}

// Test A: five stale records on five agent/ branches in one repo -> at most one fetch call for that repo.
test('A: five stale records on five branches make at most one fetch call per repo', async () => {
  const pipe = makePipeline(5);
  const runner = fakeRunner();
  const s = await sweep({ pipelineDir: pipe.root, repoRoot: pipe.root, gitRunner: runner, now: Date.now() });
  assert.ok(runner.calls.length <= 1, `expected at most one fetch call, got ${runner.calls.length}`);
  if (runner.calls.length === 1) assert.equal(runner.calls[0].branches.length, 5);
  assert.equal(s.deferred, 0);
});

// Test B: the clock passes the budget partway through -> sweep stops, deferred = unprocessed count, no flags for deferred records.
test('B: budget spent partway stops the sweep, counts deferred, writes no flags for them', async () => {
  const pipe = makePipeline(5);
  const runner = fakeRunner();
  let ticks = 0;
  const clock = () => (ticks++) * 100;   // each read advances 100 ms
  const s = await sweep({
    pipelineDir: pipe.root, repoRoot: pipe.root, gitRunner: runner, now: Date.now(),
    budgetMs: 350, clock,
  });
  assert.ok(s.deferred > 0, `expected deferred > 0, got ${s.deferred}`);
  const flagged = flaggedIds(pipe);
  assert.equal(flagged.length, s.flagged, 'flag files must match summary.flagged');
  assert.ok(flagged.length <= 5 - s.deferred, 'no flag may be written for a deferred record');
});

// Test C: a fetch that exceeds timeoutMs defers the affected records, logs the failure, and does not throw.
test('C: a timed-out fetch defers its records, logs, and does not throw', async () => {
  const pipe = makePipeline(3);
  const runner = fakeRunner(() => { throw Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' }); });
  const logged = [];
  const realErr = console.error;
  console.error = (...a) => logged.push(a.join(' '));
  let s;
  try {
    s = await sweep({ pipelineDir: pipe.root, repoRoot: pipe.root, gitRunner: runner, now: Date.now() });
  } finally {
    console.error = realErr;
  }
  assert.equal(s.deferred, 3);
  assert.equal(flaggedIds(pipe).length, 0);
  assert.ok(logged.some((l) => /fetch of agent\/branch-\d+ failed or timed out/.test(l)), 'failure must be logged');
});

// Test D: budget already spent before the prefetch -> no fetch call at all, every record is deferred.
test('D: a spent budget skips the prefetch and defers every record', async () => {
  const pipe = makePipeline(5);
  const runner = fakeRunner();
  let n = 0;
  const clock = () => (n++ === 0 ? 0 : 1000);   // start at 0, every later read is past the 100 ms budget
  const s = await sweep({
    pipelineDir: pipe.root, repoRoot: pipe.root, gitRunner: runner, now: Date.now(),
    budgetMs: 100, clock,
  });
  assert.equal(runner.calls.length, 0, 'no fetch may run once the budget is spent');
  assert.equal(s.deferred, 5);
  assert.equal(flaggedIds(pipe).length, 0);
});
