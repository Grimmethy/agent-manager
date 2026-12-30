'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// review-deterministic-gates.js: the deterministic gates of runReview that run after the fact-check (P6.4b). Each gate directly, the runner's order and
// outputs, and end-to-end calls through reviewTask() that pin what the call site hands the runner.

process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || require('node:os').tmpdir();
process.env.AGENT_MANAGER_PIPELINE_DIR = process.env.AGENT_MANAGER_PIPELINE_DIR || require('node:os').tmpdir();

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const gates = require('./review-deterministic-gates.js');
const reviewTask = require('./review-task.js');
const { clearRegistry, registerTaskSource } = require('./task-source-registry.js');
const decomposeRegistry = require('./decompose-review-registry.js');
const { registerDeterministicRecheck, clearDeterministicRecheckRegistry } = require('./deterministic-recheck-registry.js');

class Fx {
  static task(over = {}) {
    return { id: 'dg-1', domain: 'default', source: 'trouble_log', title: 't', planResponse: 'p', abCallId: 'call-dg', history: [], promptContext: {},
      implementResponse: '```diff\n--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-a\n+b\n```', ...over };
  }

  static ctx(over = {}) {
    const outcomes = [];
    const task = over.task || Fx.task();
    const trimmed = (task.implementResponse || '').trim();
    return { task, factCheck: { flags: [] }, factCheckVerdict: 'pass', repoRootForCheck: os.tmpdir(), factCheckExtraRoots: [], groundingRef: null,
      pipelineDir: fs.mkdtempSync(path.join(os.tmpdir(), 'dg-pipe-')), recordModelOutcome: (o) => outcomes.push(o), outcomes,
      trimmedImplResponse: trimmed, effectivelyEmpty: trimmed === '' || trimmed === '""', isProposalNotClaim: false, ...over };
  }

  static auditLines(pipelineDir) {
    const out = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) { walk(full); continue; }
        for (const line of fs.readFileSync(full, 'utf8').split('\n')) if (line.includes('fact-check-block')) out.push(line);
      }
    };
    walk(pipelineDir);
    return out;
  }

  static blockedBy(result, provider, ctx) {
    assert.equal(result.verdict, 'blocked');
    assert.equal(result.blockedStage, 'review');
    assert.equal(result.factCheckVerdict, ctx.factCheckVerdict);
    assert.equal(ctx.task.reviewProvider, provider);
    assert.equal(ctx.outcomes.length, 1);
    assert.equal(ctx.outcomes[0].callId, 'call-dg');
    assert.equal(ctx.outcomes[0].outcome, 'rejected');
    assert.equal(ctx.task.history.some((h) => h.stage === 'blocked'), true);
  }

  static fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-dgates-'));
    const repoRoot = path.join(dir, 'repo');
    const secondBrainDir = path.join(dir, 'sb');
    const pipelineDir = path.join(dir, 'pipeline');
    for (const d of [repoRoot, secondBrainDir, pipelineDir]) fs.mkdirSync(d);
    const domainsPath = path.join(dir, 'task-domains.json');
    fs.writeFileSync(domainsPath, JSON.stringify({ default: { workDirKind: 'repoRoot', successCheck: 'git-branch-diff' } }));
    return { dir, repoRoot, secondBrainDir, pipelineDir, domainsPath };
  }
}

test('ungroundedValueGate blocks an ungrounded url or field, logs it under pipelineDir, and ignores a proposal source', async () => {
  const flags = [{ type: 'ungrounded-url', detail: 'http://nowhere.example/x' }, { type: 'missing-file', detail: 'ignored' }];
  const ctx = Fx.ctx({ factCheck: { flags }, factCheckVerdict: 'flagged' });
  const r = await gates.ungroundedValueGate(ctx);
  Fx.blockedBy(r, 'deterministic-ungrounded-value', ctx);
  assert.match(r.blockedReason, /ungrounded-url: http:\/\/nowhere\.example\/x/);
  assert.doesNotMatch(r.blockedReason, /ignored/);
  assert.equal(Fx.auditLines(ctx.pipelineDir).length, 1);
  assert.equal(await gates.ungroundedValueGate(Fx.ctx({ factCheck: { flags }, isProposalNotClaim: true })), null);
  assert.equal(await gates.ungroundedValueGate(Fx.ctx({ factCheck: { flags: [{ type: 'missing-file', detail: 'x' }] } })), null);
});

test('ungroundedValueGate forgives a flagged symbol that is only truncated out of the frozen window', async () => {
  const task = Fx.task({ promptContext: { fetchedFiles: [{ path: 'frozen.js', context: 'text WINDOW_SYM more' }] } });
  const ctx = Fx.ctx({ task, factCheck: { flags: [{ type: 'ungrounded-field', detail: 'WINDOW_SYM' }] } });
  assert.equal(await gates.ungroundedValueGate(ctx), null);
  assert.equal(task.history.some((h) => h.stage === 'relocation-validated'), true);
});

test('revertsPriorFixGate blocks a reverts-a-prior-fix flag and logs it', () => {
  const ctx = Fx.ctx({ factCheck: { flags: [{ type: 'reverts-a-prior-fix', detail: 'undoes AC-12' }] } });
  const r = gates.revertsPriorFixGate(ctx);
  Fx.blockedBy(r, 'deterministic-reverts-a-prior-fix', ctx);
  assert.match(r.blockedReason, /undoes AC-12/);
  assert.equal(Fx.auditLines(ctx.pipelineDir).length, 1);
  assert.equal(gates.revertsPriorFixGate(Fx.ctx({ factCheck: { flags: [{ type: 'reverts-a-prior-fix', detail: 'd' }] }, isProposalNotClaim: true })), null);
});

