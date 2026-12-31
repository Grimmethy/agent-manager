'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { buildWriteAgenticPrompt } = require('./local-agentic-write-draft.js');
const { checkGroundedValues } = require('./fact-checker.js');

const prompt = (extra) => buildWriteAgenticPrompt({ id: 't', title: 'Add a flag', domain: 'adhoc', promptContext: { rawText: 'Add a flag to src/a.js.' }, ...extra });
const RULE = /do not make up upper-case names with underscores as labels for exit codes, test runs or results/;

test('the builder is told once not to coin upper-case labels in its report, right after the summary line', () => {
  for (const extra of [{}, { acceptanceCriteria: ['the flag works'] }]) {
    const lines = prompt(extra).split('\n');
    const at = lines.findIndex((l) => RULE.test(l));
    assert.ok(at > 0);
    assert.match(lines[at - 1], /^If RESOLUTION: implemented -- /);
    assert.equal(lines.filter((l) => RULE.test(l)).length, 1);
    assert.doesNotMatch(lines[at], /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/, 'the rule itself names no such label');
  }
});

test('the wording the rule asks for passes the check that refuses a coined label', () => {
  const source = 'Add a flag to src/a.js.';
  const flagged = (text) => checkGroundedValues(text, source).filter((f) => f.type === 'ungrounded-field').map((f) => f.citedValue);
  assert.deepEqual(flagged('The run gave GREP_FIRST_RUN and passed.'), ['GREP_FIRST_RUN']);
  assert.deepEqual(flagged('The run gave exit code 0, 12 tests passed.'), []);
});
