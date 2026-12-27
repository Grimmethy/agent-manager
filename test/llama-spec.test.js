'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { llamaSpec } = require('../src/llama-spec.js');
const M = require('../scripts/measure-llama-server.js');

const input = { bin: '/nonexistent/llama-server', port: 4321, blob: '/nonexistent/blob', gpu: 1, ctx: 8192, batch: 512, extra: ['--flash-attn'] };

test('llamaSpec builds the same explicit argv it built inside the measurement script', () => {
  const s = llamaSpec(input);
  assert.strictEqual(s.cmd, '/nonexistent/llama-server');
  assert.strictEqual(s.port, 4321);
  assert.deepStrictEqual(s.args, ['-m', '/nonexistent/blob', '--host', '127.0.0.1', '--port', '4321', '--ctx-size', '8192', '--parallel', '1',
    '--batch-size', '512', '--ubatch-size', '512', '--jinja', '--flash-attn']);
  assert.deepStrictEqual(s.env, { CUDA_VISIBLE_DEVICES: '1' });
  assert.ok(s.ready.test('main: server is listening on http://127.0.0.1:4321'));
  assert.ok(!s.ready.test('HTTP server is listening, hostname 127.0.0.1'));
});

test('without batch or gpu no batch flags and no GPU env', () => {
  const s = llamaSpec({ ...input, gpu: undefined, batch: undefined, extra: [] });
  assert.ok(!s.args.includes('--batch-size'));
  assert.deepStrictEqual(s.env, {});
});

test('the measurement script re-exports the shared builder, not its own copy', () => {
  assert.strictEqual(M.llamaSpec, llamaSpec);
});
