'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { classifyStaleTask, sweep } = require('./adhoc-staleness-flag.js');

// --- classifyStaleTask (pure) ---------------------------------------------------------

test('already-implemented-strong -> retire / high', () => {
  const strong = classifyStaleTask({ task: { id: 't' }, reasons: ['retries-exhausted', 'already-implemented-strong'], evidence: ['asks to add `foo` -- already defined in src/x.js'] });
  assert.equal(strong.reason, 'already-implemented');
  assert.equal(strong.disposition, 'retire');
  assert.equal(strong.confidence, 'high');
  assert.equal(strong.confidenceSource, 'deterministic-rule');
});

test('invalid-premise -> retire / high', () => {
  const f = classifyStaleTask({ task: { id: 't' }, reasons: ['invalid-premise'], evidence: ['every file this task names is absent'] });
  assert.equal(f.confidence, 'high');
  assert.equal(f.confidenceSource, 'deterministic-rule');
  assert.equal(f.disposition, 'retire');
});

test('duplicate of an already-done task -> retire / high; of a live task -> medium', () => {
  const done = classifyStaleTask({ task: { id: 't', promptContext: { newFile: 'src/shared.js' } }, reasons: ['duplicate-of'], evidence: [], duplicateOf: { id: 'other', state: 'merged', sim: 0.8, record: { id: 'other', promptContext: { newFile: 'src/shared.js' } } } });
  assert.equal(done.confidence, 'high');
  assert.equal(done.confidenceSource, 'deterministic-rule');
  const live = classifyStaleTask({ task: { id: 't', promptContext: { newFile: 'src/shared.js' } }, reasons: ['duplicate-of'], evidence: [], duplicateOf: { id: 'other', state: 'blocked', sim: 0.7, record: { id: 'other', promptContext: { newFile: 'src/shared.js' } } } });
  assert.equal(live.confidence, 'medium');
  assert.equal(live.confidenceSource, 'heuristic-default');
});

test('decompose-loop -> re-scope / medium', () => {
  const f = classifyStaleTask({ task: { id: 't' }, reasons: ['retries-exhausted', 'decompose-loop'], evidence: [] });
  assert.equal(f.reason, 'decompose-loop');
  assert.equal(f.disposition, 're-scope');
  assert.equal(f.confidence, 'medium');
  assert.equal(f.confidenceSource, 'heuristic-default');
});

test('retries-exhausted only -> capability-ceiling / medium', () => {
  const f = classifyStaleTask({ task: { id: 't' }, reasons: ['retries-exhausted'], evidence: [] });
  assert.equal(f.disposition, 'capability-ceiling');
  assert.equal(f.confidence, 'medium');
  assert.equal(f.confidenceSource, 'heuristic-default');
});

test('stale-age only, or possibly-resolved only -> null (staleness_audit source owns these)', () => {
  assert.equal(classifyStaleTask({ task: { id: 't' }, reasons: ['stale-age'], evidence: [] }), null);
  assert.equal(classifyStaleTask({ task: { id: 't' }, reasons: ['possibly-resolved'], evidence: [], touchedFiles: ['src/x.js'] }), null);
});

// --- sweep ---------------------------------------------------------------------------

function tmpPipeline() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adhoc-stale-'));
  for (const d of ['blocked', 'needs-clarification', 'pending', 'done', 'coordinating']) {
    fs.mkdirSync(path.join(dir, 'queue', d), { recursive: true });
  }
  return dir;
}

function writeTask(pipelineDir, state, task) {
  fs.writeFileSync(path.join(pipelineDir, 'queue', state, `${task.id}.json`), JSON.stringify(task, null, 2));
}

function readTask(pipelineDir, state, id) {
  return JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', state, `${id}.json`), 'utf8'));
}

const exhaustedTask = (id, extra = {}) => ({
  id, source: 'manual', domain: 'adhoc', status: 'blocked',
  title: `do the ${id} thing`,
  createdAt: new Date(Date.now() - 2 * 86400000).toISOString(),
  history: [{ stage: 'blocked', at: new Date().toISOString() }, { stage: 'exhausted', at: new Date().toISOString() }],
  ...extra,
});

