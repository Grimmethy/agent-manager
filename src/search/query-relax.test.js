'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { relaxQuery } = require('./query-relax.js');

const EXAMPLE = 'self-hosted CRM open source contact management API';

test('the original query is always the first element', () => {
  assert.equal(relaxQuery(EXAMPLE)[0], EXAMPLE);
  assert.equal(relaxQuery('single')[0], 'single');
});

test('the spec example yields self-hosted crm', () => {
  const out = relaxQuery(EXAMPLE);
  assert.equal(out[0], EXAMPLE);
  assert.ok(out.includes('self-hosted crm'), JSON.stringify(out));
});

test('stopwords and generic terms are dropped from candidates', () => {
  const out = relaxQuery('open source API for our team management tool');
  const banned = ['open', 'source', 'api', 'our', 'management', 'for', 'tool'];
  for (const cand of out.slice(1)) {
    const words = cand.split(' ');
    for (const w of banned) assert.ok(!words.includes(w), `${w} found in ${cand}`);
  }
});

test('default maxWords caps the candidate at 3 words', () => {
  assert.deepEqual(relaxQuery('alpha beta gamma delta epsilon'), ['alpha beta gamma delta epsilon', 'alpha beta gamma']);
});

test('an explicit maxWords caps the candidate at that size', () => {
  assert.deepEqual(relaxQuery('alpha beta gamma delta', 2), ['alpha beta gamma delta', 'alpha beta']);
});

test('no candidate exceeds maxWords', () => {
  const inputs = [EXAMPLE, 'one two three four five six', 'self-hosted crm contact app platform sync'];
  for (const q of inputs) {
    for (const max of [1, 2, 3]) {
      for (const cand of relaxQuery(q, max).slice(1)) {
        assert.ok(cand.split(' ').length <= max, `${cand} exceeds ${max}`);
      }
    }
  }
});

test('stopword-only input returns just the original query', () => {
  assert.deepEqual(relaxQuery('the of a'), ['the of a']);
});

test('output is deterministic', () => {
  assert.deepEqual(relaxQuery(EXAMPLE), relaxQuery(EXAMPLE));
});

test('non-string query throws TypeError', () => {
  assert.throws(() => relaxQuery(42), TypeError);
});

test('invalid maxWords throws RangeError', () => {
  assert.throws(() => relaxQuery('alpha beta', 0), RangeError);
  assert.throws(() => relaxQuery('alpha beta', 1.5), RangeError);
});
