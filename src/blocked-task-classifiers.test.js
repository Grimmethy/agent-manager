'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyBlockedTask, categorizeBlockedReason, hasZeroHitHarnessSearch, hasUnreliableGrounding,
  hasInvalidPremise, hasFabricatedFilePath, hasFabricatedSymbolCitation, hasNoContextFiles, signatureForTask,
  findClassifier, REASON_CATEGORIES, isInfraError,
  formatUngroundedPathMessage, UNGROUNDED_PATH_TEMPLATE,
} = require('./blocked-task-classifiers.js');

// HUB0957 · 2/2: the ungrounded-path message keeps its exact contract wording.
test('formatUngroundedPathMessage fills <path> in the exact contract string', () => {
  assert.equal(
    formatUngroundedPathMessage('src/x.js'),
    'Ungrounded draft: the draft cites `src/x.js` as a real file, but that path is not among the files the harness search actually found',
  );
  assert.equal(UNGROUNDED_PATH_TEMPLATE.split('<path>').length, 2);
});

test('formatUngroundedPathMessage inserts a path containing $& literally', () => {
  assert.match(formatUngroundedPathMessage('a$&b.js'), /cites `a\$&b\.js` as a real file/);
});

test('formatUngroundedPathMessage throws TypeError for a non-string path', () => {
  assert.throws(() => formatUngroundedPathMessage(5), TypeError);
});

test('classifyBlockedTask recognizes a pre-stamped external-dependency task as environment-side, non-retryable', () => {
  const task = { needsClarification: { reason: 'external-dependency', openQuestions: ['x'] } };
  const result = classifyBlockedTask(task);
  assert.deepEqual(result, { category: 'external-dependency', faultSide: 'environment', retryable: false, classifierName: 'external-dependency' });
});

test('classifyBlockedTask recognizes unreliable grounding as harness-side, non-retryable', () => {
  const task = { promptContext: { fetchedFiles: [{ path: 'src/foo.js', anchorConfidence: 'none' }] } };
  const result = classifyBlockedTask(task);
  assert.deepEqual(result, { category: 'unreliable-grounding', faultSide: 'harness', retryable: false, classifierName: 'unreliable-grounding' });
});

test('classifyBlockedTask recognizes a zero-hit harness search as harness-side, but still RETRYABLE', () => {
  const task = { history: [{ stage: 'harness-search', detail: '0 hit(s) found' }] };
  const result = classifyBlockedTask(task);
  assert.deepEqual(result, { category: 'harness-search-zero-results', faultSide: 'harness', retryable: true, classifierName: 'harness-search-zero-results' });
});

test('classifyBlockedTask recognizes an "Invalid premise:" blockedReason as environment-side, non-retryable', () => {
  const task = { blockedReason: 'Invalid premise: candidate claims `foo` already exists, but it does not' };
  const result = classifyBlockedTask(task);
  assert.deepEqual(result, { category: 'invalid-premise', faultSide: 'environment', retryable: false, classifierName: 'invalid-premise' });
});

test('hasInvalidPremise matches case-insensitively and is false for an unrelated reason', () => {
  assert.equal(hasInvalidPremise({ blockedReason: 'invalid premise: x' }), true);
  assert.equal(hasInvalidPremise({ blockedReason: 'INVALID PREMISE: x' }), true);
  assert.equal(hasInvalidPremise({ blockedReason: 'Ungrounded draft: x' }), false);
  assert.equal(hasInvalidPremise({}), false);
});

test('findClassifier("invalid-premise") has a buildQuestion that quotes the blockedReason detail', () => {
  const c = findClassifier('invalid-premise');
  assert.ok(c);
  const question = c.buildQuestion({ blockedReason: 'Invalid premise: the AC-13a gate was never built' });
  assert.match(question, /the AC-13a gate was never built/);
});