test('onePassDecomposeGate and scriptExtractGate approve or block on the registered re-derivation, only for their own kinds', () => {
  for (const [kind, gate, approveProvider, rejectProvider] of [
    ['one-pass-decompose', gates.onePassDecomposeGate, 'deterministic-one-pass-decompose-approve', 'deterministic-one-pass-decompose-reject'],
    ['script-extract', gates.scriptExtractGate, 'deterministic-script-extract-approve', 'deterministic-script-extract-reject'],
  ]) {
    let seen = null;
    decomposeRegistry.registerDeterministicReview(kind, { verify: (task, root, ref) => { seen = { root, ref }; return task.verdictStub; } });
    try {
      const mk = (stub) => Fx.ctx({ task: Fx.task({ verdictStub: stub, promptContext: { deterministicApply: kind } }), repoRootForCheck: '/the/root', groundingRef: 'ref-1' });
      const okCtx = mk({ ok: true, moduleCount: 3 });
      const ok = gate(okCtx);
      assert.equal(ok.verdict, 'approved');
      assert.equal(ok.factCheckVerdict, 'pass');
      assert.equal(okCtx.task.reviewProvider, approveProvider);
      assert.equal(okCtx.outcomes[0].outcome, 'approved');
      assert.deepEqual(seen.root, '/the/root');
      if (kind === 'script-extract') assert.equal(seen.ref, 'ref-1');
      const badCtx = mk({ ok: false, reason: 'drifted' });
      const bad = gate(badCtx);
      Fx.blockedBy(bad, rejectProvider, badCtx);
      assert.match(bad.blockedReason, /drifted/);
      assert.equal(gate(Fx.ctx()), null);
    } finally { decomposeRegistry.clearDeterministicReviewRegistry(); }
  }
});

test('emptyOutcomeGate: approve, block and block-no-context for an empty-approval source, null otherwise', () => {
  clearRegistry();
  registerTaskSource('dg_empty', { priority: 5, next: () => null, emptyApproval: true });
  const mk = (over, pc) => { const task = Fx.task({ source: 'dg_empty', implementResponse: '', promptContext: pc, ...over }); return Fx.ctx({ task, trimmedImplResponse: '', effectivelyEmpty: true }); };
  const approveCtx = mk({}, { harnessHits: 3 });
  const approved = gates.emptyOutcomeGate(approveCtx);
  assert.equal(approved.verdict, 'approved');
  assert.equal(approveCtx.task.reviewProvider, 'deterministic-empty-approve');
  assert.equal(approveCtx.outcomes[0].outcome, 'approved');
  const blockCtx = mk({}, { harnessHits: 0 });
  Fx.blockedBy(gates.emptyOutcomeGate(blockCtx), 'deterministic-empty-fail', blockCtx);
  clearRegistry();
  registerTaskSource('dg_docs', { priority: 5, next: () => null, emptyApproval: true, candidateDocFormat: true });
  const noCtx = mk({ source: 'dg_docs', implementResponse: 'whatever' }, { files: [] });
  Fx.blockedBy(gates.emptyOutcomeGate(noCtx), 'deterministic-no-context-fail', noCtx);
  assert.equal(gates.emptyOutcomeGate(Fx.ctx()), null);
  clearRegistry();
});

test('emptyOutcomeGate: a first zero-hit empty response sets needs-regrounding and a record; a second one blocks with an empty-grounding reason', () => {
  clearRegistry();
  registerTaskSource('dg_empty3', { priority: 5, next: () => null, emptyApproval: true });
  const mk = () => { const task = Fx.task({ source: 'dg_empty3', implementResponse: '', promptContext: { harnessHits: 0 } }); return Fx.ctx({ task, trimmedImplResponse: '', effectivelyEmpty: true }); };
  const first = mk();
  const r1 = gates.emptyOutcomeGate(first);
  assert.equal(r1.verdict, 'blocked');
  assert.equal(first.task.nextState, 'needs-regrounding');
  assert.equal(first.task.emptyGrounding.attemptCount, 1);
  assert.equal(first.task.emptyGrounding.strategy, 'initial');
  const second = mk();
  second.task.emptyGrounding = first.task.emptyGrounding;
  const r2 = gates.emptyOutcomeGate(second);
  assert.equal(r2.verdict, 'blocked');
  assert.match(r2.blockedReason, /^empty-grounding:/);
  assert.equal(second.task.nextState, undefined);
  clearRegistry();
});

test('emptyOutcomeGate: the needs-regrounding record keeps the zero-hit query, and only the second block carries the empty-grounding prefix', () => {
  clearRegistry();
  registerTaskSource('dg_empty4', { priority: 5, next: () => null, emptyApproval: true });
  const mk = () => { const task = Fx.task({ source: 'dg_empty4', implementResponse: '', promptContext: { harnessHits: 0, harnessQuery: 'zero-q-xyz' } }); return Fx.ctx({ task, trimmedImplResponse: '', effectivelyEmpty: true }); };
  const first = mk();
  const r1 = gates.emptyOutcomeGate(first);
  assert.equal(first.task.emptyGrounding.zeroHitQuery, 'zero-q-xyz');
  assert.doesNotMatch(r1.blockedReason, /^empty-grounding:/);
  assert.match(r1.blockedReason, /zero hits/);
  const second = mk();
  second.task.emptyGrounding = first.task.emptyGrounding;
  const r2 = gates.emptyOutcomeGate(second);
  assert.equal(r2.blockedReason, 'empty-grounding:' + r1.blockedReason);
  clearRegistry();
});