test('sweep stamps a high-confidence flag with no vote, and never moves the file', async () => {
  const dir = tmpPipeline();
  writeTask(dir, 'needs-clarification', exhaustedTask('dup-a', { title: 'wire the plugin marketplace catalog panel', promptContext: { newFile: 'src/marketplace-catalog.js' } }));
  writeTask(dir, 'done', { id: 'dup-b', title: 'wire the plugin marketplace catalog panel', status: 'merged', createdAt: new Date().toISOString(), promptContext: { newFile: 'src/marketplace-catalog.js' } });

  const majorityVote = () => { throw new Error('vote should not be called for high confidence'); };
  const s = await sweep({ pipelineDir: dir, repoRoot: null, majorityVote, now: Date.now() });

  assert.ok(fs.existsSync(path.join(dir, 'queue', 'needs-clarification', 'dup-a.json')), 'file stays put');
  const t = readTask(dir, 'needs-clarification', 'dup-a');
  assert.equal(t.stalenessFlag.reason, 'duplicate-of');
  assert.equal(t.stalenessFlag.confidence, 'high');
  assert.equal(s.highConfidence, 1);
});

test('sweep is idempotent -- a second run does not re-stamp or duplicate history', async () => {
  const dir = tmpPipeline();
  writeTask(dir, 'blocked', exhaustedTask('ceil-1'));
  const mv = async () => ({ confident: false, verdict: null, realVoteCount: 3, requestedVotes: 3 });
  await sweep({ pipelineDir: dir, repoRoot: null, majorityVote: mv, now: Date.now() });
  const after1 = readTask(dir, 'blocked', 'ceil-1');
  const hist1 = after1.history.length;
  await sweep({ pipelineDir: dir, repoRoot: null, majorityVote: mv, now: Date.now() });
  const after2 = readTask(dir, 'blocked', 'ceil-1');
  assert.equal(after2.history.length, hist1, 'no new history event on the second run');
});

test('vote is OFF by default -- a medium candidate is stamped directly, no majorityVote call', async () => {
  const dir = tmpPipeline();
  writeTask(dir, 'blocked', exhaustedTask('nov-1'));
  const boom = () => { throw new Error('vote must not run unless AGENT_MANAGER_ADHOC_STALENESS_VOTE=true'); };
  const s = await sweep({ pipelineDir: dir, repoRoot: null, majorityVote: boom, now: Date.now() });
  assert.equal(s.voted, 0);
  assert.equal(readTask(dir, 'blocked', 'nov-1').stalenessFlag.confidence, 'medium');
  assert.equal(readTask(dir, 'blocked', 'nov-1').stalenessFlag.confidenceSource, 'heuristic-default');
});

test('with the vote enabled: DENY drops the flag + Keep cooldown; CONFIRM promotes to high', async () => {
  process.env.AGENT_MANAGER_ADHOC_STALENESS_VOTE = 'true';
  delete require.cache[require.resolve('./adhoc-staleness-flag.js')];
  const { sweep: voteSweep } = require('./adhoc-staleness-flag.js');
  try {
    const dir = tmpPipeline();
    writeTask(dir, 'blocked', exhaustedTask('keep-1'));
    await voteSweep({ pipelineDir: dir, repoRoot: null, majorityVote: async () => ({ confident: true, verdict: 'DENY', realVoteCount: 3, requestedVotes: 3 }), now: Date.now() });
    const t = readTask(dir, 'blocked', 'keep-1');
    assert.equal(t.stalenessFlag, undefined);
    assert.ok(Date.parse(t.stalenessKeep.until) > Date.now());
    const boom = () => { throw new Error('should not vote a cooled-down task'); };
    const s2 = await voteSweep({ pipelineDir: dir, repoRoot: null, majorityVote: boom, now: Date.now() });
    assert.equal(s2.flagged, 0);

    const dir2 = tmpPipeline();
    writeTask(dir2, 'blocked', exhaustedTask('conf-1'));
    await voteSweep({ pipelineDir: dir2, repoRoot: null, majorityVote: async () => ({ confident: true, verdict: 'CONFIRM', realVoteCount: 3, requestedVotes: 3 }), now: Date.now() });
    assert.equal(readTask(dir2, 'blocked', 'conf-1').stalenessFlag.confidence, 'high');
    assert.equal(readTask(dir2, 'blocked', 'conf-1').stalenessFlag.confidenceSource, 'model-vote');
  } finally {
    delete process.env.AGENT_MANAGER_ADHOC_STALENESS_VOTE;
    delete require.cache[require.resolve('./adhoc-staleness-flag.js')];
  }
});

