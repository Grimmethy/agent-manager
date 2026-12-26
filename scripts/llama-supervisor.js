#!/usr/bin/env node
'use strict';

// llama-supervisor (feature lean-local-model-server, FF-3): one supervisor per host. It reads the config named by LLAMA_SUPERVISOR_CONFIG, serves the
// Ollama-shaped endpoint on config.listen, and loads NOTHING at start. A model loads only on POST /supervisor/load and unloads only on
// POST /supervisor/unload. Nothing in the repo starts this script yet (see the FF-3 section of docs/lean-local-model-server/plan.md).

const { loadConfig } = require('../src/llama-supervisor-config.js');
const { createSupervisor } = require('../src/llama-supervisor.js');
const { createServer } = require('../src/llama-supervisor-server.js');

function main(env = process.env) {
  const config = loadConfig(env.LLAMA_SUPERVISOR_CONFIG);
  const supervisor = createSupervisor({ config });
  const server = createServer({ supervisor, config });
  server.listen(config.listen.port, config.listen.host, () => {
    const a = server.address();
    process.stdout.write(`[llama-supervisor] listening on http://${a.address}:${a.port}; models: ${Object.keys(config.models).join(', ')}; nothing loaded\n`);
  });
  // Stopping the supervisor stops its llama-server child first.
  const stop = (signal) => {
    process.stdout.write(`[llama-supervisor] ${signal}: unloading and stopping\n`);
    server.close();
    supervisor.unload().then(() => process.exit(0), () => process.exit(1));
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
  return { config, supervisor, server };
}

module.exports = { main };

if (require.main === module) {
  try { main(); } catch (e) {
    process.stderr.write(`[llama-supervisor] ${e.message}\n`);
    process.exit(1);
  }
}