test('premiseRecheckGate approves a FALSE POSITIVE refusal when the re-scan finds nothing, using the fact-check root and extra roots', () => {
  const f = Fx.fixture();
  fs.writeFileSync(path.join(f.repoRoot, 'cited.js'), 'const fine = 1;\n');
  clearRegistry(); clearDeterministicRecheckRegistry();
  registerDeterministicRecheck('dg_review', { perFileRules: { none: () => [] } });
  registerTaskSource('dg_fix', { priority: 5, next: () => null, premiseRecheckSource: 'dg_review' });
  const mk = (root) => Fx.ctx({ task: Fx.task({ source: 'dg_fix', implementResponse: 'FALSE POSITIVE -- already gone', promptContext: { files: ['cited.js'] } }), repoRootForCheck: root });
  const ctx = mk(f.repoRoot);
  const r = gates.premiseRecheckGate(ctx);
  assert.equal(r.verdict, 'approved');
  assert.equal(ctx.task.reviewProvider, 'deterministic-premise-recheck-approve');
  assert.match(ctx.task.localVerdict, /dg_review/);
  assert.equal(ctx.outcomes[0].outcome, 'approved');
  assert.equal(gates.premiseRecheckGate(mk(path.join(f.dir, 'elsewhere'))), null);
  assert.equal(gates.premiseRecheckGate(Fx.ctx()), null);
  clearRegistry(); clearDeterministicRecheckRegistry();
});

test('nonImplementationGate blocks a "let me read" comment and a short fence-free reply, but not a structured change or an empty-approval source', () => {
  const run = (implementResponse, extra = {}) => {
    const task = Fx.task({ implementResponse, ...extra });
    const trimmed = implementResponse.trim();
    const ctx = Fx.ctx({ task, trimmedImplResponse: trimmed, effectivelyEmpty: trimmed === '' });
    return { r: gates.nonImplementationGate(ctx), ctx };
  };
  const a = run('Let me read the file first and then decide what to do about it all, since this is long enough to pass the length rule');
  Fx.blockedBy(a.r, 'deterministic-non-implementation', a.ctx);
  const b = run('I think it is fine.');
  assert.equal(b.r.verdict, 'blocked');
  assert.equal(run('{"mode": "delete", "file": "a.js"}').r, null);
  assert.equal(run('```diff\n+x\n```').r, null);
  clearRegistry();
  registerTaskSource('dg_empty2', { priority: 5, next: () => null, emptyApproval: true });
  assert.equal(run('I think it is fine.', { source: 'dg_empty2' }).r, null);
  clearRegistry();
});

test('fixedLiteralsGate requires every fixed block character for character and tolerates a missing trailing newline', () => {
  const lit = [{ name: 'BLOCK_A', content: 'line one\nline two\n' }];
  const mk = (resp) => { const task = Fx.task({ implementResponse: resp, promptContext: { fixedLiterals: lit } }); return Fx.ctx({ task, trimmedImplResponse: resp.trim() }); };
  const bad = mk('```\nline one\nline 2\n```');
  const r = gates.fixedLiteralsGate(bad);
  Fx.blockedBy(r, 'deterministic-fixed-literals', bad);
  assert.match(r.blockedReason, /BLOCK_A/);
  assert.equal(gates.fixedLiteralsGate(mk('```\nline one\nline two\n```')), null);
  assert.equal(gates.fixedLiteralsGate(mk('line one\nline two')), null, 'a missing trailing newline on the copied block is tolerated');
  assert.equal(gates.fixedLiteralsGate(Fx.ctx()), null);
});

test('unaddressedCritiqueGate blocks only when the critique flagged issues and no revision was applied', () => {
  const mk = (over) => Fx.ctx({ task: Fx.task(over) });
  const bad = mk({ critiqueOutcome: 'issues-flagged', revisionApplied: false });
  Fx.blockedBy(gates.unaddressedCritiqueGate(bad), 'deterministic-unaddressed-critique', bad);
  assert.equal(gates.unaddressedCritiqueGate(mk({ critiqueOutcome: 'issues-flagged', revisionApplied: true })), null);
  assert.equal(gates.unaddressedCritiqueGate(mk({ critiqueOutcome: 'clean', revisionApplied: false })), null);
});

test('missingAcceptanceGate blocks an implemented adhoc task with criteria but no results, and honours the kill switch', () => withDefaultGates(() => {
  clearRegistry();
  registerTaskSource('adhoc', { priority: 5, next: () => null });
  const mk = (over) => Fx.ctx({ task: Fx.task({ source: 'adhoc', adhocResolution: 'implemented', acceptanceCriteria: ['c1', 'c2'], ...over }) });
  const bad = mk({});
  const r = gates.missingAcceptanceGate(bad);
  Fx.blockedBy(r, 'deterministic-missing-acceptance', bad);
  assert.match(r.blockedReason, /2 acceptance criteria/);
  assert.equal(gates.missingAcceptanceGate(mk({ acceptanceResults: [{ ok: true }] })), null);
  assert.equal(gates.missingAcceptanceGate(mk({ adhocResolution: 'decompose' })), null);
  process.env.AGENT_MANAGER_ADHOC_ACCEPTANCE_GATE = 'false';
  try { assert.equal(gates.missingAcceptanceGate(mk({})), null); } finally { delete process.env.AGENT_MANAGER_ADHOC_ACCEPTANCE_GATE; }
  clearRegistry();
}));

