'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { sweep } = require('./side-finding-sweep.js');
const { writeSideFindingInbox } = require('./side-finding.js');
const { normalizeTokens, jaccardSimilarity } = require('./text-similarity.js');

function tmpPipeline() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-finding-sweep-'));
  fs.writeFileSync(path.join(dir, 'brain-dump.json'), JSON.stringify({ entries: [] }, null, 2));
  return dir;
}

function readBrainDump(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'brain-dump.json'), 'utf8'));
}

test('a new finding with no existing similar entry creates a fresh captured entry with count:1', async () => {
  const dir = tmpPipeline();
  writeSideFindingInbox({ title: 'Dead code in gpu-arbiter.js', body: 'findTicket() is never called anywhere.' }, {
    source: 'arch_review', taskId: 'arch-review-ac-1', pipelineDir: dir,
  });

  const s = await sweep({ pipelineDir: dir });

  assert.equal(s.scanned, 1);
  assert.equal(s.created, 1);
  assert.equal(s.merged, 0);
  const data = readBrainDump(dir);
  assert.equal(data.entries.length, 1);
  const entry = data.entries[0];
  assert.match(entry.id, /^bd-\d+-/);
  assert.equal(entry.serial, 1);
  assert.equal(typeof entry.serial, 'number');
  assert.equal(entry.status, 'captured');
  assert.equal(entry.count, 1);
  assert.deepEqual(entry.seenIn, ['arch-review-ac-1']);
  assert.equal(entry.raisedBy.source, 'arch_review');
  assert.match(entry.rawText, /Dead code in gpu-arbiter\.js/);
  assert.match(entry.rawText, /findTicket\(\) is never called/);
});

test('a near-duplicate finding increments the existing machine-raised entry instead of creating a new one', async () => {
  const dir = tmpPipeline();
  writeSideFindingInbox(
    { title: 'queue-watcher silently swallows a bwrap timeout', body: 'The bwrap sandbox timeout error is caught and dropped without logging.' },
    { source: 'observability_fix', taskId: 'task-1', pipelineDir: dir },
  );
  await sweep({ pipelineDir: dir });

  writeSideFindingInbox(
    { title: 'queue-watcher script swallows the bwrap sandbox timeout silently', body: 'It catches the bwrap sandbox timeout error and drops it with no logging.' },
    { source: 'performance_fix', taskId: 'task-2', pipelineDir: dir },
  );
  const s = await sweep({ pipelineDir: dir });

  assert.equal(s.merged, 1);
  assert.equal(s.created, 0);
  const data = readBrainDump(dir);
  assert.equal(data.entries.length, 1, 'must not have created a second entry');
  const entry = data.entries[0];
  assert.equal(entry.count, 2);
  assert.deepEqual(entry.seenIn, ['task-1', 'task-2']);
});

test('a finding similar to a SUPPRESSED entry does not merge into it -- it files fresh', async () => {
  const dir = tmpPipeline();
  writeSideFindingInbox(
    { title: 'queue-watcher silently swallows a bwrap timeout', body: 'The bwrap sandbox timeout error is caught and dropped without logging.' },
    { source: 'observability_fix', taskId: 'task-1', pipelineDir: dir },
  );
  await sweep({ pipelineDir: dir });

  // A human retires the entry.
  const data0 = readBrainDump(dir);
  data0.entries[0].suppressed = true;
  fs.writeFileSync(path.join(dir, 'brain-dump.json'), JSON.stringify(data0, null, 2));

  writeSideFindingInbox(
    { title: 'queue-watcher script swallows the bwrap sandbox timeout silently', body: 'It catches the bwrap sandbox timeout error and drops it with no logging.' },
    { source: 'performance_fix', taskId: 'task-2', pipelineDir: dir },
  );
  const s = await sweep({ pipelineDir: dir });

  assert.equal(s.merged, 0, 'must not merge into a suppressed entry');
  assert.equal(s.created, 1);
  const data = readBrainDump(dir);
  assert.equal(data.entries.length, 2);
  assert.equal(data.entries[0].count || 1, 1, 'suppressed entry count/lastSeenAt untouched');
});

