'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Isolate any environment-derived state to a throwaway directory.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-policy-home-'));

const {
  GROUNDING_STRATEGIES,
  nextGroundingStrategy,
  advanceForRequeue,
  runWithGroundingFallback,
  classifyEmptyImplement,
  stripUnsupportedCitations,
} = require('../src/grounding-policy.js');

test('strategy ids are ordered as-given, widened, directory-listing', () => {
  assert.deepEqual([...GROUNDING_STRATEGIES], ['as-given', 'widened', 'directory-listing']);
});

test('nextGroundingStrategy walks the order and returns null when exhausted', () => {
  assert.equal(nextGroundingStrategy('as-given'), 'widened');
  assert.equal(nextGroundingStrategy('widened'), 'directory-listing');
  assert.equal(nextGroundingStrategy('directory-listing'), null);
});

test('nextGroundingStrategy throws on an unknown id', () => {
  assert.throws(() => nextGroundingStrategy('no-such-strategy'), /unknown grounding strategy/);
  assert.throws(() => nextGroundingStrategy(undefined), /unknown grounding strategy/);
});

test('zero-hit fallback loops to the strategy that finds hits and records it', () => {
  const calls = [];
  const search = (id) => {
    calls.push(id);
    return id === 'directory-listing' ? ['src/a.js'] : [];
  };
  const result = runWithGroundingFallback(search, { id: 't1' });
  assert.deepEqual(calls, ['as-given', 'widened', 'directory-listing']);
  assert.deepEqual(result, {
    hits: ['src/a.js'],
    groundingStrategy: 'directory-listing',
    groundingHitCount: 1,
  });
});

test('zero-hit fallback across all strategies records a zero-hit outcome', () => {
  const result = runWithGroundingFallback(() => [], { id: 't2' });
  assert.deepEqual(result, {
    hits: [],
    groundingStrategy: 'directory-listing',
    groundingHitCount: 0,
  });
});

test('fallback stops at the first strategy that returns hits', () => {
  let count = 0;
  const result = runWithGroundingFallback(() => { count += 1; return ['src/b.js']; }, {});
  assert.equal(count, 1);
  assert.equal(result.groundingStrategy, 'as-given');
  assert.equal(result.groundingHitCount, 1);
});

test('empty implement with zero-hit grounding is classified grounding-exhausted: review', () => {
  assert.equal(
    classifyEmptyImplement({ implementResponse: '', groundingHitCount: 0 }),
    'grounding-exhausted: review',
  );
  assert.equal(
    classifyEmptyImplement({ implementResponse: '   \n', groundingHitCount: 0 }),
    'grounding-exhausted: review',
  );
});

test('non-empty implement or grounded search is not classified', () => {
  assert.equal(classifyEmptyImplement({ implementResponse: 'diff --git', groundingHitCount: 0 }), null);
  assert.equal(classifyEmptyImplement({ implementResponse: '', groundingHitCount: 3 }), null);
});

test('requeue advance gives a different groundingStrategy on the second attempt', () => {
  const first = advanceForRequeue({ lastGroundingEmpty: true, groundingStrategy: 'as-given' });
  assert.equal(first.groundingStrategy, 'widened');
  const second = advanceForRequeue({ ...first, lastGroundingEmpty: true });
  assert.equal(second.groundingStrategy, 'directory-listing');
  assert.notEqual(second.groundingStrategy, first.groundingStrategy);
});

test('requeue advance uses the first strategy when none is set', () => {
  const out = advanceForRequeue({ lastGroundingEmpty: true });
  assert.equal(out.groundingStrategy, 'as-given');
});

test('requeue advance leaves the task alone when grounding was not empty', () => {
  const task = { lastGroundingEmpty: false, groundingStrategy: 'as-given' };
  assert.equal(advanceForRequeue(task).groundingStrategy, 'as-given');
});

test('citation to a path absent from the search is removed and recorded', () => {
  const draft = 'See src/gone.js. Also src/kept.js:10 is fine.';
  const { draft: out, removedPaths } = stripUnsupportedCitations(draft, ['src/kept.js']);
  assert.deepEqual(removedPaths, ['src/gone.js']);
  assert.ok(!out.includes('src/gone.js'));
  assert.ok(out.includes('src/kept.js:10'));
});