test('sweep() resolves when fs.readdirSync throws EACCES on the first SCAN_DIRS entry (blocked)', async () => {
  const dir = tmpPipeline();
  const blockedDir = path.join(dir, 'queue', 'blocked');
  const original = fs.readdirSync;
  const eacces = Object.assign(new Error(`EACCES: permission denied, scandir '${blockedDir}'`), { code: 'EACCES' });
  fs.readdirSync = (p, opts) => {
    if (path.resolve(String(p)) === path.resolve(blockedDir)) throw eacces;
    return original.call(fs, p, opts);
  };
  try {
    // A scannable task in the OTHER scan dir, so the sweep would have work to do had the
    // EACCES on 'blocked' not been tolerated.
    writeTask(dir, 'needs-clarification', exhaustedTask('eac-1'));
    await assert.doesNotReject(
      sweep({ pipelineDir: dir, repoRoot: null, majorityVote: async () => ({}), now: Date.now() }),
      'sweep() must resolve even when readdirSync throws EACCES on the first SCAN_DIRS entry',
    );
  } finally {
    fs.readdirSync = original;
  }
});

test('kill switch disables the sweep entirely', async () => {
  const dir = tmpPipeline();
  writeTask(dir, 'blocked', exhaustedTask('off-1'));
  process.env.AGENT_MANAGER_ADHOC_STALENESS_FLAG = 'false';
  const s = await sweep({ pipelineDir: dir, repoRoot: null, majorityVote: async () => ({}), now: Date.now() });
  delete process.env.AGENT_MANAGER_ADHOC_STALENESS_FLAG;
  assert.equal(s.scanned, 0);
  assert.equal(readTask(dir, 'blocked', 'off-1').stalenessFlag, undefined);
});

// --- coordinating-hub tests ----------------------------------------------------------
// sweep() captured findStalenessCandidates at require time (destructured from
// staleness-audit.js), so patching the exports object later is a no-op. Instead we
// swap the module's cached exports, drop the already-loaded adhoc-staleness-flag
// module from the cache, re-require a fresh sweep bound to our candidates, and
// restore both in a finally.

function withPatchedSweep(candidates) {
  const auditPath = require.resolve('./staleness-audit.js');
  const flagPath = require.resolve('./adhoc-staleness-flag.js');
  const origAudit = require.cache[auditPath].exports;
  require.cache[auditPath].exports = Object.assign({}, origAudit, {
    findStalenessCandidates: () => candidates,
  });
  delete require.cache[flagPath];
  return async (opts) => {
    try {
      return require('./adhoc-staleness-flag.js').sweep(opts);
    } finally {
      require.cache[auditPath].exports = origAudit;
      delete require.cache[flagPath];
    }
  };
}

test('coordinating task with already-implemented-strong candidate gets retire/high flag', async () => {
  const dir = tmpPipeline();
  const task = {
    id: 'coord-a', domain: 'adhoc', title: 'add function computeGreeting', status: 'blocked',
    history: [{ stage: 'exhausted', at: new Date().toISOString() }],
  };
  writeTask(dir, 'coordinating', task);
  const candidates = [
    { task, reasons: ['already-implemented-strong'], evidence: ['asks to add `computeGreeting` -- already defined in src/x.js'] },
  ];
  await withPatchedSweep(candidates)({ pipelineDir: dir, repoRoot: null, majorityVote: async () => ({}), now: Date.now() });
  const t = readTask(dir, 'coordinating', 'coord-a');
  assert.equal(t.stalenessFlag.reason, 'already-implemented');
  assert.equal(t.stalenessFlag.disposition, 'retire');
  assert.equal(t.stalenessFlag.confidence, 'high');
});

