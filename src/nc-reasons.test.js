'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DESIGN_DECISION, EXHAUSTION_REASONS, DESIGN_DECISION_REASONS, isExhaustionReason, isDesignDecisionReason } = require('./nc-reasons.js');
const { requeueBlockedTasksForSignature } = require('./blocked-drain.js');
const { signatureForClarificationTask } = require('./pipeline-forensics.js');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('the lists: design-decision first, then the three exhaustion labels; both frozen', () => {
  assert.equal(DESIGN_DECISION, 'design-decision');
  assert.deepEqual(EXHAUSTION_REASONS, ['review-exhausted', 'decompose-plan-rejected', 'apply-failed']);
  assert.deepEqual(DESIGN_DECISION_REASONS, ['design-decision', 'review-exhausted', 'decompose-plan-rejected', 'apply-failed']);
  assert.ok(Object.isFrozen(EXHAUSTION_REASONS) && Object.isFrozen(DESIGN_DECISION_REASONS));
});

test('the predicates: an exhaustion label is a design-decision reason, design-decision is not an exhaustion label, anything else is neither', () => {
  for (const r of EXHAUSTION_REASONS) { assert.equal(isExhaustionReason(r), true, r); assert.equal(isDesignDecisionReason(r), true, r); }
  assert.equal(isExhaustionReason('design-decision'), false);
  assert.equal(isDesignDecisionReason('design-decision'), true);
  for (const r of ['infra-error', 'invalid-premise', 'unreliable-grounding', 'Design-Decision', 'review-exhausted ', '', undefined, null, 3]) {
    assert.equal(isExhaustionReason(r), false, String(r));
    assert.equal(isDesignDecisionReason(r), false, String(r));
  }
});

