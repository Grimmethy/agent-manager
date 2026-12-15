'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { planNeedsP2, ensureP2Line } = require('./p2-plan-line.js');
const { parsePrinciplesSection, enforcePrinciples } = require('./plan-principles.js');
const { hasNewNonRustModule } = require('./review-principles.js');

const LOADED = [{ id: 'P-2', title: 'No new non-Rust modules', planQuestion: 'why this language' }];

// Stub planner output: a plan that creates a JavaScript module but leaves P-2 out.
const STUB_PLAN = [
  '## Goal', 'Add a helper module.', '',
  '## Steps', '1. create src/new-module.js with the helper.', '',
  '## Principles', 'not applicable: P-1', '',
  'CRITERIA:', '- node --test passes.',
].join('\n');

test('a plan that creates a new .js module gets one P-2 line naming JavaScript', () => {
  assert.equal(planNeedsP2(STUB_PLAN), true);
  const corrected = ensureP2Line(STUB_PLAN, LOADED);
  const p2 = parsePrinciplesSection(corrected, ['P-2']).principles.find((p) => p.id === 'P-2');
  assert.ok(p2, 'Principles section should now answer P-2');
  assert.match(p2.answer, /JavaScript/);
  assert.match(p2.answer, /scorer are JavaScript/);
  assert.equal((corrected.match(/^P-2:/gm) || []).length, 1);
});

test('the correction runs once: a second pass changes nothing', () => {
  const once = ensureP2Line(STUB_PLAN, LOADED);
  assert.equal(ensureP2Line(once, LOADED), once);
});

test('a plan that already answers P-2 is unchanged', () => {
  const planned = STUB_PLAN.replace('not applicable: P-1', 'P-2: JavaScript, the repo is JavaScript.\nnot applicable: P-1');
  assert.equal(ensureP2Line(planned, LOADED), planned);
});

test('a Rust-only or test-only plan gets no P-2 line', () => {
  const rust = STUB_PLAN.replace('src/new-module.js', 'src/new_module.rs');
  const testOnly = STUB_PLAN.replace('src/new-module.js', 'src/new-module.test.js');
  assert.equal(planNeedsP2(rust), false);
  assert.equal(planNeedsP2(testOnly), false);
  assert.equal(ensureP2Line(rust, LOADED), rust);
  assert.equal(ensureP2Line(testOnly, LOADED), testOnly);
});

test('the plan gate passes on the corrected plan without a send-back', async () => {
  const corrected = ensureP2Line(STUB_PLAN, LOADED);
  let replans = 0;
  const result = await enforcePrinciples({ id: 't' }, {
    loaded: { principles: LOADED },
    planText: corrected,
    replan: async () => { replans += 1; return null; },
    appendHistoryEvent: () => {},
  });
  assert.equal(result.needsClarification, false);
  assert.equal(replans, 0);
});

test('the review rule still counts a new .js module and not a test file', () => {
  assert.equal(hasNewNonRustModule('', ['src/new-module.js']), true);
  assert.equal(hasNewNonRustModule('', ['src/new-module.test.js']), false);
});