test('missingCodeShapeGate blocks a prose-only candidate from a source that requires code, and passes one with a fence, a diff line or named pieces', () => {
  clearRegistry();
  registerTaskSource('dg_shape', { priority: 5, next: () => null, requireCodeShapeInCandidate: true });
  const mk = (resp) => Fx.ctx({ task: Fx.task({ source: 'dg_shape', implementResponse: resp }), trimmedImplResponse: resp.trim() });
  const bad = mk('### AC-1\nSolution: just rewrite it somehow.');
  Fx.blockedBy(gates.missingCodeShapeGate(bad), 'deterministic-missing-code-diff', bad);
  assert.equal(gates.missingCodeShapeGate(mk('### AC-1\nSolution: use\n```js\nx()\n```')), null);
  assert.equal(gates.missingCodeShapeGate(mk('### AC-1\nSolution:\n+added line here')), null);
  assert.equal(gates.missingCodeShapeGate(mk('### AC-1\nSolution: extract parse_header and buildFooter pieces')), null);
  assert.equal(gates.missingCodeShapeGate(mk('Prose without a candidate header.')), null);
  clearRegistry();
});

test('splitCoversGate sends back a decompose that leaves a parent acceptance line covered by no step, and only that', () => {
  const split = (covers, over = {}) => Fx.task({ adhocResolution: 'decompose', planResponse: 'CRITERIA:\n- chips show\n- rows named\n',
    subTaskProposals: [{ title: 'a', rawText: 'a', covers: covers[0] }, { title: 'b', rawText: 'b', covers: covers[1] }], ...over });
  const gap = Fx.ctx({ task: split([[1], []]) });
  const out = gates.splitCoversGate(gap);
  assert.equal(out.verdict, 'blocked');
  assert.equal(out.blockedStage, 'review');
  assert.match(out.blockedReason, /split-covers.*2\. rows named/);
  assert.equal(gap.task.reviewProvider, 'deterministic-split-covers-reject');
  assert.equal(gap.outcomes.length, 1);
  assert.equal(gap.outcomes[0].outcome, 'rejected');
  assert.equal(gap.task.history.length, 1);
  assert.equal(gates.splitCoversGate(Fx.ctx({ task: split([[1], [2]]) })), null, 'every line covered');
  assert.equal(gates.splitCoversGate(Fx.ctx({ task: split([undefined, undefined]) })), null, 'an older plan: no covers');
  assert.equal(gates.splitCoversGate(Fx.ctx({ task: split([[1], []], { promptContext: { rawText: 'r\nHUMAN DESIGN DECISION (d): rows moved' } }) })), null, 'a recorded decision');
  assert.equal(gates.splitCoversGate(Fx.ctx({ task: split([[1], []], { adhocResolution: undefined }) })), null, 'not a decompose');
});

test('runDeterministicGates runs the split-covers gate after the one-pass-decompose gate and before the second stage', async () => {
  const task = Fx.task({ adhocResolution: 'decompose', planResponse: 'CRITERIA:\n- one\n- two\n', implementResponse: 'Let me read the file first and then decide what to do about it all, long enough for length',
    subTaskProposals: [{ title: 'a', rawText: 'a', covers: [1] }, { title: 'b', rawText: 'b', covers: [] }] });
  const c = Fx.ctx({ task });
  const out = await gates.runDeterministicGates({ task, factCheck: c.factCheck, factCheckVerdict: 'pass', repoRootForCheck: c.repoRootForCheck, factCheckExtraRoots: [], groundingRef: null, pipelineDir: c.pipelineDir, recordModelOutcome: () => {} });
  assert.equal(out.early.verdict, 'blocked');
  assert.equal(task.reviewProvider, 'deterministic-split-covers-reject', 'before the non-implementation gate that the same draft would trip');
});

test('runDeterministicGates keeps the original gate order, returns the trimmed draft when nothing fires, and passes its context to the gates', async () => {
  clearRegistry();
  const both = Fx.ctx({ task: Fx.task({ implementResponse: 'Let me read the file first and then decide what to do about it all, long enough for length' }),
    factCheck: { flags: [{ type: 'ungrounded-url', detail: 'http://u.example' }] } });
  const base = (c) => ({ task: c.task, factCheck: c.factCheck, factCheckVerdict: 'flagged', repoRootForCheck: c.repoRootForCheck, factCheckExtraRoots: [], groundingRef: null, pipelineDir: c.pipelineDir, recordModelOutcome: c.recordModelOutcome });
  const first = await gates.runDeterministicGates(base(both));
  assert.equal(first.early.verdict, 'blocked');
  assert.equal(both.task.reviewProvider, 'deterministic-ungrounded-value');
  const twoFlags = Fx.ctx({ factCheck: { flags: [{ type: 'reverts-a-prior-fix', detail: 'rev' }, { type: 'ungrounded-field', detail: 'FIELD_X' }] } });
  await gates.runDeterministicGates(base(twoFlags));
  assert.equal(twoFlags.task.reviewProvider, 'deterministic-ungrounded-value', 'the ungrounded-value gate runs before the reverts-a-prior-fix gate');
  const clean = Fx.ctx({ task: Fx.task({ implementResponse: '  ```diff\n+x\n```  ' }) });
  const out = await gates.runDeterministicGates(base(clean));
  assert.equal(out.early, undefined);
  assert.equal(out.trimmedImplResponse, '```diff\n+x\n```');
  const crit = Fx.ctx({ task: Fx.task({ critiqueOutcome: 'issues-flagged', revisionApplied: false, implementResponse: 'I think it is fine.' }) });
  const secondStage = await gates.runDeterministicGates(base(crit));
  assert.equal(crit.task.reviewProvider, 'deterministic-non-implementation', 'the non-implementation gate runs before the critique gate');
  assert.equal(secondStage.early.verdict, 'blocked');
  assert.equal(Fx.auditLines(both.pipelineDir).length, 1);
});