test('the dashboard copies of the list equal DESIGN_DECISION_REASONS', () => {
  const listIn = (rel, re) => { const m = re.exec(read(rel)); assert.ok(m, `no list found in ${rel}`); return [...m[1].matchAll(/['"]([a-z-]+)['"]/g)].map((x) => x[1]); };
  assert.match(read('python/dashboard/static/js/queue-tab.js'), /var QUEUE_TAB_DESIGN_DECISION_REASONS = DESIGN_DECISION_REASONS;/, 'queue-tab.js aliases the shared global');
  assert.deepEqual(JSON.parse(read('src/nc-reasons.json')), [...DESIGN_DECISION_REASONS]);
  assert.match(read('python/dashboard/routes/task_anywhere_1_more.py'), /NC_DESIGN_DECISION_REASONS = tuple\(json\.load\(_f\)\)/, 'the Python route loads the JSON export');
});

test('no reader compares the reason with the literal any more; each asks the shared list', () => {
  const literal = /[!=]==?\s*['"]design-decision['"]|['"]design-decision['"]\s*[!=]==?/;
  const code = (rel) => read(rel).split('\n').filter((l) => !/^\s*(\/\/|#|\*)/.test(l)).join('\n');
  const readers = ['src/needs-clarification-triage.js', 'src/blocked-drain.js', 'src/fix-signature-sweep.js', 'src/fabricated-path-recheck-sweep.js', 'src/pipeline-forensics.js'];
  for (const rel of readers) {
    assert.equal(literal.test(code(rel)), false, `${rel} still compares with the literal`);
    assert.match(code(rel), /isDesignDecisionReason\(/, `${rel} does not ask the shared list`);
  }
  for (const [rel, name] of [['python/dashboard/static/js/task-detail-modal.js', 'NC_DESIGN_DECISION_REASONS.includes('], ['python/dashboard/static/js/queue-tab.js', 'QUEUE_TAB_DESIGN_DECISION_REASONS.includes('], ['python/dashboard/routes/task_anywhere_1_more.py', 'in NC_DESIGN_DECISION_REASONS']]) {
    assert.equal(literal.test(code(rel)), false, `${rel} still compares with the literal`);
    assert.ok(code(rel).includes(name), `${rel} does not use its list`);
  }
});

// The reader with the sharpest rule (src/blocked-drain.js): a design-decision hold with no 'exhausted' event is a person's question and is left alone; the same hold
// after exhausted retries is a drafting failure and is requeued when its fix lands. Each label must behave exactly as 'design-decision' does.
function pipelineWith(id, reason, history) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-reasons-'));
  const d = path.join(dir, 'queue', 'needs-clarification');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `${id}.json`), JSON.stringify({ id, source: 'manual', domain: 'adhoc', needsClarification: { reason, openQuestions: 'q' }, blockedReason: 'Plan pass degenerate: empty', history }));
  return dir;
}
const drain = (dir) => requeueBlockedTasksForSignature(dir, 'manual::empty-degenerate-draft', { dirs: ['blocked', 'needs-clarification'] }).requeuedIds;

test('blocked-drain: every label is left alone without an exhausted event and requeued with one, as design-decision is; another reason is requeued either way', () => {
  for (const reason of DESIGN_DECISION_REASONS) {
    const held = pipelineWith('t-held', reason, [{ stage: 'implement-done' }, { stage: 'needs-clarification' }]);
    assert.deepEqual(drain(held), [], reason);
    assert.equal(fs.existsSync(path.join(held, 'queue', 'needs-clarification', 't-held.json')), true, reason);
    const spent = pipelineWith('t-spent', reason, [{ stage: 'exhausted', detail: '2/2 retries used' }, { stage: 'needs-clarification' }]);
    assert.deepEqual(drain(spent), ['t-spent'], reason);
    fs.rmSync(held, { recursive: true, force: true });
    fs.rmSync(spent, { recursive: true, force: true });
  }
  const other = pipelineWith('t-other', 'no anchor match', [{ stage: 'needs-clarification' }]);
  assert.deepEqual(drain(other), ['t-other']);
  fs.rmSync(other, { recursive: true, force: true });
});

test('pipeline-forensics: an exhaustion label is kept out of the signature text exactly as design-decision is; a classifier reason still decides the signature', () => {
  const sig = (reason, openQuestions) => signatureForClarificationTask({ source: 'adhoc', needsClarification: { reason, ...(openQuestions ? { openQuestions } : {}) }, history: [] });
  const base = sig('design-decision', 'the draft kept fabricating an ungrounded claim about app.py');
  assert.equal(base, 'adhoc::fabricated-ungrounded-claim');
  for (const reason of EXHAUSTION_REASONS) {
    assert.equal(sig(reason, 'the draft kept fabricating an ungrounded claim about app.py'), base, reason);
    assert.equal(sig(reason), sig('design-decision'), reason);
  }
  assert.equal(sig('design-decision'), null);
  assert.equal(sig('fabricated-ungrounded-claim'), 'adhoc::fabricated-ungrounded-claim');   // a classifier reason IS part of the text
});

// ---- step 3: the sites that park a task write the truthful label ----
const { rejectRetryCheck } = require('./reject-retry-check.js');

function parkedBy(task) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-producers-'));
  const dir = (n) => { const d = path.join(root, 'queue', n); fs.mkdirSync(d, { recursive: true }); return d; };
  const dirs = { blockedDir: dir('blocked'), pendingDir: dir('pending'), adhocDir: dir('adhoc'), derivedDir: dir('derived'), needsClarificationDir: dir('needs-clarification'), pipelineDir: root };
  fs.writeFileSync(path.join(dirs.blockedDir, `${task.id}.json`), JSON.stringify(task));
  rejectRetryCheck({ ...dirs, recordModelOutcome: () => {} });
  const file = path.join(dirs.needsClarificationDir, `${task.id}.json`);
  const out = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  fs.rmSync(root, { recursive: true, force: true });
  return out;
}

test('a decompose plan rejected until its retries ran out is parked as decompose-plan-rejected, with no exhausted event, so it still reads as a hold', () => {
  const out = parkedBy({
    id: 'adhoc-decomp', domain: 'adhoc', source: 'manual', adhocResolution: 'decompose', subTaskProposals: [{ title: 'piece 1', rawText: 'do one thing' }],
    blockedStage: 'review', blockedReason: 'the pieces overlap', localRejectCount: 2, priorRejectionFeedback: ['first reason'], history: [],
  });
  assert.ok(out, 'moved to needs-clarification');
  assert.equal(out.needsClarification.reason, 'decompose-plan-rejected');
  assert.match(out.needsClarification.openQuestions, /^The decompose plan was rejected by review 3 times/);
  assert.equal(isDesignDecisionReason(out.needsClarification.reason), true);
  assert.equal(out.history.some((h) => h.stage === 'exhausted'), false);
});

test('a review exhaustion the classifier cannot name is parked as review-exhausted; one it can name keeps its category', () => {
  const base = { domain: 'adhoc', source: 'manual', adhocResolution: 'no-changes-needed', blockedStage: 'review', localRejectCount: 2, priorRejectionFeedback: ['r1', 'r2'], history: [] };
  const plain = parkedBy({ ...base, id: 'adhoc-plain', blockedReason: 'only covers prompt data, not gallery images' });
  assert.equal(plain.needsClarification.reason, 'review-exhausted');
  assert.equal(plain.history.some((h) => h.stage === 'exhausted'), true);
  assert.ok(EXHAUSTION_REASONS.includes(plain.needsClarification.reason));
});

test('every label a producer site writes for an exhaustion is on the shared list, and no producer writes design-decision for one any more', () => {
  const reject = read('src/reject-retry-check.js');
  const apply = read('src/apply-retry-check.js');
  assert.match(reject, /classifyBlockedTask\(task\)\.category : 'review-exhausted';/);
  assert.match(reject, /reason: 'decompose-plan-rejected',\n\s+openQuestions: `The decompose plan was rejected by review/);
  assert.match(apply, /reason: 'apply-failed', openQuestions: buildExhaustedApplyQuestion\(task\)/);
  assert.doesNotMatch(apply, /reason: 'design-decision'/);
  for (const label of ['review-exhausted', 'decompose-plan-rejected', 'apply-failed']) assert.ok(EXHAUSTION_REASONS.includes(label), label);
});