test('classifyBlockedTask recognizes an ungrounded draft (via checkDraftGrounding) as model-side, NON-retryable', () => {
  const task = {
    draft: 'Edit src/agent-manager/task-queue.js to fix the bug',
    promptContext: { searchResults: [] },
  };
  const result = classifyBlockedTask(task);
  assert.deepEqual(result, { category: 'fabricated-file-path', faultSide: 'model', retryable: false, classifierName: 'fabricated-file-path' });
});

test('fabricated-file-path wins over the retryable "fabricated-ungrounded-claim" keyword classifier (ordering)', () => {
  // The draft cites a path not in search results, triggering the classifier before the keyword fallback.
  const result = classifyBlockedTask({ draft: 'Edit src/nope.js', promptContext: { searchResults: [] } });
  assert.equal(result.classifierName, 'fabricated-file-path');
  assert.equal(result.retryable, false);
});

test('hasFabricatedFilePath uses checkDraftGrounding to detect unfound paths', () => {
  assert.equal(hasFabricatedFilePath({ draft: 'Edit src/x.js', promptContext: { searchResults: [] } }), true);
  assert.equal(hasFabricatedFilePath({ draft: 'Edit src/a.js', promptContext: { searchResults: [] } }), true);
  assert.equal(hasFabricatedFilePath({ draft: 'The class `Foo` is not in any fetched file', promptContext: { searchResults: [] } }), false);
  assert.equal(hasFabricatedFilePath({ draft: 'Invalid premise: x', promptContext: { searchResults: [] } }), false);
  assert.equal(hasFabricatedFilePath({}), false);
});

test('findClassifier("fabricated-file-path").buildQuestion names the paths and says a redraft cannot fix it', () => {
  const c = findClassifier('fabricated-file-path');
  assert.ok(c);
  const q = c.buildQuestion({ blockedReason: 'Ungrounded draft: fabricated file path(s): src/agent-manager/task-queue.js -- not present anywhere in the target repo.' });
  assert.match(q, /src\/agent-manager\/task-queue\.js/);
  assert.match(q, /blind redraft cannot fix this/i);
  assert.match(q, /Archive/);
});

test('classifyBlockedTask recognizes a "fabricated symbol citation(s)" grounding block as model-side, NON-retryable', () => {
  const task = { blockedReason: 'Ungrounded draft: fabricated symbol citation(s): `fakeHelper` -- not found anywhere in the cited file(s). A redraft cannot make an invented symbol real; re-file with an accurate citation, or archive if nothing applies.' };
  const result = classifyBlockedTask(task);
  assert.deepEqual(result, { category: 'fabricated-symbol-citation', faultSide: 'model', retryable: false, classifierName: 'fabricated-symbol-citation' });
});

test('fabricated-symbol-citation wins over the retryable "fabricated-ungrounded-claim" keyword classifier (ordering)', () => {
  const result = classifyBlockedTask({ blockedReason: 'Ungrounded draft: fabricated symbol citation(s): `ghostFn` -- not found anywhere in the cited file(s).' });
  assert.equal(result.classifierName, 'fabricated-symbol-citation');
  assert.equal(result.retryable, false);
});

test('hasFabricatedSymbolCitation matches the exact grounding-check prefix, case-insensitively, and nothing else', () => {
  assert.equal(hasFabricatedSymbolCitation({ blockedReason: 'Ungrounded draft: fabricated symbol citation(s): `x` -- ...' }), true);
  assert.equal(hasFabricatedSymbolCitation({ blockedReason: 'UNGROUNDED DRAFT: FABRICATED SYMBOL CITATION(S): `x`' }), true);
  assert.equal(hasFabricatedSymbolCitation({ blockedReason: 'Ungrounded draft: fabricated file path(s): src/x.js' }), false);
  assert.equal(hasFabricatedSymbolCitation({}), false);
});

test('findClassifier("fabricated-symbol-citation").buildQuestion names the symbol and says a redraft cannot fix it', () => {
  const c = findClassifier('fabricated-symbol-citation');
  assert.ok(c);
  const q = c.buildQuestion({ blockedReason: 'Ungrounded draft: fabricated symbol citation(s): `fakeHelper` -- not found anywhere in the cited file(s).' });
  assert.match(q, /`fakeHelper`/);
  assert.match(q, /blind redraft cannot fix this/i);
  assert.match(q, /Archive/);
});