test('end to end through reviewTask(): a fixed-literals block reaches the caller with the recorded outcome and the fact-check label', async () => {
  const f = Fx.fixture();
  clearRegistry();
  registerTaskSource('dg_e2e', { priority: 5, next: () => null });
  const outcomes = [];
  const result = await reviewTask.reviewTask(Fx.task({ id: 'dg-e2e', source: 'dg_e2e', promptContext: { fixedLiterals: [{ name: 'LIT_X', content: 'must appear' }] } }), {
    repoRoot: f.repoRoot, secondBrainDir: f.secondBrainDir, domainsPath: f.domainsPath, pipelineDir: f.pipelineDir,
    recordModelOutcome: (o) => outcomes.push(o), localMajorityVote: async () => { throw new Error('no vote expected'); } });
  clearRegistry();
  assert.equal(result.verdict, 'blocked');
  assert.match(result.blockedReason, /LIT_X/);
  assert.equal(result.factCheckVerdict, 'flagged', 'the fixture diff cites a file that does not exist, so the fact-check label is flagged');
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].callId, 'call-dg');
});

test('end to end through reviewTask(): an ungrounded url in a real adhoc draft is blocked and logged under the pipelineDir runReview was given', async () => {
  const f = Fx.fixture();
  fs.mkdirSync(path.join(f.repoRoot, 'src'));
  fs.writeFileSync(path.join(f.repoRoot, 'src', 'real.js'), 'module.exports = "hello";\n');
  fs.writeFileSync(f.domainsPath, JSON.stringify({ adhoc: { workDirKind: 'repoRoot', successCheck: 'git-branch-diff' }, default: { workDirKind: 'repoRoot', successCheck: 'git-branch-diff' } }));
  const savedRoot = process.env.AGENT_MANAGER_REPO_ROOT;
  process.env.AGENT_MANAGER_REPO_ROOT = f.repoRoot;
  const outcomes = [];
  try {
    const task = Fx.task({ id: 'dg-url', domain: 'adhoc', source: 'adhoc', adhocResolution: 'implemented', promptContext: { rawText: 'change src/real.js' },
      implementResponse: 'Edit src/real.js to call http://fabricated.example/zzz/endpoint now.\n```diff\n--- a/src/real.js\n+++ b/src/real.js\n@@ -1 +1 @@\n-module.exports = "hello";\n+module.exports = "http://fabricated.example/zzz/endpoint";\n```' });
    const result = await reviewTask.reviewTask(task, { repoRoot: f.repoRoot, secondBrainDir: f.secondBrainDir, domainsPath: f.domainsPath, pipelineDir: f.pipelineDir,
      recordModelOutcome: (o) => outcomes.push(o), localMajorityVote: async () => { throw new Error('no vote expected'); } });
    assert.equal(result.verdict, 'blocked');
    assert.match(result.blockedReason, /ungrounded-url: http:\/\/fabricated\.example\/zzz\/endpoint/);
    assert.equal(task.reviewProvider, 'deterministic-ungrounded-value');
    assert.equal(outcomes.length, 1);
    assert.equal(Fx.auditLines(f.pipelineDir).length, 1);
  } finally { if (savedRoot === undefined) delete process.env.AGENT_MANAGER_REPO_ROOT; else process.env.AGENT_MANAGER_REPO_ROOT = savedRoot; }
});

test('end to end through reviewTask(): the draft the gates trimmed is what the later stages see (an empty-string draft is approved by an empty-approval source)', async () => {
  const f = Fx.fixture();
  clearRegistry();
  registerTaskSource('dg_e2e_empty', { priority: 5, next: () => null, emptyApproval: true });
  const result = await reviewTask.reviewTask(Fx.task({ id: 'dg-e2e2', source: 'dg_e2e_empty', implementResponse: '""', promptContext: { harnessHits: 2 } }), {
    repoRoot: f.repoRoot, secondBrainDir: f.secondBrainDir, domainsPath: f.domainsPath, pipelineDir: f.pipelineDir,
    recordModelOutcome: () => {}, localMajorityVote: async () => { throw new Error('no vote expected'); } });
  clearRegistry();
  assert.equal(result.verdict, 'approved');
});

test('the gates module does not require review-task.js (no import cycle)', () => {
  const { buildGraph } = require('../scripts/import-cycles.js');
  const graph = buildGraph(path.join(__dirname, '..'));
  assert.equal(graph.all['src/review-deterministic-gates.js'].includes('src/review-task.js'), false);
});

test('testCoverageGate FF-3: enforce honours the override line and a diff that brings a test, and report never rejects', () => {
  const savedEnv = process.env.AGENT_MANAGER_REVIEW_TEST_GATE;
  try {
    const f = Fx.fixture();
    const srcDir = path.join(f.repoRoot, 'src');
    fs.mkdirSync(srcDir);
    fs.writeFileSync(path.join(srcDir, 'x.js'), 'const a = 1;\n');
    fs.writeFileSync(path.join(srcDir, 'x.test.js'), 'test("x", () => {});\n');
    const diffV = 'diff --git a/src/v.js b/src/v.js\n--- a/src/v.js\n+++ b/src/v.js\n@@ -1 +1 @@\n-a\n+b\n';
    process.env.AGENT_MANAGER_REVIEW_TEST_GATE = 'enforce';
    const override = Fx.task({ rawDiff: diffV, rawText: 'Rename a variable.\nTests: none needed because it is a pure rename' });
    assert.equal(gates.testCoverageGate(Fx.ctx({ task: override, repoRootForCheck: f.repoRoot })), null, 'the override line is not rejected');
    assert.equal(override.testCoverageGate.rejected, false);
    assert.match(override.testCoverageGate.reason, /pure rename/, 'the reason is on the record');
    const brings = Fx.task({ rawDiff: 'diff --git a/src/z.test.js b/src/z.test.js\n--- /dev/null\n+++ b/src/z.test.js\n@@ -0,0 +1 @@\n+test("z", () => {});\n' });
    assert.equal(gates.testCoverageGate(Fx.ctx({ task: brings, repoRootForCheck: f.repoRoot })), null, 'a diff that brings a test is not rejected');
    assert.equal(brings.testCoverageGate.rejected, false);
    process.env.AGENT_MANAGER_REVIEW_TEST_GATE = 'report';
    const rep = Fx.task({ rawDiff: diffV });
    assert.equal(gates.testCoverageGate(Fx.ctx({ task: rep, repoRootForCheck: f.repoRoot })), null, 'report mode never rejects');
    assert.equal(rep.testCoverageGate.wouldReject, true);
    assert.equal(rep.testCoverageGate.rejected, false);
  } finally {
    if (savedEnv === undefined) delete process.env.AGENT_MANAGER_REVIEW_TEST_GATE;
    else process.env.AGENT_MANAGER_REVIEW_TEST_GATE = savedEnv;
    delete process.env.AGENT_MANAGER_REPO_ROOT;
  }
});