test('two genuinely unrelated findings both get filed as separate entries', async () => {
  const dir = tmpPipeline();
  writeSideFindingInbox({ title: 'Chat panel truncates long responses', body: 'done_reason length is never checked.' }, { source: 'chat', pipelineDir: dir });
  await sweep({ pipelineDir: dir });
  writeSideFindingInbox({ title: 'Tesla P40 fan sensor reads zero', body: 'Cold boot leaves the RPM sensor at zero until warm.' }, { source: 'observability_fix', pipelineDir: dir });
  const s = await sweep({ pipelineDir: dir });

  assert.equal(s.created, 1);
  assert.equal(s.merged, 0);
  const data = readBrainDump(dir);
  assert.equal(data.entries.length, 2);
});

test('a finding similar to a HUMAN-typed entry (no raisedBy) does not merge into it', async () => {
  const dir = tmpPipeline();
  fs.writeFileSync(path.join(dir, 'brain-dump.json'), JSON.stringify({
    entries: [{ id: 'bd-1-human', serial: 1, capturedAt: new Date().toISOString(), rawText: 'queue-watcher silently swallows a bwrap timeout error somewhere', status: 'captured' }],
  }, null, 2));
  writeSideFindingInbox(
    { title: 'queue-watcher swallows a bwrap timeout', body: 'It catches the bwrap sandbox timeout error and drops it silently.' },
    { source: 'observability_fix', pipelineDir: dir },
  );

  const s = await sweep({ pipelineDir: dir });

  assert.equal(s.created, 1, 'must file a new entry rather than merging into the human note');
  const data = readBrainDump(dir);
  assert.equal(data.entries.length, 2);
  assert.equal(data.entries[0].count, undefined, 'the human entry must be left completely untouched');
});

test('serial numbering continues from the existing max, matching the dashboard\'s own convention', async () => {
  const dir = tmpPipeline();
  fs.writeFileSync(path.join(dir, 'brain-dump.json'), JSON.stringify({
    entries: [{ id: 'bd-1-x', serial: 7, capturedAt: new Date().toISOString(), rawText: 'something', status: 'sorted' }],
  }, null, 2));
  writeSideFindingInbox({ title: 'A fresh finding', body: 'Some real detail here.' }, { pipelineDir: dir });

  await sweep({ pipelineDir: dir });

  const data = readBrainDump(dir);
  const newEntry = data.entries.find((e) => e.serial === 8);
  assert.ok(newEntry, 'new entry must continue the serial sequence, not restart at 1');
  assert.equal(typeof newEntry.serial, 'number');
});

test('inbox files are deleted after a real (non-dry-run) sweep, but never during a dry run', async () => {
  const dir = tmpPipeline();
  writeSideFindingInbox({ title: 'X', body: 'Y detail here.' }, { pipelineDir: dir });
  const inbox = path.join(dir, 'queue', 'side-findings-inbox');

  const dry = await sweep({ pipelineDir: dir, dryRun: true });
  assert.equal(dry.wouldCreate.length, 1);
  assert.equal(fs.readdirSync(inbox).length, 1, 'dry run must not touch the inbox');
  assert.equal(readBrainDump(dir).entries.length, 0, 'dry run must not touch brain-dump.json');

  await sweep({ pipelineDir: dir });
  assert.equal(fs.readdirSync(inbox).length, 0, 'processed inbox file must be removed');
});

test('kill switch AGENT_MANAGER_SIDE_FINDING_SWEEP=false is a total no-op', async () => {
  const dir = tmpPipeline();
  writeSideFindingInbox({ title: 'X', body: 'Y detail here.' }, { pipelineDir: dir });
  process.env.AGENT_MANAGER_SIDE_FINDING_SWEEP = 'false';
  try {
    const s = await sweep({ pipelineDir: dir });
    assert.equal(s.scanned, 0);
    assert.equal(readBrainDump(dir).entries.length, 0);
    assert.equal(fs.readdirSync(path.join(dir, 'queue', 'side-findings-inbox')).length, 1, 'inbox must be untouched');
  } finally {
    delete process.env.AGENT_MANAGER_SIDE_FINDING_SWEEP;
  }
});