test('classifyBlockedTask maps each existing keyword category to faultSide:model, retryable:true', () => {
  const cases = [
    ['fabricated-ungrounded-claim', 'the draft cites a fabricated value nowhere in the source'],
    ['refusal-no-changes-needed', 'the draft is a refusal (no-changes-needed)'],
    ['empty-degenerate-draft', 'Implement pass degenerate: empty'],
    ['truncated-draft', 'the response was truncated mid-sentence'],
    ['inconclusive-review', 'the vote was inconclusive'],
  ];
  for (const [category, blockedReason] of cases) {
    const result = classifyBlockedTask({ blockedReason });
    assert.equal(result.category, category, `for reason "${blockedReason}"`);
    assert.equal(result.faultSide, 'model');
    assert.equal(result.retryable, true);
  }
});

test('classifyBlockedTask falls back to uncategorized/model/retryable for anything unrecognized', () => {
  const result = classifyBlockedTask({ blockedReason: 'something entirely novel that matches nothing' });
  assert.deepEqual(result, { category: 'uncategorized', faultSide: 'model', retryable: true, classifierName: null });
});

test('classifyBlockedTask falls back cleanly for a task with no blockedReason at all', () => {
  const result = classifyBlockedTask({});
  assert.equal(result.category, 'uncategorized');
});

test('priority order: external-dependency and unreliable-grounding are checked before the keyword categories', () => {
  // A task that would ALSO match a keyword category (blockedReason mentions "empty")
  // but is really external-dependency-gated must resolve to the more specific,
  // structural classification, not the generic keyword one.
  const task = {
    blockedReason: 'empty response from the model',
    needsClarification: { reason: 'external-dependency' },
  };
  assert.equal(classifyBlockedTask(task).category, 'external-dependency');
});

test('the 5 keyword categories are checked in the documented priority order', () => {
  // A reason matching both "fabricat" and "empty" resolves to the FIRST category
  // (fabricated-ungrounded-claim), matching the original REASON_CATEGORIES iteration
  // order this registry preserves verbatim.
  const result = classifyBlockedTask({ blockedReason: 'a fabricated, empty draft' });
  assert.equal(result.category, 'fabricated-ungrounded-claim');
});

test('categorizeBlockedReason is re-exported unchanged for external callers (pipeline-forensics.js, staleness-audit.js)', () => {
  assert.equal(categorizeBlockedReason('this claim is fabricated'), 'fabricated-ungrounded-claim');
  assert.equal(categorizeBlockedReason('nothing matches here'), null);
  assert.equal(categorizeBlockedReason(undefined), null);
});

test('hasZeroHitHarnessSearch and hasUnreliableGrounding are re-exported as standalone functions', () => {
  assert.equal(hasZeroHitHarnessSearch({ history: [{ stage: 'harness-search', detail: '0 result(s)' }] }), true);
  assert.equal(hasZeroHitHarnessSearch({ history: [] }), false);
  assert.equal(hasUnreliableGrounding({ promptContext: { fetchedFiles: [{ anchorConfidence: 'none' }] } }), true);
  assert.equal(hasUnreliableGrounding({ promptContext: { fetchedFiles: [{ anchorConfidence: 'strong' }] } }), false);
});

test('hasUnreliableGrounding: no promptContext or no fetchedFiles is not unreliable', () => {
  assert.equal(hasUnreliableGrounding({}), false);
  assert.equal(hasUnreliableGrounding({ promptContext: {} }), false);
  assert.equal(hasUnreliableGrounding({ promptContext: null }), false);
});

test('hasUnreliableGrounding: non-array fetchedFiles is not unreliable', () => {
  assert.equal(hasUnreliableGrounding({ promptContext: { fetchedFiles: { anchorConfidence: 'none' } } }), false);
  assert.equal(hasUnreliableGrounding({ promptContext: { fetchedFiles: 'none' } }), false);
});