test('testCoverageGate: off does nothing, report writes field without rejecting, unknown env behaves as report, no-diff skipped', () => {
  const savedEnv = process.env.AGENT_MANAGER_REVIEW_TEST_GATE;
  try {
    // Setup: repo with a src/ folder containing a .test.js file next to x.js
    const f = Fx.fixture();
    const srcDir = path.join(f.repoRoot, 'src');
    fs.mkdirSync(srcDir);
    fs.writeFileSync(path.join(srcDir, 'x.js'), 'const a = 1;\n');
    fs.writeFileSync(path.join(srcDir, 'x.test.js'), 'test("x", () => {});\n');
    process.env.AGENT_MANAGER_REPO_ROOT = f.repoRoot;

    // Test 1: off mode - gate returns null, no field written
    process.env.AGENT_MANAGER_REVIEW_TEST_GATE = 'off';
    const task1 = Fx.task({ rawDiff: 'diff --git a/src/x.js b/src/x.js\n--- a/src/x.js\n+++ b/src/x.js\n@@ -1 +1 @@\n-a\n+b\n' });
    const ctx1 = Fx.ctx({ task: task1, repoRootForCheck: f.repoRoot });
    const r1 = gates.testCoverageGate(ctx1);
    assert.equal(r1, null, 'off mode returns null');
    assert.equal(task1.testCoverageGate, undefined, 'off mode writes no field');

    // Test 2: report mode with diff that needs a test (no test file in repo for y.js)
    delete process.env.AGENT_MANAGER_REVIEW_TEST_GATE; // default is 'report'
    const task2 = Fx.task({ rawDiff: 'diff --git a/src/y.js b/src/y.js\n--- a/src/y.js\n+++ b/src/y.js\n@@ -1 +1 @@\n-a\n+b\n' });
    const ctx2 = Fx.ctx({ task: task2, repoRootForCheck: f.repoRoot });
    const r2 = gates.testCoverageGate(ctx2);
    assert.equal(r2, null, 'report mode returns null (does not reject)');
    assert.ok(task2.testCoverageGate, 'report mode writes testCoverageGate field');
    assert.equal(task2.testCoverageGate.mode, 'report');
    assert.equal(task2.testCoverageGate.wouldReject, true, 'wouldReject is true when test needed');
    assert.ok(task2.testCoverageGate.files.length > 0, 'files list is populated');
    assert.ok(task2.testCoverageGate.reason, 'reason is populated');

    // Test 3: report mode with diff that brings a test (z.test.js)
    const task3 = Fx.task({ rawDiff: 'diff --git a/src/z.test.js b/src/z.test.js\n--- /dev/null\n+++ b/src/z.test.js\n@@ -0,0 +1 @@\n+test("z", () => {});\n' });
    const ctx3 = Fx.ctx({ task: task3, repoRootForCheck: f.repoRoot });
    const r3 = gates.testCoverageGate(ctx3);
    assert.equal(r3, null);
    assert.ok(task3.testCoverageGate);
    assert.equal(task3.testCoverageGate.wouldReject, false, 'wouldReject is false when diff brings a test');

    // Test 4: no diff (decompose plan) - skipped
    const task4 = Fx.task({ rawDiff: '' });
    const ctx4 = Fx.ctx({ task: task4, repoRootForCheck: f.repoRoot });
    const r4 = gates.testCoverageGate(ctx4);
    assert.equal(r4, null, 'no diff returns null');
    assert.equal(task4.testCoverageGate, undefined, 'no diff writes no field');

    // Test 5: unknown env value behaves as report
    process.env.AGENT_MANAGER_REVIEW_TEST_GATE = 'garbage';
    const task5 = Fx.task({ rawDiff: 'diff --git a/src/w.js b/src/w.js\n--- a/src/w.js\n+++ b/src/w.js\n@@ -1 +1 @@\n-a\n+b\n' });
    const ctx5 = Fx.ctx({ task: task5, repoRootForCheck: f.repoRoot });
    const r5 = gates.testCoverageGate(ctx5);
    assert.equal(r5, null);
    assert.ok(task5.testCoverageGate);
    assert.equal(task5.testCoverageGate.mode, 'report', 'unknown env value treated as report');

    // Test 6: enforce mode with a needed test rejects, and the note names the file and the example test
    process.env.AGENT_MANAGER_REVIEW_TEST_GATE = 'enforce';
    const task6 = Fx.task({ rawDiff: 'diff --git a/src/v.js b/src/v.js\n--- a/src/v.js\n+++ b/src/v.js\n@@ -1 +1 @@\n-a\n+b\n' });
    const ctx6 = Fx.ctx({ task: task6, repoRootForCheck: f.repoRoot });
    const r6 = gates.testCoverageGate(ctx6);
    Fx.blockedBy(r6, 'deterministic-test-coverage', ctx6);
    assert.match(r6.blockedReason, /^Deterministic gate: /);
    assert.match(r6.blockedReason, /src\/v\.js/);
    assert.match(r6.blockedReason, /src\/x\.test\.js/);
    assert.equal(task6.testCoverageGate.mode, 'enforce');
    assert.equal(task6.testCoverageGate.rejected, true);
    assert.equal(task6.testCoverageGate.reason, r6.blockedReason);
  } finally {
    if (savedEnv === undefined) delete process.env.AGENT_MANAGER_REVIEW_TEST_GATE;
    else process.env.AGENT_MANAGER_REVIEW_TEST_GATE = savedEnv;
    delete process.env.AGENT_MANAGER_REPO_ROOT;
  }
});