test('sweep is a cheap no-op when the inbox does not exist at all', async () => {
  const dir = tmpPipeline();
  const s = await sweep({ pipelineDir: dir });
  assert.equal(s.scanned, 0);
  assert.equal(s.merged, 0);
  assert.equal(s.created, 0);
});

// 2026-09-13 regression, caught in review before merge: the search-preflight check wired
// in ahead of the main scan collapsed "inbox dir exists but is genuinely empty" (the
// normal, common case between sweeps) into the same error path as a malformed/unreachable
// inbox -- every routine empty-inbox tick reported errors:1 even though nothing was
// actually wrong. This is distinct from the "does not exist at all" test above (that hits
// inbox-unreachable, a real error); here the directory exists, just has zero files in it.
test('sweep reports errors:0 on a genuinely empty (but existing) inbox directory, not a false preflight failure', async () => {
  const dir = tmpPipeline();
  fs.mkdirSync(require('./side-finding.js').inboxDir(dir), { recursive: true });
  const s = await sweep({ pipelineDir: dir });
  assert.equal(s.errors, 0);
  assert.equal(s.scanned, 0);
  assert.equal(s.preflight, undefined, 'no preflight-failure marker on the normal empty case');
});

test('batch cap: only up to BATCH_CAP items are processed in one tick', async () => {
  const { BATCH_CAP } = require('./side-finding-sweep.js');
  const dir = tmpPipeline();
  for (let i = 0; i < BATCH_CAP + 5; i++) {
    writeSideFindingInbox({ title: `Unrelated finding number ${i} about topic ${i}`, body: `Detail specific to finding ${i} only, nothing shared.` }, { pipelineDir: dir });
  }
  const s = await sweep({ pipelineDir: dir });
  assert.equal(s.scanned, BATCH_CAP);
  const remaining = fs.readdirSync(path.join(dir, 'queue', 'side-findings-inbox')).length;
  assert.equal(remaining, 5, 'the items beyond the cap must be left for the next tick');
});

test('a paraphrased finding sharing a distinctive title phrase merges even though its full-text Jaccard similarity is under threshold (the real bug: ~30 duplicates landed in one evening before this fix)', async () => {
  const dir = tmpPipeline();
  writeSideFindingInbox(
    {
      title: 'Duplicate-instance race is still unfixed in code',
      body: "The CONTEXT.md notes the duplicate-instance bug was root-caused on 2026-07-19 but not yet fixed in code. If a fix hasn't landed since, the queue-watchdog auto-restart path remains a live data-corruption risk for any in-flight claim.",
    },
    { source: 'project_search', taskId: 'ps-1', pipelineDir: dir },
  );
  await sweep({ pipelineDir: dir });

  writeSideFindingInbox(
    {
      title: 'Duplicate-instance race has no code fix as of 2026-07-19',
      body: 'The CONTEXT.md notes the duplicate-instance root cause (manual restart racing queue-watchdog) was identified on 2026-07-19 but not yet fixed in code. If the fix is still pending, the heartbeat file is a single-writer assumption.',
    },
    { source: 'project_search', taskId: 'ps-2', pipelineDir: dir },
  );
  const s = await sweep({ pipelineDir: dir });

  // Sanity check this is a real reproduction of the reported bug, not a strawman -- uses
  // the EXACT same title+body text passed to writeSideFindingInbox above.
  const bodyA = normalizeTokens("Duplicate-instance race is still unfixed in code The CONTEXT.md notes the duplicate-instance bug was root-caused on 2026-07-19 but not yet fixed in code. If a fix hasn't landed since, the queue-watchdog auto-restart path remains a live data-corruption risk for any in-flight claim.");
  const bodyB = normalizeTokens('Duplicate-instance race has no code fix as of 2026-07-19 The CONTEXT.md notes the duplicate-instance root cause (manual restart racing queue-watchdog) was identified on 2026-07-19 but not yet fixed in code. If the fix is still pending, the heartbeat file is a single-writer assumption.');
  assert.ok(jaccardSimilarity(bodyA, bodyB) < 0.6, 'sanity: this pair genuinely fails the plain Jaccard threshold');

  assert.equal(s.merged, 1, 'must merge via the shared distinctive phrase, not create a second entry');
  assert.equal(s.created, 0);
  const data = readBrainDump(dir);
  assert.equal(data.entries.length, 1);
  assert.equal(data.entries[0].count, 2);
  assert.deepEqual(data.entries[0].seenIn, ['ps-1', 'ps-2']);
});