test('hasUnreliableGrounding: a context-only file with anchorConfidence none is not unreliable', () => {
  assert.equal(hasUnreliableGrounding({ promptContext: { fetchedFiles: [{ path: 'src/a.js', context: true, anchorConfidence: 'none' }] } }), false);
});

test('hasUnreliableGrounding: a non-context file with anchorConfidence none is unreliable', () => {
  assert.equal(hasUnreliableGrounding({ promptContext: { fetchedFiles: [{ path: 'src/a.js', context: false, anchorConfidence: 'none' }] } }), true);
});

test('hasUnreliableGrounding: a context-only none file alongside a strong-anchored target is not unreliable', () => {
  const task = { promptContext: { fetchedFiles: [
    { path: 'src/target.js', anchorConfidence: 'strong' },
    { path: 'src/context.js', context: true, anchorConfidence: 'none' },
  ] } };
  assert.equal(hasUnreliableGrounding(task), false);
});

test('hasUnreliableGrounding: any non-context none file flags the task even among strong files', () => {
  const task = { promptContext: { fetchedFiles: [
    { path: 'src/ok.js', anchorConfidence: 'strong' },
    { path: 'src/bad.js', anchorConfidence: 'none' },
  ] } };
  assert.equal(hasUnreliableGrounding(task), true);
});

test('hasUnreliableGrounding: falsy entries in fetchedFiles do not throw', () => {
  assert.equal(hasUnreliableGrounding({ promptContext: { fetchedFiles: [null, undefined, 0, ''] } }), false);
  assert.equal(hasUnreliableGrounding({ promptContext: { fetchedFiles: [null, { path: 'src/x.js', anchorConfidence: 'none' }] } }), true);
});

// Open question for a human (not asserted): anchorConfidence values other than 'none'
// (e.g. a partial/weak match) are currently NOT treated as unreliable by this classifier.
// Whether that is the intended boundary is not stated in the code comments.

test('signatureForTask matches the exact `${source}::${category}` format, unchanged from before this registry existed', () => {
  assert.equal(signatureForTask({ source: 'observability_fix', blockedReason: 'fabricated claim' }), 'observability_fix::fabricated-ungrounded-claim');
  assert.equal(signatureForTask({ source: 'pipeline_forensics_fix', promptContext: { fetchedFiles: [{ anchorConfidence: 'none' }] } }), 'pipeline_forensics_fix::unreliable-grounding');
  assert.equal(signatureForTask({ blockedReason: 'nothing recognizable' }), null, 'uncategorized -> null, same as before');
  assert.equal(signatureForTask({ source: 'unknown-src' }), null);
});

test('findClassifier locates a registered classifier by name, including its buildQuestion for unreliable-grounding', () => {
  const c = findClassifier('unreliable-grounding');
  assert.ok(c);
  assert.equal(typeof c.buildQuestion, 'function');
  const question = c.buildQuestion({ promptContext: { fetchedFiles: [{ path: 'src/foo.js', anchorConfidence: 'none' }] } });
  assert.match(question, /src\/foo\.js/);
});

test('findClassifier returns null for an unknown name', () => {
  assert.equal(findClassifier('does-not-exist'), null);
});

test('REASON_CATEGORIES is exported unchanged in shape for staleness-audit.js\'s FABRICATION_KEYWORDS lookup', () => {
  const entry = REASON_CATEGORIES.find((c) => c.key === 'fabricated-ungrounded-claim');
  assert.ok(entry);
  assert.deepEqual(entry.keywords, ['fabricat', 'hallucinat', 'unverified claim', 'ungrounded']);
});

test('categorizeBlockedReason recognizes the AC-45/AC-59 JSON-parse-failure shape (mixed case, real apply-group-b.js wording)', () => {
  assert.equal(
    categorizeBlockedReason('Invalid JSON in Group B implementResponse: Unexpected end of JSON input'),
    'json-parse-failure',
  );
  assert.equal(
    categorizeBlockedReason('invalid json: Unexpected token < in JSON at position 0'),
    'json-parse-failure',
  );
});

