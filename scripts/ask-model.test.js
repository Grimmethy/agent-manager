'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { run } = require('./ask-model.js');

// Fake settings: the model ids here are test strings, so nothing real is named.
const SETTINGS = {
  writers: {
    local: { client: 'local', model: null },
    haiku: { client: 'claude', model: 'test-haiku-model' },
    sonnet: { client: 'claude', model: 'test-sonnet-model' },
    opus: { client: 'claude', model: 'test-opus-model' },
  },
};

function fakes(localAnswer, claudeAnswer) {
  const seen = { local: [], claude: [] };
  return {
    seen,
    local: { call: async (opts) => { seen.local.push(opts); return { response: localAnswer }; } },
    claude: { call: async (opts) => { seen.claude.push(opts); return { response: claudeAnswer }; } },
  };
}

test('local writer receives the stdin prompt and prints its answer alone', async () => {
  const f = fakes('LOCAL ANSWER', 'unused');
  const out = await run(['--writer', 'local'], 'write a summary\n', { settings: SETTINGS, local: f.local, claude: f.claude });
  assert.equal(out.exitCode, 0);
  assert.equal(out.stdout, 'LOCAL ANSWER\n');
  assert.equal(out.stderr, '');
  assert.equal(f.seen.local.length, 1);
  assert.equal(f.seen.local[0].prompt, 'write a summary\n');
  assert.equal(f.seen.claude.length, 0);
});

test('haiku writer receives the prompt and the settings model, and prints the answer alone', async () => {
  const f = fakes('unused', 'CLAUDE ANSWER');
  const out = await run(['--writer', 'haiku'], 'draft it', { settings: SETTINGS, local: f.local, claude: f.claude });
  assert.equal(out.exitCode, 0);
  assert.equal(out.stdout, 'CLAUDE ANSWER\n');
  assert.equal(f.seen.claude.length, 1);
  assert.equal(f.seen.claude[0].prompt, 'draft it');
  assert.equal(f.seen.claude[0].model, 'test-haiku-model');
  assert.equal(f.seen.local.length, 0);
});

test('sonnet and opus pass their own settings model to the Claude client', async () => {
  for (const writer of ['sonnet', 'opus']) {
    const f = fakes('unused', 'ANS');
    const out = await run(['--writer', writer], 'p', { settings: SETTINGS, local: f.local, claude: f.claude });
    assert.equal(out.exitCode, 0);
    assert.equal(f.seen.claude[0].model, SETTINGS.writers[writer].model);
  }
});

test('unknown writer exits non-zero and names the allowed writers, calling no client', async () => {
  const f = fakes('x', 'y');
  const out = await run(['--writer', 'gpt'], 'p', { settings: SETTINGS, local: f.local, claude: f.claude });
  assert.equal(out.exitCode, 1);
  assert.equal(out.stdout, '');
  for (const name of ['local', 'haiku', 'sonnet', 'opus']) assert.match(out.stderr, new RegExp(name));
  assert.equal(f.seen.local.length + f.seen.claude.length, 0);
});

test('empty answer exits non-zero and no other writer is tried', async () => {
  const f = fakes('', 'unused');
  const out = await run(['--writer', 'local'], 'p', { settings: SETTINGS, local: f.local, claude: f.claude });
  assert.equal(out.exitCode, 1);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /gave no answer/);
  assert.equal(f.seen.local.length, 1);
  assert.equal(f.seen.claude.length, 0);
});

test('client throw exits non-zero', async () => {
  const settings = SETTINGS;
  const claude = { call: async () => { throw new Error('boom'); } };
  const out = await run(['--writer', 'haiku'], 'p', { settings, claude });
  assert.equal(out.exitCode, 1);
  assert.match(out.stderr, /boom/);
});

test('empty stdin exits non-zero without calling a client', async () => {
  const f = fakes('x', 'y');
  const out = await run(['--writer', 'local'], '   ', { settings: SETTINGS, local: f.local, claude: f.claude });
  assert.equal(out.exitCode, 1);
  assert.equal(f.seen.local.length, 0);
});
