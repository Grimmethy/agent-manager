'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  originalAskInjectionLines,
  coverageGuidanceOverride,
  completenessQuestionOverride,
  getSplitCoverageJudging,
  setSplitCoverageJudging,
  DEFAULT_SPLIT_COVERAGE_JUDGING,
} = require('./split-coverage-judging-route.js');

test('originalAskInjectionLines: empty when not a split proposal', () => {
  const out = originalAskInjectionLines({ promptContext: { rawText: 'do the thing' } }, false);
  assert.deepEqual(out, []);
});

test('originalAskInjectionLines: empty when a split proposal but no original ask text', () => {
  const out = originalAskInjectionLines({ promptContext: {} }, true);
  assert.deepEqual(out, []);
});

test('originalAskInjectionLines: injects the full rawText when a split proposal', () => {
  const out = originalAskInjectionLines({ promptContext: { rawText: 'build the plugin catalog and endpoints' } }, true);
  assert.equal(out.length, 3);
  assert.equal(out[0], '');
  assert.match(out[1], /ORIGINAL REQUEST/);
  assert.equal(out[2], 'build the plugin catalog and endpoints');
});

test('originalAskInjectionLines: falls back to promptContext.body when rawText is absent', () => {
  const out = originalAskInjectionLines({ promptContext: { body: 'Files: src/a.js' } }, true);
  assert.equal(out[2], 'Files: src/a.js');
});

test('originalAskInjectionLines: truncates past 8000 chars with a marker', () => {
  const longAsk = 'x'.repeat(9000);
  const out = originalAskInjectionLines({ promptContext: { rawText: longAsk } }, true);
  assert.ok(out[2].endsWith('...[truncated]'));
  assert.equal(out[2].length, 8000 + '\n...[truncated]'.length);
});

test('originalAskInjectionLines: a recorded HUMAN DESIGN DECISION is kept whole and the judge is told it narrows the scope', () => {
  const ask = 'Build src/queue-filter.js with its tests and the dashboard tab with the filter buttons.';
  const decision = '\n\nHUMAN DESIGN DECISION (answered directly from Chat, 2026-12-14T17:21:57Z):\nBuild the filter module here first; queue the dashboard wiring separately in agent-manager.\n';
  const out = originalAskInjectionLines({ promptContext: { rawText: ask + decision } }, true);
  assert.equal(out.length, 4);
  assert.match(out[1], /as narrowed by the recorded decision/);
  assert.ok(out[2].startsWith(ask) && out[2].includes('queue the dashboard wiring separately in agent-manager'));
  assert.match(out[3], /RECORDED DECISION RULE[\s\S]*NOT required from any sub-task[\s\S]*outside the scope/);
});

test('originalAskInjectionLines: a long request is cut but the decision at its end survives', () => {
  const decision = '\n\nHUMAN DESIGN DECISION (answered directly from Chat, x):\nmove the tab to agent-manager\n';
  const out = originalAskInjectionLines({ promptContext: { rawText: 'y'.repeat(9000) + decision } }, true);
  assert.ok(out[2].includes('...[truncated]'));
  assert.ok(out[2].includes('move the tab to agent-manager'));
  assert.ok(out[2].length <= 8000 + 20);
});

test('originalAskInjectionLines: without a decision the text and the 3-line shape are unchanged', () => {
  const out = originalAskInjectionLines({ promptContext: { rawText: 'two things: A and B' } }, true);
  assert.equal(out.length, 3);
  assert.doesNotMatch(out.join('\n'), /RECORDED DECISION RULE/);
});

test('originalAskInjectionLines: a split whose steps say what they cover adds the parent lines against their steps, after the request', () => {
  const task = {
    promptContext: { rawText: 'Do the thing.' },
    planResponse: 'CRITERIA:\n- chips show\n- rows named\n',
    subTaskProposals: [{ title: 'a', rawText: 'a', covers: [1] }, { title: 'b', rawText: 'b', covers: [] }],
  };
  const out = originalAskInjectionLines(task, true);
  assert.equal(out[2], 'Do the thing.');
  assert.match(out.join('\n'), /1\. chips show -> step 1\n2\. rows named -> NOT COVERED BY ANY STEP\nCOVERAGE GAP: line 2 is covered by no step/);
  assert.equal(originalAskInjectionLines(task, false).length, 0, 'not a split proposal: nothing added');
});

test('originalAskInjectionLines: a recorded decision in the request is passed on to the coverage lines', () => {
  const task = {
    promptContext: { rawText: 'Do the thing.\n\nHUMAN DESIGN DECISION (2026-12-15): rows move to another task.' },
    planResponse: 'CRITERIA:\n- chips show\n- rows named\n',
    subTaskProposals: [{ title: 'a', rawText: 'a', covers: [1] }, { title: 'b', rawText: 'b', covers: [] }],
  };
  assert.match(originalAskInjectionLines(task, true).join('\n'), /may have moved a line out of this task: such a line is not a gap/);
});

test('coverageGuidanceOverride: null when the task has no candidateSplitProposals', () => {
  assert.equal(coverageGuidanceOverride({}), null);
  assert.equal(coverageGuidanceOverride({ adhocResolution: 'decompose', subTaskProposals: [1, 2] }), null);
});

test('coverageGuidanceOverride: the coverage-judging text when candidateSplitProposals is present', () => {
  const out = coverageGuidanceOverride({ candidateSplitProposals: [{ title: 'a' }, { title: 'b' }] });
  assert.match(out, /COVERAGE IS THE MAIN TEST/);
  assert.match(out, /deliberately no code or diff here, and that is NOT a reason to reject/);
});

test('completenessQuestionOverride: null when the task has no candidateSplitProposals', () => {
  assert.equal(completenessQuestionOverride({}), null);
});

test('completenessQuestionOverride: the split-specific question when candidateSplitProposals is present', () => {
  const out = completenessQuestionOverride({ candidateSplitProposals: [{ title: 'a' }, { title: 'b' }] });
  assert.match(out, /well-formed JSON array of sub-candidates/);
});

test('getSplitCoverageJudging/setSplitCoverageJudging: a single overridable swap point, resettable to the default', () => {
  assert.equal(getSplitCoverageJudging(), DEFAULT_SPLIT_COVERAGE_JUDGING);
  const fake = { originalAskInjectionLines: () => [], coverageGuidanceOverride: () => null, completenessQuestionOverride: () => null };
  setSplitCoverageJudging(fake);
  assert.equal(getSplitCoverageJudging(), fake);
  setSplitCoverageJudging(null);
  assert.equal(getSplitCoverageJudging(), DEFAULT_SPLIT_COVERAGE_JUDGING);
});
