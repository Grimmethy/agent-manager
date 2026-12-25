'use strict';

// llama-spec: the explicit llama-server command line for one model blob. Shared by scripts/measure-llama-server.js (FF-1) and src/llama-supervisor.js
// (FF-3) of feature lean-local-model-server, so both start llama-server the same way. Every value is an argument: no paths, model names or numbers here.

const gpuEnv = (gpu) => (gpu === undefined ? {} : { CUDA_VISIBLE_DEVICES: String(gpu) });

function llamaSpec({ bin, port, blob, gpu, ctx, batch, extra }) {
  return {
    cmd: bin, port,
    // Not just "server is listening": llama-server also logs "HTTP server is listening, hostname ..." BEFORE it loads the model.
    ready: /server is listening on /i,
    args: ['-m', blob, '--host', '127.0.0.1', '--port', String(port), '--ctx-size', String(ctx), '--parallel', '1',
      ...(batch ? ['--batch-size', String(batch), '--ubatch-size', String(batch)] : []), '--jinja', ...extra],
    env: gpuEnv(gpu),
  };
}

module.exports = { llamaSpec, gpuEnv };