test('two genuinely different findings sharing generic vocabulary but no distinctive phrase still file as separate entries', async () => {
  const dir = tmpPipeline();
  writeSideFindingInbox(
    { title: 'Duplicate-instance race is still unfixed in code', body: 'The CONTEXT.md notes this was root-caused but not yet fixed in code, a real risk.' },
    { source: 'project_search', pipelineDir: dir },
  );
  await sweep({ pipelineDir: dir });
  writeSideFindingInbox(
    { title: 'Stranded-claim detection is a known blind spot with no automated fix', body: 'The CONTEXT.md notes this is not yet fixed in code and remains a real risk for the pipeline.' },
    { source: 'project_search', pipelineDir: dir },
  );
  const s = await sweep({ pipelineDir: dir });

  assert.equal(s.created, 1, 'genuinely different findings must not merge just because they share generic pipeline vocabulary');
  const data = readBrainDump(dir);
  assert.equal(data.entries.length, 2);
});

test('a new entry created from a concept-tagged finding carries conceptId on raisedBy', async () => {
  const dir = tmpPipeline();
  writeSideFindingInbox({ title: 'SearXNG fits the local-first ethos', body: 'Self-hosted, no API key, 70+ engines.' }, {
    source: 'web_search_capability_research', pipelineDir: dir, conceptId: 'concept-web-search-capability-abc',
  });
  await sweep({ pipelineDir: dir });
  const data = readBrainDump(dir);
  assert.equal(data.entries[0].raisedBy.conceptId, 'concept-web-search-capability-abc');
});

test('near-identical wording from two different concepts must NOT merge, even when it would have without conceptId scoping', async () => {
  const dir = tmpPipeline();
  writeSideFindingInbox(
    { title: 'Open WebUI opt-in Context Compaction', body: 'Open WebUI does not trim by default; compaction is an opt-in setting the user enables.' },
    { source: 'chat_context_research', pipelineDir: dir, conceptId: 'concept-chat-context-trimming-1' },
  );
  await sweep({ pipelineDir: dir });

  writeSideFindingInbox(
    { title: 'Open WebUI web-search backend selection', body: 'Open WebUI lets an admin pick one search backend; the model never builds a URL itself.' },
    { source: 'web_search_capability_research', pipelineDir: dir, conceptId: 'concept-web-search-capability-2' },
  );
  const s = await sweep({ pipelineDir: dir });

  assert.equal(s.created, 1, 'a finding from a different concept must never merge into another concept\'s entry just because titles share a project name');
  assert.equal(s.merged, 0);
  const data = readBrainDump(dir);
  assert.equal(data.entries.length, 2);
});

test('two concept-less findings (no conceptId on either side) still dedup against each other as before', async () => {
  const dir = tmpPipeline();
  writeSideFindingInbox(
    { title: 'queue-watcher silently swallows a bwrap timeout', body: 'The bwrap sandbox timeout error is caught and dropped without logging.' },
    { source: 'observability_fix', taskId: 'task-1', pipelineDir: dir },
  );
  await sweep({ pipelineDir: dir });
  writeSideFindingInbox(
    { title: 'queue-watcher script swallows the bwrap sandbox timeout silently', body: 'It catches the bwrap sandbox timeout error and drops it with no logging.' },
    { source: 'performance_fix', taskId: 'task-2', pipelineDir: dir },
  );
  const s = await sweep({ pipelineDir: dir });
  assert.equal(s.merged, 1);
  assert.equal(readBrainDump(dir).entries.length, 1);
});

function assertDecisionShape(d) {
  assert.ok(Array.isArray(d.sharedPhrases), 'sharedPhrases must be an array');
  assert.equal(typeof d.overallOverlap, 'number');
  assert.equal(typeof d.threshold, 'number');
  assert.equal(typeof d.merged, 'boolean');
}