test('categorizeBlockedReason recognizes a false-positive-worded blockedReason (case-insensitive)', () => {
  assert.equal(categorizeBlockedReason('False positive: task was not actually blocked'), 'json-parse-failure');
  assert.equal(categorizeBlockedReason('FALSE POSITIVE after re-check'), 'json-parse-failure');
});

test('classifyBlockedTask returns json-parse-failure / model / retryable for a JSON-parse blockedReason, not uncategorized', () => {
  const result = classifyBlockedTask({ blockedReason: 'Invalid JSON in Group B implementResponse: Unexpected end of JSON input' });
  assert.deepEqual(result, { category: 'json-parse-failure', faultSide: 'model', retryable: true, classifierName: 'json-parse-failure' });
});

test('negative: the five pre-existing keyword categories still resolve to their own buckets', () => {
  const cases = [
    ['fabricated-ungrounded-claim', 'the draft contains a fabricated citation'],
    ['refusal-no-changes-needed', 'refusal: no-changes-needed'],
    ['empty-degenerate-draft', 'empty response from model'],
    ['truncated-draft', 'response was truncated'],
    ['inconclusive-review', 'review vote was inconclusive'],
  ];
  for (const [category, reason] of cases) {
    assert.equal(categorizeBlockedReason(reason), category, `for "${reason}"`);
  }
});

test('negative: an unknown reason still categorizes to null and still falls back to uncategorized', () => {
  assert.equal(categorizeBlockedReason('a genuinely novel failure nobody has a keyword for'), null);
  const result = classifyBlockedTask({ blockedReason: 'a genuinely novel failure nobody has a keyword for' });
  assert.equal(result.category, 'uncategorized');
  assert.equal(result.classifierName, null);
});

test('signatureForTask: json-parse-failure gets a distinct non-null signature; uncategorized stays null', () => {
  const classified = signatureForTask({ source: 'pipeline_forensics_fix', blockedReason: 'Invalid JSON in Group B implementResponse: Unexpected end of JSON input' });
  assert.equal(classified, 'pipeline_forensics_fix::json-parse-failure');
  assert.equal(signatureForTask({ source: 'pipeline_forensics_fix', blockedReason: 'a genuinely novel failure nobody has a keyword for' }), null);
  assert.notEqual(classified, null);
});

// -- reviewInconclusive structured flag takes precedence over the 'inconclusive' keyword match --

test('flag-wins-over-non-matching-text: reviewInconclusive:true classifies inconclusive-review even with unrelated blockedReason', () => {
  const result = classifyBlockedTask({ reviewInconclusive: true, blockedReason: 'some entirely unrelated text with no keyword' });
  assert.deepEqual(result, { category: 'inconclusive-review', faultSide: 'model', retryable: true, classifierName: 'inconclusive-review-flag' });
});

test('flag-wins-over-other-structural: reviewInconclusive:true overrides an unreliable-grounding structural match', () => {
  // Without the flag this task would classify as non-retryable 'unreliable-grounding'.
  // The structured flag is checked FIRST, so it wins.
  const task = {
    reviewInconclusive: true,
    promptContext: { fetchedFiles: [{ path: 'src/foo.js', anchorConfidence: 'none' }] },
  };
  const result = classifyBlockedTask(task);
  assert.equal(result.category, 'inconclusive-review');
  assert.equal(result.classifierName, 'inconclusive-review-flag');
  assert.notEqual(result.classifierName, 'unreliable-grounding');
});

test('keyword-fallback-intact: a blockedReason containing "inconclusive" (no flag) still classifies inconclusive-review via the keyword path', () => {
  const result = classifyBlockedTask({ blockedReason: 'review was inconclusive' });
  assert.deepEqual(result, { category: 'inconclusive-review', faultSide: 'model', retryable: true, classifierName: 'inconclusive-review' });
});

test('explicit-false-falls-through: reviewInconclusive:false does NOT short-circuit; keyword path still fires', () => {
  const result = classifyBlockedTask({ reviewInconclusive: false, blockedReason: 'review was inconclusive' });
  assert.deepEqual(result, { category: 'inconclusive-review', faultSide: 'model', retryable: true, classifierName: 'inconclusive-review' });
});