test('coordinating task with no matching candidate is left untouched', async () => {
  const dir = tmpPipeline();
  writeTask(dir, 'coordinating', {
    id: 'coord-b', domain: 'adhoc', title: 'brand new feature nobody else covers',
    createdAt: new Date().toISOString(),
  });
  const before = readTask(dir, 'coordinating', 'coord-b');
  await withPatchedSweep([])({ pipelineDir: dir, repoRoot: null, majorityVote: async () => ({}), now: Date.now() });
  const t = readTask(dir, 'coordinating', 'coord-b');
  assert.equal(t.stalenessFlag, undefined);
  assert.deepEqual(t, before, 'task file unchanged');
});

test('coordinating task with a fresh flag within TTL is not re-stamped', async () => {
  const dir = tmpPipeline();
  const now = Date.now();
  const flaggedAt = new Date(now - 60_000).toISOString();
  const task = {
    id: 'coord-c', domain: 'adhoc', title: 'add function computeGreeting', status: 'blocked',
    stalenessFlag: { reason: 'already-implemented', disposition: 'retire', confidence: 'high', flaggedAt },
  };
  writeTask(dir, 'coordinating', task);
  const histLen = (task.history || []).length;
  const candidates = [
    { task, reasons: ['already-implemented-strong'], evidence: ['asks to add `computeGreeting` -- already defined in src/x.js'] },
  ];
  await withPatchedSweep(candidates)({ pipelineDir: dir, repoRoot: null, majorityVote: async () => ({}), now: now + 120_000 });
  const t = readTask(dir, 'coordinating', 'coord-c');
  assert.equal(t.stalenessFlag.flaggedAt, flaggedAt, 'flaggedAt unchanged (fresh guard skipped re-stamp)');
  assert.equal((t.history || []).length, histLen, 'history length unchanged');
});

// --- same-hub sibling guard ------------------------------------------------------------
// Siblings share one large paragraph (the hub contract) and differ only in a short unique
// paragraph. Protected cases: different parent, and both parents missing, must NOT be suppressed.

const SHARED_PARA = 'The shared contract requires the sweep to read every queued task file, classify each candidate by its deterministic evidence, stamp flags in place, and never move archive or delete any queue file while human review remains the only path to retirement for ambiguous work across every piece of the hub.';

const noVote = async () => { throw new Error('majorityVote must not run in sibling tests'); };

function siblingTask(id, promptExtra, uniqueText) {
  return {
    id, source: 'manual', domain: 'adhoc', status: 'needs-clarification',
    title: 'sibling piece of the hub contract',
    createdAt: new Date().toISOString(),
    promptContext: { rawText: `${SHARED_PARA}\n\n${uniqueText}`, ...promptExtra },
  };
}

test('same-hub siblings with a large shared paragraph are suppressed and not retire-flagged', async () => {
  const dir = tmpPipeline();
  writeTask(dir, 'needs-clarification', siblingTask('adhoc-sib-a', { decomposedFrom: 'HUB0437' }, 'Piece one adds the banana ledger column.'));
  writeTask(dir, 'needs-clarification', siblingTask('adhoc-sib-b', { decomposedFrom: 'HUB0437' }, 'Piece two wires the orange export button.'));
  const s = await sweep({ pipelineDir: dir, repoRoot: null, majorityVote: noVote, now: Date.now() });
  assert.equal(s.sameHubSuppressed, 1, 'the sibling pair is counted as one suppression');
  for (const id of ['adhoc-sib-a', 'adhoc-sib-b']) {
    const f = readTask(dir, 'needs-clarification', id).stalenessFlag;
    assert.ok(!f || f.disposition !== 'retire', `${id} must not carry a retire flag`);
  }
});