// Regression (2026-09-16/-09-17): one shared distinctive phrase used to merge unconditionally, even when the bodies had almost nothing in common.
test('a single shared distinctive phrase with low whole-text overlap does NOT merge, and the decision is recorded in mergeDecisions', async () => {
  const dir = tmpPipeline();
  writeSideFindingInbox(
    { title: 'Liveness readiness split for worker heartbeats', body: 'Heartbeat files should carry separate liveness and readiness signals so a stalled worker can be told apart from a busy one.' },
    { source: 'worker_orchestration_research', taskId: 'wo-1', pipelineDir: dir, conceptId: 'concept-worker-orchestration-1' },
  );
  await sweep({ pipelineDir: dir });
  writeSideFindingInbox(
    { title: 'Kubernetes liveness readiness probes', body: 'Kubernetes restarts a container on a failed liveness probe and stops routing traffic on a failed readiness probe. Pod disruption budgets are a separate concern.' },
    { source: 'worker_orchestration_research', taskId: 'wo-2', pipelineDir: dir, conceptId: 'concept-worker-orchestration-1' },
  );
  const s = await sweep({ pipelineDir: dir });

  assert.equal(s.created, 1, 'one shared phrase with low body overlap must file a separate entry');
  assert.equal(s.merged, 0);
  assert.equal(readBrainDump(dir).entries.length, 2);
  assert.equal(s.mergeDecisions.length, 1);
  assertDecisionShape(s.mergeDecisions[0]);
  assert.equal(s.mergeDecisions[0].merged, false);
  assert.ok(s.mergeDecisions[0].sharedPhrases.length > 0, 'the shared phrase must be recorded');
});

// Incident (draft-pipeline-architecture fork): a design option was absorbed into an unrelated research entry.
test('a design option sharing a title phrase with a separate critic-pass finding stays a separate entry', async () => {
  const dir = tmpPipeline();
  writeSideFindingInbox(
    { title: 'Separate critic pass for draft review', body: 'Run a second model as an independent critic over each draft before the reviewer votes.' },
    { source: 'draft_pipeline_research', taskId: 'dp-1', pipelineDir: dir, conceptId: 'concept-draft-pipeline-architecture-1' },
  );
  await sweep({ pipelineDir: dir });
  writeSideFindingInbox(
    { title: 'Shared constrained action-interface layer for drafters', body: 'Drafters emit only typed actions through one constrained interface, so the reviewer can validate each action mechanically.' },
    { source: 'draft_pipeline_research', taskId: 'dp-2', pipelineDir: dir, conceptId: 'concept-draft-pipeline-architecture-1' },
  );
  const s = await sweep({ pipelineDir: dir });

  assert.equal(s.created, 1, 'the design option must not be absorbed into the separate critic-pass entry');
  assert.equal(s.merged, 0);
  assert.equal(readBrainDump(dir).entries.length, 2);
});

// Incident (worker-orchestration fork): a design option was absorbed into its own Kubernetes research finding.
test('a design option sharing liveness/readiness vocabulary with a Kubernetes research finding stays a separate entry', async () => {
  const dir = tmpPipeline();
  writeSideFindingInbox(
    { title: 'Kubernetes liveness readiness probes', body: 'Kubernetes separates liveness restarts from readiness traffic gating, and stops sending traffic to pods that fail readiness.' },
    { source: 'worker_orchestration_research', taskId: 'wo-3', pipelineDir: dir, conceptId: 'concept-worker-orchestration-1' },
  );
  await sweep({ pipelineDir: dir });
  writeSideFindingInbox(
    { title: 'Split liveness readiness heartbeats with poison-pill cap', body: 'Option C: write liveness and readiness heartbeats to separate files, and quarantine a job after three consecutive crashes.' },
    { source: 'worker_orchestration_research', taskId: 'wo-4', pipelineDir: dir, conceptId: 'concept-worker-orchestration-1' },
  );
  const s = await sweep({ pipelineDir: dir });

  assert.equal(s.created, 1, 'the design option must not be absorbed into the Kubernetes research entry');
  assert.equal(s.merged, 0);
  assert.equal(readBrainDump(dir).entries.length, 2);
});