test('flag-without-blockedReason: reviewInconclusive:true alone (no blockedReason) is sufficient', () => {
  const result = classifyBlockedTask({ reviewInconclusive: true });
  assert.deepEqual(result, { category: 'inconclusive-review', faultSide: 'model', retryable: true, classifierName: 'inconclusive-review-flag' });
});

test('classifyBlockedTask: the "given no source files" gate is HARNESS-side and NON-retryable (a requeue re-sends the same empty stored context)', () => {
  const task = { blockedReason: 'Deterministic gate: arch_discovery was given no source files for this task (promptContext.files is empty -- the graph likely names files that are missing or unreadable). Any draft would be ungrounded, so none is reviewed or approved.' };
  assert.equal(hasNoContextFiles(task), true);
  assert.deepEqual(classifyBlockedTask(task), { category: 'no-context-files', faultSide: 'harness', retryable: false, classifierName: 'no-context-files' });
  assert.match(findClassifier('no-context-files').buildQuestion(task), /blind requeue cannot fix this/i);
});

test('the older "empty AND zero harness hits" block is NOT swept into the new non-retryable no-context-files class', () => {
  const task = { blockedReason: 'Deterministic gate: implementResponse is empty AND the harness search that fed this task found zero hits -- nothing to review' };
  assert.equal(hasNoContextFiles(task), false);
  assert.notEqual(classifyBlockedTask(task).classifierName, 'no-context-files');
  assert.equal(classifyBlockedTask(task).classifierName, 'empty-degenerate-draft'); // unchanged from before
});

test('harness-side variant of the malformed-JSON apply failure is NOT mislabeled faultSide:model', () => {
  // Same apply-time "Invalid JSON in Group B implementResponse" text a model content
  // mistake produces, but with a harness-side structural signal (broken grounding) also
  // present on the task: the structural harness-side classifier is checked FIRST in
  // CLASSIFIERS order, so the task resolves harness-side instead of dropping into the
  // retryable json-parse-failure/model bucket. A deterministic harness bug must surface
  // as harness-side and be escalated -- not masked behind blind model-side retries
  // (pins the guarantee the invalid-premise archival bd-1789684602621 relies on).
  const task = {
    blockedReason: 'Invalid JSON in Group B implementResponse: Unexpected end of JSON input',
    promptContext: { fetchedFiles: [{ path: 'src/foo.js', anchorConfidence: 'none' }] },
  };
  const result = classifyBlockedTask(task);
  assert.notEqual(result.faultSide, 'model');
  assert.equal(result.category, 'unreliable-grounding');
  assert.equal(result.faultSide, 'harness');
  assert.equal(result.retryable, false);
});

// isInfraError (HUB0195 · 1/4) -- the shared "did the model ever see this work?"
// predicate. Keys ONLY on already-stamped fields: agentic-draft-common.js's
// infraErrorBefore/infraErrorNote pair, or scripts/local-worker.sh's
// "apparent infra outage" blockedReason wording. Deliberately NOT a
// classifyBlockedTask category -- these tests pin its three positive signals and
// its negatives so a sibling gate's import can rely on the exact shape.
test('isInfraError: sticky infraErrorBefore flag is a positive signal', () => {
  assert.equal(isInfraError({ infraErrorBefore: true }), true);
  assert.equal(isInfraError({ infraErrorBefore: true, blockedReason: 'model hallucination' }), true);
});

test('isInfraError: non-empty infraErrorNote string is a positive signal', () => {
  assert.equal(isInfraError({ infraErrorNote: 'Ollama HTTP 404: model not found' }), true);
  assert.equal(isInfraError({ infraErrorNote: 'tool timed out' }), true);
});