test('suppressed sibling pair writes exactly one advisory history event per task and counts one suppression', async () => {
  const dir = tmpPipeline();
  writeTask(dir, 'needs-clarification', siblingTask('adhoc-hist-a', { decomposedFrom: 'HUB0437' }, 'Piece one adds the cherry ledger column.'));
  writeTask(dir, 'needs-clarification', siblingTask('adhoc-hist-b', { decomposedFrom: 'HUB0437' }, 'Piece two wires the lemon export button.'));
  const s = await sweep({ pipelineDir: dir, repoRoot: null, majorityVote: noVote, now: Date.now() });
  assert.equal(s.sameHubSuppressed, 1, 'one pair, one suppression');
  for (const id of ['adhoc-hist-a', 'adhoc-hist-b']) {
    const adv = (readTask(dir, 'needs-clarification', id).history || [])
      .filter((h) => h && h.stage === 'advisory' && String(h.detail).startsWith('duplicate-of suppressed'));
    assert.equal(adv.length, 1, `${id} gets exactly one suppression advisory event`);
  }
});

test('protected: a duplicate of a done task from a different parent is still retire/high', async () => {
  const dir = tmpPipeline();
  const text = 'wire the plugin marketplace catalog panel with search filters and pagination';
  writeTask(dir, 'needs-clarification', exhaustedTask('adhoc-xp-a', { title: text, promptContext: { rawText: text, decomposedFrom: 'HUB0100', newFile: 'src/plugin-catalog.js' } }));
  writeTask(dir, 'done', { id: 'adhoc-xp-b', title: text, status: 'merged', createdAt: new Date().toISOString(), promptContext: { rawText: text, decomposedFrom: 'HUB0200', newFile: 'src/plugin-catalog.js' } });
  const s = await sweep({ pipelineDir: dir, repoRoot: null, majorityVote: noVote, now: Date.now() });
  const t = readTask(dir, 'needs-clarification', 'adhoc-xp-a');
  assert.equal(t.stalenessFlag.disposition, 'retire');
  assert.equal(t.stalenessFlag.confidence, 'high');
  assert.equal(s.sameHubSuppressed, 0, 'different parents are never suppressed');
});

test('protected: two tasks with both parent fields missing are not siblings and are still evaluated', async () => {
  const dir = tmpPipeline();
  const text = 'add the orchard harvest report page with weekly totals';
  const mk = (id) => ({ id, source: 'manual', domain: 'adhoc', status: 'needs-clarification', title: text, createdAt: new Date().toISOString(), promptContext: { rawText: text, newFile: 'src/orchard-harvest.js' } });
  writeTask(dir, 'needs-clarification', mk('adhoc-np-a'));
  writeTask(dir, 'needs-clarification', mk('adhoc-np-b'));
  const s = await sweep({ pipelineDir: dir, repoRoot: null, majorityVote: noVote, now: Date.now() });
  assert.equal(s.sameHubSuppressed, 0, 'undefined parent fields never match');
  const f = readTask(dir, 'needs-clarification', 'adhoc-np-a').stalenessFlag;
  assert.ok(f, 'still evaluated and flagged');
  assert.equal(f.reason, 'duplicate-of');
});

test('protected: unrelated tasks with no shared parent and the same overlap are still flagged', async () => {
  const dir = tmpPipeline();
  const text = 'add the vineyard irrigation schedule editor with per-block timers';
  writeTask(dir, 'needs-clarification', { id: 'adhoc-ur-a', source: 'manual', domain: 'adhoc', status: 'needs-clarification', title: text, createdAt: new Date().toISOString(), promptContext: { rawText: text, newFile: 'src/vineyard-irrigation.js' } });
  writeTask(dir, 'needs-clarification', { id: 'adhoc-ur-b', source: 'manual', domain: 'adhoc', status: 'needs-clarification', title: text, createdAt: new Date().toISOString(), promptContext: { rawText: text, newFile: 'src/vineyard-irrigation.js' } });
  const s = await sweep({ pipelineDir: dir, repoRoot: null, majorityVote: noVote, now: Date.now() });
  assert.equal(s.sameHubSuppressed, 0, 'unrelated tasks are never suppressed');
  for (const id of ['adhoc-ur-a', 'adhoc-ur-b']) {
    const f = readTask(dir, 'needs-clarification', id).stalenessFlag;
    assert.ok(f, `${id} still flagged`);
    assert.equal(f.reason, 'duplicate-of');
  }
});