// Positive case: a near-verbatim restatement still merges, and the decision is recorded as merged:true.
test('a near-verbatim restatement with a shared phrase merges, and mergeDecisions records merged:true', async () => {
  const dir = tmpPipeline();
  const finding = { title: 'Queue-watcher silently swallows bwrap timeout', body: 'The bwrap sandbox timeout error is caught and dropped without logging in the queue watcher.' };
  writeSideFindingInbox(finding, { source: 'observability_fix', taskId: 'task-a', pipelineDir: dir });
  await sweep({ pipelineDir: dir });
  writeSideFindingInbox(finding, { source: 'observability_fix', taskId: 'task-b', pipelineDir: dir });
  const s = await sweep({ pipelineDir: dir });

  assert.equal(s.merged, 1);
  assert.equal(readBrainDump(dir).entries.length, 1);
  assert.equal(s.mergeDecisions.length, 1);
  assertDecisionShape(s.mergeDecisions[0]);
  assert.equal(s.mergeDecisions[0].merged, true);
});

test('two findings with one title in one batch get two ids', async () => {
  const dir = tmpPipeline();
  const bodies = ['The reviewer rejected the draft because a grep criterion was left failing in the notifier.', 'Planner output lacked any answer about the failure state for the merge sweep module.'];
  for (const [i, body] of bodies.entries()) {
    writeSideFindingInbox({ title: 'Ghost debt: unclassified failure class has no automated recovery', body }, { source: 'triage', taskId: `t-${i}`, pipelineDir: dir });
  }
  process.env.AGENT_MANAGER_SIDE_FINDING_SIMILARITY = '0.99';
  try { await sweep({ pipelineDir: dir, now: 1798554033194 }); } finally { delete process.env.AGENT_MANAGER_SIDE_FINDING_SIMILARITY; }
  const ids = readBrainDump(dir).entries.map((e) => e.id);
  assert.equal(ids.length, 2);
  assert.equal(new Set(ids).size, 2);
});

test('a stored repeated id is separated for the entry that still waits, and the first keeps it', async () => {
  const dir = tmpPipeline();
  const e = (status, rawText) => ({ id: 'bd-1-same', status, rawText });
  fs.writeFileSync(path.join(dir, 'brain-dump.json'), JSON.stringify({ entries: [e('actioned', 'first'), e('captured', 'second'), e('actioned', 'third')] }));
  writeSideFindingInbox({ title: 'Dead code in gpu-arbiter.js', body: 'findTicket() is never called anywhere.' }, { source: 'arch_review', taskId: 'x', pipelineDir: dir });
  await sweep({ pipelineDir: dir });
  const ids = readBrainDump(dir).entries.slice(0, 3).map((x) => x.id);
  assert.deepEqual(ids, ['bd-1-same', 'bd-1-same-2', 'bd-1-same']);
});

test('a null entry in brain-dump.json does not stop a sweep from filing a new finding', async () => {
  const dir = tmpPipeline();
  fs.writeFileSync(path.join(dir, 'brain-dump.json'), JSON.stringify({ entries: [null] }));
  writeSideFindingInbox({ title: 'Dead code in gpu-arbiter.js', body: 'findTicket() is never called anywhere.' }, { source: 'arch_review', taskId: 'x', pipelineDir: dir });
  const s = await sweep({ pipelineDir: dir });
  assert.equal(s.created, 1);
  assert.equal(readBrainDump(dir).entries.length, 2);
});

test('captured entries stored without an id are not given one by a sweep', async () => {
  const dir = tmpPipeline();
  fs.writeFileSync(path.join(dir, 'brain-dump.json'), JSON.stringify({
    entries: [{ status: 'captured', rawText: 'first hand note' }, { status: 'captured', rawText: 'second hand note' }],
  }));
  writeSideFindingInbox({ title: 'Dead code in gpu-arbiter.js', body: 'findTicket() is never called anywhere.' }, { source: 'arch_review', taskId: 'x', pipelineDir: dir });
  await sweep({ pipelineDir: dir });
  const data = readBrainDump(dir);
  assert.equal(data.entries.length, 3);
  assert.equal(data.entries[0].id, undefined, 'first id-less entry must stay id-less');
  assert.equal(data.entries[1].id, undefined, 'second id-less entry must stay id-less');
});
