'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { estimateApiCostUsd, estimateApiCostDetail } = require('./anthropic-pricing.js');

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `expected ${expected}, got ${actual}`);
}

function withDefaultModel(value, fn) {
  const saved = process.env.CLAUDE_MODEL;
  if (value === undefined) delete process.env.CLAUDE_MODEL;
  else process.env.CLAUDE_MODEL = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_MODEL;
    else process.env.CLAUDE_MODEL = saved;
  }
}

test('Haiku 5.5 prompt of 90,000 tokens is priced at 0.10 per million input', () => {
  near(estimateApiCostUsd({ promptTokens: 90000, model: 'claude-haiku-5-5' }), 0.009);
  near(estimateApiCostUsd({ promptTokens: 90000, completionTokens: 1_000_000, model: 'claude-haiku-5-5' }), 0.509);
});

test('Haiku 5.5 prompt of exactly 100,000 tokens stays on the small-prompt rate', () => {
  near(estimateApiCostUsd({ promptTokens: 100000, model: 'claude-haiku-5-5' }), 0.01);
});

test('Haiku 5.5 prompt of 110,000 tokens is priced at 0.50 per million input, output at 2.50', () => {
  near(estimateApiCostUsd({ promptTokens: 110000, model: 'claude-haiku-5-5' }), 0.055);
  near(estimateApiCostUsd({ promptTokens: 110000, completionTokens: 1_000_000, model: 'claude-haiku-5-5' }), 2.555);
});

test('Sonnet stays at 2 input and 10 output per million', () => {
  near(estimateApiCostUsd({ promptTokens: 1_000_000, model: 'claude-sonnet-4-5' }), 2);
  near(estimateApiCostUsd({ promptTokens: 1_000_000, completionTokens: 1_000_000, model: 'claude-sonnet-4-5' }), 12);
});

test('Opus is priced at 4 input and 20 output per million', () => {
  near(estimateApiCostUsd({ promptTokens: 1_000_000, model: 'claude-opus-5' }), 4);
  near(estimateApiCostUsd({ promptTokens: 0, completionTokens: 1_000_000, model: 'claude-opus-5' }), 20);
});

test('cache reads are priced at 0.1x the input rate', () => {
  near(estimateApiCostUsd({ cacheReadTokens: 1_000_000, model: 'claude-sonnet-4-5' }), 0.2);
  near(estimateApiCostUsd({ cacheReadTokens: 50_000, model: 'claude-haiku-5-5' }), 0.0005);
  near(estimateApiCostUsd({ cacheReadTokens: 1_000_000, model: 'claude-haiku-5-5' }), 0.05);
});

test('cache writes are priced at 1.25x the input rate', () => {
  near(estimateApiCostUsd({ cacheWriteTokens: 1_000_000, model: 'claude-sonnet-4-5' }), 2.5);
});

test('zero or missing tokens return 0', () => {
  assert.equal(estimateApiCostUsd({}), 0);
  assert.equal(estimateApiCostUsd({ promptTokens: 0, completionTokens: 0, model: 'claude-opus-5' }), 0);
});

test('unknown model name uses the default model price and is marked guessed', () => {
  withDefaultModel(undefined, () => {
    const detail = estimateApiCostDetail({ promptTokens: 1_000_000, model: 'gpt-something' });
    near(detail.usd, 2);
    assert.equal(detail.guessed, true);
  });
  withDefaultModel('opus', () => {
    const detail = estimateApiCostDetail({ promptTokens: 1_000_000, model: 'gpt-something' });
    near(detail.usd, 4);
    assert.equal(detail.guessed, true);
  });
});

test('a recognized model name is not marked guessed', () => {
  const detail = estimateApiCostDetail({ promptTokens: 1_000_000, model: 'claude-haiku-5-5' });
  assert.equal(detail.guessed, false);
});

test('cache reads on Opus 5.6 and Sonnet 5.6 are priced at 0.05x the input rate', () => {
  near(estimateApiCostUsd({ cacheReadTokens: 1_000_000, model: 'claude-opus-5-6' }), 0.2);
  near(estimateApiCostUsd({ cacheReadTokens: 1_000_000, model: 'claude-sonnet-5-6' }), 0.1);
});

test('cache reads on Fable 5.2 are priced at 0.025x the input rate', () => {
  near(estimateApiCostUsd({ cacheReadTokens: 1_000_000, model: 'claude-fable-5-2' }), 0.2);
});

test('Fable 5.2 is priced at 8 input and 40 output per million', () => {
  near(estimateApiCostUsd({ promptTokens: 1_000_000, model: 'claude-fable-5-2' }), 8);
  near(estimateApiCostUsd({ completionTokens: 1_000_000, model: 'claude-fable-5-2' }), 40);
});

test('Haiku 4.5 cache reads use the haiku table at 0.1x (4.5 itself is not verified)', () => {
  near(estimateApiCostUsd({ cacheReadTokens: 1_000_000, model: 'claude-haiku-4-5' }), 0.05);
});

test('Opus 5.0 is priced at 5 input and 25 output per million', () => {
  near(estimateApiCostUsd({ promptTokens: 1_000_000, model: 'claude-opus-5-0' }), 5);
  near(estimateApiCostUsd({ completionTokens: 1_000_000, model: 'claude-opus-5-0' }), 25);
});