// Deferred-work gate (2026-12-09, agent-manager task ...1796786426662). The fixture is the real agent-manager-skills-plugin FF-1 "Rename repo" record
// that merged as a one-line README change (its criteria, its acceptance results and its diff).
const FF1_RENAME = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'deferred-work-ff1-rename.json'), 'utf8'));

// The pipeline workers run with gate switches set (the NW and verifier workers have AGENT_MANAGER_ADHOC_ACCEPTANCE_GATE=false), so these tests pin both switches
// they depend on to their default (unset) and restore them, instead of inheriting the caller's environment.
function withDefaultGates(fn) {
  const names = ['AGENT_MANAGER_ADHOC_ACCEPTANCE_GATE', 'AGENT_MANAGER_DEFERRED_WORK_GATE'];
  const saved = names.map((n) => process.env[n]);
  for (const n of names) delete process.env[n];
  try { return fn(); } finally { names.forEach((n, i) => { if (saved[i] === undefined) delete process.env[n]; else process.env[n] = saved[i]; }); }
}

test('deferredWorkGate blocks the real FF-1 rename draft (README-only diff, the remote left as "human follow-ups") before the vote, naming the deferred lines', () => withDefaultGates(() => {
  clearRegistry();
  registerTaskSource('adhoc', { priority: 5, next: () => null });
  const ctx = Fx.ctx({ task: Fx.task({ source: 'adhoc', title: FF1_RENAME.title, adhocResolution: FF1_RENAME.adhocResolution, acceptanceCriteria: FF1_RENAME.acceptanceCriteria,
    acceptanceResults: FF1_RENAME.acceptanceResults, rawDiff: FF1_RENAME.rawDiff }) });
  const r = gates.deferredWorkGate(ctx);
  Fx.blockedBy(r, 'deterministic-deferred-work', ctx);
  assert.match(r.blockedReason, /^Deterministic gate: deferred-work -- /);
  assert.match(r.blockedReason, /criterion: The report lists the git remote URL .* as human follow-ups/);
  assert.match(r.blockedReason, /result: PASS\. Follow-ups: the git remote still points at the `claude-skills` repo/);
  clearRegistry();
}));

test('deferredWorkGate: each deferral phrase fires alone; ordinary criteria, other sources, non-implemented drafts and the kill switch do not', () => withDefaultGates(() => {
  clearRegistry();
  registerTaskSource('adhoc', { priority: 5, next: () => null });
  const mk = (over) => Fx.ctx({ task: Fx.task({ source: 'adhoc', adhocResolution: 'implemented', acceptanceCriteria: ['node --test src/x.test.js passes'], acceptanceResults: [], ...over }) });
  assert.equal(gates.deferredWorkGate(mk({ acceptanceCriteria: ['The report names the remote as a manual follow-up'] })).verdict, 'blocked');
  assert.equal(gates.deferredWorkGate(mk({ acceptanceResults: [{ result: 'PASS. Follow-ups: projects.json still names the old repo' }] })).verdict, 'blocked');
  assert.equal(gates.deferredWorkGate(mk({ acceptanceResults: ['PASS -- the folder rename is left for the owner'] })).verdict, 'blocked');
  assert.equal(gates.deferredWorkGate(mk({ acceptanceResults: [{ check: 'PASS. Owner follow-up: restart' }] })).verdict, 'blocked', 'check is read when result is absent');
  assert.equal(gates.deferredWorkGate(mk({})), null);
  assert.equal(gates.deferredWorkGate(mk({ acceptanceCriteria: ['In a scratch copy outside the repo, the test still fails', '`src/a.js` does not import from a path outside the repo'] })), null);
  const deferred = { acceptanceCriteria: ['lists X as human follow-ups'] };
  assert.equal(gates.deferredWorkGate(mk({ ...deferred, adhocResolution: 'decompose' })), null);
  assert.equal(gates.deferredWorkGate(mk({ ...deferred, source: 'trouble_log' })), null);
  process.env.AGENT_MANAGER_DEFERRED_WORK_GATE = 'off';
  try { assert.equal(gates.deferredWorkGate(mk(deferred)), null); } finally { delete process.env.AGENT_MANAGER_DEFERRED_WORK_GATE; }
  clearRegistry();
}));

test('deferredWorkGate: a criterion that states what the program does with a case it leaves for the owner is not deferred work; handing the task\'s own work over still blocks', () => withDefaultGates(() => {
  clearRegistry();
  registerTaskSource('adhoc', { priority: 5, next: () => null });
  const mk = (over) => Fx.ctx({ task: Fx.task({ source: 'adhoc', adhocResolution: 'implemented', acceptanceCriteria: ['node --test src/x.test.js passes'], acceptanceResults: [], ...over }) });
  assert.equal(gates.deferredWorkGate(mk({ acceptanceCriteria: ['a question with no task text is left for the owner'] })), null);
  assert.equal(gates.deferredWorkGate(mk({ acceptanceResults: ['PASS -- a hard-stop answer is left to the owner, node --test src/grill-bot.test.js'] })), null);
  assert.equal(gates.deferredWorkGate(mk({ acceptanceCriteria: ['a held branch stays left for the human until a verdict is recorded'] })), null);
  assert.equal(gates.deferredWorkGate(mk({ acceptanceCriteria: ['the folder rename is left for the owner'] })).verdict, 'blocked');
  assert.equal(gates.deferredWorkGate(mk({ acceptanceCriteria: ['the case is handled; the git remote is left for the owner'] })).verdict, 'blocked', 'a deferral in another clause still blocks');
  assert.equal(gates.deferredWorkGate(mk({ acceptanceCriteria: ['a question is left for the owner. Follow-ups: change the remote'] })).verdict, 'blocked', 'the other phrases still fire beside it');
  clearRegistry();
}));

