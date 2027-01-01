'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolveGrounding } = require('./grounding-resolver.js');

function assertGroundingError(fn) {
  assert.throws(fn, (err) => err.name === 'GroundingResolverError');
}

test('adhoc task with empty rawText falls back to task.prompt', () => {
  for (const rawText of [undefined, null, '']) {
    const out = resolveGrounding({
      kind: 'adhoc',
      promptContext: { rawText },
      prompt: 'the ask',
    });
    assert.deepEqual(out, { source: 'promptContext.rawText', content: 'the ask' });
  }
});

test('adhoc task with empty rawText falls back to task.spec when prompt is empty', () => {
  const out = resolveGrounding({
    domain: 'adhoc',
    promptContext: { rawText: '' },
    prompt: '',
    spec: 'the spec',
  });
  assert.deepEqual(out, { source: 'promptContext.rawText', content: 'the spec' });
});

test('non-adhoc task with empty rawText still throws', () => {
  assertGroundingError(() =>
    resolveGrounding({ kind: 'friction', domain: 'x', promptContext: { rawText: '' }, prompt: 'the ask' }),
  );
});

test('adhoc task with empty rawText and no prompt or spec still throws', () => {
  assertGroundingError(() =>
    resolveGrounding({ kind: 'adhoc', promptContext: { rawText: '' }, prompt: '', spec: '' }),
  );
});

test('non-string rawText still throws', () => {
  assertGroundingError(() =>
    resolveGrounding({ kind: 'adhoc', promptContext: { rawText: 42 }, prompt: 'the ask' }),
  );
});

test('non-empty rawText is returned unchanged', () => {
  const out = resolveGrounding({ kind: 'adhoc', promptContext: { rawText: 'own ask' }, prompt: 'other' });
  assert.deepEqual(out, { source: 'promptContext.rawText', content: 'own ask' });
});