// --- staleness sweep write-path fixes ---------------------------------------------------
// These tests cover the three behaviors called out in HUB1107:
//   1. A task moved/deleted between the sweep's read and its write is NOT recreated at
//      the stale (captured) path.
//   2. classifyStaleTask does NOT return invalid-premise when the task text signals it
//      creates a new file (e.g. "create src/x.js (new)").
//   3. A missing-file reference that is NOT marked as new still IS flagged invalid-premise.

test('sweep skips write when task file is gone between capture and write (no ghost recreation)', async () => {
  const dir = tmpPipeline();
  const origExistsSync = fs.existsSync;
  let callCount = 0;
  fs.existsSync = (p) => {
    // First call (verifySameQueueState pre-write) sees the file; subsequent calls
    // (including the fs.openSync r+ probe inside writeFlag) see a missing file, simulating
    // the file being deleted between capture and write.
    callCount += 1;
    if (callCount === 1) return origExistsSync.call(fs, p);
    return false;
  };
  try {
    writeTask(dir, 'blocked', exhaustedTask('move-1'));
    const filePath = path.join(dir, 'queue', 'blocked', 'move-1.json');
    assert.ok(fs.existsSync(filePath), 'file exists before sweep');
    await sweep({ pipelineDir: dir, repoRoot: null, majorityVote: async () => ({}), now: Date.now() });
    assert.ok(!fs.existsSync(filePath), 'file at captured path was NOT recreated (ghost prevented)');
  } finally {
    fs.existsSync = origExistsSync;
  }
});

test('classifyStaleTask returns null for invalid-premise when task text says "create src/x.js (new)"', () => {
  const result = classifyStaleTask(
    { task: { id: 't' }, reasons: ['invalid-premise'], evidence: ['every file this task names is absent'] },
    'create src/x.js (new)',
  );
  assert.equal(result, null, 'new-file intent suppresses invalid-premise');
});

test('classifyStaleTask still returns invalid-premise for missing-file reference not marked as new', () => {
  const result = classifyStaleTask(
    { task: { id: 't' }, reasons: ['invalid-premise'], evidence: ['every file this task names is absent'] },
    'patch src/y.js to wire the exporter barrel',
  );
  assert.ok(result, 'result is non-null');
  assert.equal(result.reason, 'invalid-premise');
  assert.equal(result.confidence, 'high');
});

// HUB0959-04: sweep passes knownRepoRoots through, so files that live in a named registered repo are not flagged invalid-premise.
test('HUB0959-04: sweep does not flag invalid-premise when the named files live in a registered repo the task names', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'adhoc-stale-repo-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'adhoc-stale-other-'));
  fs.mkdirSync(path.join(other, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(other, 'docs', 'deploy-guide.md'), 'x');
  const task = (id) => exhaustedTask(id, { promptContext: { rawText: 'In the questforge repo, update docs/deploy-guide.md for the changed port.' } });
  const vote = async () => ({ verdict: 'yes' });

  const flagged = tmpPipeline();
  writeTask(flagged, 'blocked', task('qf-a'));
  await sweep({ pipelineDir: flagged, repoRoot: repo, majorityVote: vote, now: Date.now(), knownRepoRoots: [] });
  const a = readTask(flagged, 'blocked', 'qf-a');
  assert.equal(a.stalenessFlag && a.stalenessFlag.reason, 'invalid-premise');

  const clean = tmpPipeline();
  writeTask(clean, 'blocked', task('qf-b'));
  await sweep({ pipelineDir: clean, repoRoot: repo, majorityVote: vote, now: Date.now(), knownRepoRoots: [{ name: 'questforge', root: other }] });
  const b = readTask(clean, 'blocked', 'qf-b');
  assert.notEqual(b.stalenessFlag && b.stalenessFlag.reason, 'invalid-premise');
});