test('isInfraError: local-worker "apparent infra outage" blockedReason is a positive signal', () => {
  // Both exact wordings scripts/local-worker.sh stamps (requeue-round and giving-up):
  assert.equal(isInfraError({ blockedReason: 'draft call failed 3 times in a row on an apparent infra outage (most recent: timeout) -- requeued (survived outage round 3/5) instead of permanently blocking' }), true);
  assert.equal(isInfraError({ blockedReason: 'draft call failed on an apparent infra outage that did not clear even after 5 requeue round(s) -- giving up rather than retrying forever (most recent: timeout)' }), true);
});

test('isInfraError: empty-string infraErrorNote is NOT a positive signal', () => {
  assert.equal(isInfraError({ infraErrorNote: '' }), false);
});

test('isInfraError: null / undefined infraErrorNote and non-boolean infraErrorBefore are NOT positive', () => {
  assert.equal(isInfraError({ infraErrorNote: null }), false);
  assert.equal(isInfraError({ infraErrorNote: undefined }), false);
  assert.equal(isInfraError({ infraErrorBefore: 'true' }), false);
  assert.equal(isInfraError({ infraErrorBefore: 1 }), false);
});

test('isInfraError: no-signal task with other blocked-task fields is false', () => {
  const task = {
    blockedReason: 'model hallucination in the implement pass',
    localRejectCount: 3,
    retryableDraftBlock: false,
    needsClarification: { reason: 'design-decision', openQuestions: ['q'] },
  };
  assert.equal(isInfraError(task), false);
});

test('isInfraError: blockedReason WITHOUT the exact infra-outage wording is false', () => {
  assert.equal(isInfraError({ blockedReason: 'draft call failed 3 times in a row (most recent: timeout) -- giving up rather than retrying every tick forever and starving this lane' }), false);
  assert.equal(isInfraError({ blockedReason: 'outage, but not an apparent infra one' }), false); // scrambled wording without the intact phrase
  assert.equal(isInfraError({ blockedReason: 'model refused: no changes needed' }), false);
});

test('isInfraError: guards null / undefined / non-object input', () => {
  assert.equal(isInfraError(null), false);
  assert.equal(isInfraError(undefined), false);
  assert.equal(isInfraError('apparent infra outage'), false);
  assert.equal(isInfraError(42), false);
});

test('isInfraError: empty object is false', () => {
  assert.equal(isInfraError({}), false);
});

test('plan-truncated classifies truncated plan passes as model-side, RETRYABLE', () => {
  const result = classifyBlockedTask({ blockedReason: 'Plan pass degenerate: truncated' });
  assert.deepEqual(result, { category: 'plan-truncated', faultSide: 'model', retryable: true, classifierName: 'plan-truncated' });
});

test('plan-truncated matches case-insensitively', () => {
  const result = classifyBlockedTask({ blockedReason: 'PLAN PASS DEGENERATE: TRUNCATED' });
  assert.equal(result.category, 'plan-truncated');
  assert.equal(result.retryable, true);
});

test('genuine degenerate plan output stays plan-quality and NON-retryable (regression guard, passes before and after)', () => {
  const result = classifyBlockedTask({ blockedReason: 'Plan pass degenerate: repeated tokens' });
  assert.equal(result.category, 'plan-quality');
  assert.equal(result.retryable, false);
  assert.equal(result.classifierName, 'plan-pass-degenerate');
});

test('plan-truncated entry returns null for genuine degenerate output', () => {
  assert.equal(findClassifier('plan-truncated').classify({ blockedReason: 'plan pass degenerate: repeated tokens' }), null);
});

test('plan-pass-degenerate entry returns null for truncation text', () => {
  assert.equal(findClassifier('plan-pass-degenerate').classify({ blockedReason: 'Plan pass degenerate: truncated' }), null);
});

test('plan-pass-degenerate and isDegeneratePlanPass both exclude truncation text', () => {
  const { isDegeneratePlanPass } = require('./blocked-task-classifiers.js');
  assert.equal(isDegeneratePlanPass({ blockedReason: 'Plan pass degenerate: truncated' }), false);
  assert.equal(isDegeneratePlanPass({ blockedReason: 'Plan pass degenerate: repeated tokens' }), true);
});