test('runDeterministicGates runs the deferred-work gate after the missing-acceptance gate and before the code-shape gate', () => withDefaultGates(async () => {
  clearRegistry();
  registerTaskSource('adhoc', { priority: 5, next: () => null });
  const base = (c) => ({ task: c.task, factCheck: c.factCheck, factCheckVerdict: 'pass', repoRootForCheck: c.repoRootForCheck, factCheckExtraRoots: [], groundingRef: null, pipelineDir: c.pipelineDir, recordModelOutcome: c.recordModelOutcome });
  const both = Fx.ctx({ task: Fx.task({ source: 'adhoc', adhocResolution: 'implemented', acceptanceCriteria: ['lists the remote as human follow-ups'] }) });
  await gates.runDeterministicGates(base(both));
  assert.equal(both.task.reviewProvider, 'deterministic-missing-acceptance', 'no acceptance results: the missing-acceptance gate fires first');
  const deferred = Fx.ctx({ task: Fx.task({ source: 'adhoc', adhocResolution: 'implemented', acceptanceCriteria: ['lists the remote as human follow-ups'], acceptanceResults: [{ result: 'PASS' }] }) });
  const out = await gates.runDeterministicGates(base(deferred));
  assert.equal(out.early.verdict, 'blocked');
  assert.equal(deferred.task.reviewProvider, 'deterministic-deferred-work');
  clearRegistry();
}));

// HUB1328 3/3: the grounding check in ungroundedValueGate. HOME points at a fresh temp dir for each test; the gate calls no model.
function withTempHome(fn) {
  const saved = process.env.HOME;
  process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hub1328-home-'));
  try { return fn(); } finally { if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved; }
}

test('ungroundedValueGate grounding: a draft whose cited paths are all in the harness results passes', () => withTempHome(async () => {
  const task = Fx.task({ implementResponse: 'Edit src/a.js to add the check.', promptContext: { searchResults: ['src/a.js'] } });
  const ctx = Fx.ctx({ task, factCheck: { flags: [] } });
  assert.equal(await gates.ungroundedValueGate(ctx), null);
  assert.equal(ctx.outcomes.length, 0);
  assert.equal(task.groundingUnverified, undefined);
}));

test('ungroundedValueGate grounding: a known fabricated path with harness hits is blocked at review, names the path and the single redraft, and makes no review call', () => withTempHome(async () => {
  const task = Fx.task({ implementResponse: 'Edit src/missing.js to add the check.', promptContext: { searchResults: ['src/a.js', 'src/other.js'] } });
  const ctx = Fx.ctx({ task, factCheck: { flags: [] } });
  ctx.repoRootForCheck = fs.mkdtempSync(path.join(os.tmpdir(), 'hub1328-repo-'));
  let calls = 0;
  ctx.localCall = async () => { calls += 1; return 'Revised: still cites src/missing.js.'; };
  const r = await gates.ungroundedValueGate(ctx);
  Fx.blockedBy(r, 'deterministic-fabricated-paths', ctx);
  assert.equal(calls, 1, 'exactly one redraft call, and no review call');
  assert.match(r.blockedReason, /src\/missing\.js/);
  assert.match(r.blockedReason, /One grounded redraft attempt/);
}));

test('ungroundedValueGate grounding: a design description skips grounding entirely', () => withTempHome(async () => {
  const task = Fx.task({ implementResponse: 'Refactor the retry loop into a helper that returns early when the budget is spent.', promptContext: { searchResults: ['src/a.js'] } });
  const ctx = Fx.ctx({ task, factCheck: { flags: [] } });
  assert.equal(await gates.ungroundedValueGate(ctx), null);
  assert.equal(ctx.outcomes.length, 0);
  assert.equal(task.groundingUnverified, undefined);
  assert.equal(task.history.some((h) => h.stage === 'grounding-skipped'), true);
}));

test('ungroundedValueGate grounding: zero harness hits with an unfound cited path stays blocked, and a real flag still blocks with its existing reason', () => withTempHome(async () => {
  const zero = Fx.ctx({ task: Fx.task({ implementResponse: 'Edit src/missing.js to add the check.', promptContext: { searchResults: [] } }), factCheck: { flags: [] } });
  const r = await gates.ungroundedValueGate(zero);
  Fx.blockedBy(r, 'deterministic-ungrounded-paths', zero);
  assert.match(r.blockedReason, /src\/missing\.js/);
  const flagged = Fx.ctx({ task: Fx.task({ implementResponse: 'Edit src/a.js.', promptContext: { searchResults: [] } }), factCheck: { flags: [{ type: 'ungrounded-url', detail: 'http://nowhere.example/x' }] }, factCheckVerdict: 'flagged' });
  const r2 = await gates.ungroundedValueGate(flagged);
  Fx.blockedBy(r2, 'deterministic-ungrounded-value', flagged);
  assert.match(r2.blockedReason, /ungrounded-url: http:\/\/nowhere\.example\/x/);
}));
