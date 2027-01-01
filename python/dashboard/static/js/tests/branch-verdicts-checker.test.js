'use strict';

// Node test for branch-verdicts.js: the checker-ahead line on the branch card.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { branchCheckerAheadText, branchVerdictBadgeHtml } = require('../branch-verdicts.js');

describe('branchCheckerAheadText', () => {
  it('shows "waiting for the checker, 3 ahead" for checkerAhead 3', () => {
    const text = branchCheckerAheadText({ checkerAhead: 3 });
    assert.equal(text, 'waiting for the checker, 3 ahead');
  });

  it('shows "next for the checker" for checkerAhead 0', () => {
    const text = branchCheckerAheadText({ checkerAhead: 0 });
    assert.equal(text, 'next for the checker');
  });

  it('shows nothing when the number is absent', () => {
    const text = branchCheckerAheadText({});
    assert.equal(text, '');
  });

  it('shows nothing for null', () => {
    const text = branchCheckerAheadText({ checkerAhead: null });
    assert.equal(text, '');
  });

  it('shows nothing for non-integer', () => {
    const text = branchCheckerAheadText({ checkerAhead: 1.5 });
    assert.equal(text, '');
  });
});

describe('branchVerdictBadgeHtml with checkerAhead', () => {
  it('includes the checker line on a merge card', () => {
    const html = branchVerdictBadgeHtml({ verdict: 'merge', checkerAhead: 3, reasons: [] });
    assert.ok(html.includes('waiting for the checker, 3 ahead'), html);
  });

  it('includes the checker line on an unverified card', () => {
    const html = branchVerdictBadgeHtml({ stale: true, checkerAhead: 0, reasons: [] });
    assert.ok(html.includes('next for the checker'), html);
  });

  it('omits the checker line when absent', () => {
    const html = branchVerdictBadgeHtml({ verdict: 'merge', reasons: [] });
    assert.ok(!html.includes('checker'), html);
  });
});
