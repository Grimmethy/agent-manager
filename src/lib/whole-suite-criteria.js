'use strict';

// A builder draft cannot run the whole test suite (run_bash refuses it; it holds the shared lock and load for
// 25-50 minutes, and review and the merge checker run it). A plan criterion that requires the whole suite to pass
// is therefore unsatisfiable from the sandbox. When the task's own text does not ask for the whole suite, such a
// criterion is swapped for COVERING_TESTS_CRITERION, which the builder can meet by running the covering test files.

// Prompt text: the rule a plan must follow about whole-suite criteria.
const WHOLE_SUITE_RULE = [
  'Do not write acceptance criteria that require the whole or full test suite to pass, unless the task itself asks',
  'for the whole suite: the builder cannot run it from the sandbox. Name the test files that cover the changed files instead.',
].join(' ');

const COVERING_TESTS_CRITERION = 'The test files that cover the changed files pass, with no failure that a clean checkout does not have';

// Phrases that make a criterion a whole-suite criterion.
const WHOLE_SUITE_PHRASE_RE = /\b(?:(?:full|whole|entire)\s+(?:existing\s+)?(?:test\s+)?suite|npm test|node --test|unittest discover)\b/i;

// A criterion that names a test file is never whole-suite.
const NAMED_TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?\b|(?:^|[\s\/"'`])test_[^\s\/*]*\.py\b/;

function isWholeSuiteCriterion(criterion) {
  const text = String(criterion);
  return WHOLE_SUITE_PHRASE_RE.test(text) && !NAMED_TEST_FILE_RE.test(text);
}

// criteria: string[]. asksWholeSuite: boolean (true when the task's own text asks for the whole suite).
// Returns { criteria, replaced }: replaced lists { old, new } for every whole-suite criterion swapped out.
// Returns the input unchanged when criteria is not an array or asksWholeSuite is not a boolean, and when the
// task asks for the whole suite. Named-test-file criteria are never touched.
function replaceWholeSuiteCriteria(criteria, asksWholeSuite) {
  if (!Array.isArray(criteria) || typeof asksWholeSuite !== 'boolean') {
    return { criteria, replaced: [] };
  }
  if (asksWholeSuite) return { criteria, replaced: [] };
  const replaced = [];
  const out = criteria.map((c) => {
    if (!isWholeSuiteCriterion(c)) return c;
    replaced.push({ old: c, new: COVERING_TESTS_CRITERION });
    return COVERING_TESTS_CRITERION;
  });
  return { criteria: out, replaced };
}

module.exports = {
  WHOLE_SUITE_RULE,
  COVERING_TESTS_CRITERION,
  replaceWholeSuiteCriteria,
};
