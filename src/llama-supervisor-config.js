'use strict';

// llama-supervisor-config (feature lean-local-model-server, FF-3): reads and checks the supervisor config. Every machine-specific value (ports, binary,
// blob paths, context size, GPU layers, cache types) lives in the JSON file named by LLAMA_SUPERVISOR_CONFIG, outside the repo. Nothing here has a default
// for a number: a missing field stops the start with a message naming it. Example: docs/lean-local-model-server/supervisor-config.example.json.
//
// {
//   "listen": { "host": "127.0.0.1", "port": <Ollama-shaped endpoint port> },
//   "upstreamPort": <port llama-server is told to listen on, loopback only>,
//   "llamaServerBin": "<path to llama-server>",
//   "keepAlive": <optional; replaces ORNITH_KEEP_ALIVE; stored and reported only, the supervisor never unloads on a clock>,
//   "models": { "<name>": { "blobPath", "ctxSize", "gpuLayers", "mmap", "cacheTypeK", "cacheTypeV", "extraArgs"?, "batch"?, "gpu"? } }
// }

const fs = require('fs');

function need(ok, field) {
  if (!ok) throw new Error(`llama-supervisor config: ${field} is missing or invalid`);
}

const isText = (v) => typeof v === 'string' && v.length > 0;
const isPort = (v, min) => Number.isInteger(v) && v >= min && v <= 65535;

function validateModel(name, m) {
  const at = `models.${name}`;
  need(m && typeof m === 'object' && !Array.isArray(m), at);
  need(isText(m.blobPath), `${at}.blobPath`);
  need(Number.isInteger(m.ctxSize) && m.ctxSize > 0, `${at}.ctxSize`);
  need(Number.isInteger(m.gpuLayers) || isText(m.gpuLayers), `${at}.gpuLayers`);
  need(typeof m.mmap === 'boolean', `${at}.mmap`);
  need(isText(m.cacheTypeK), `${at}.cacheTypeK`);
  need(isText(m.cacheTypeV), `${at}.cacheTypeV`);
  if (m.extraArgs !== undefined) need(Array.isArray(m.extraArgs) && m.extraArgs.every((a) => typeof a === 'string'), `${at}.extraArgs`);
  if (m.batch !== undefined) need(Number.isInteger(m.batch) && m.batch > 0, `${at}.batch`);
  if (m.gpu !== undefined) need(Number.isInteger(m.gpu) || isText(m.gpu), `${at}.gpu`);
}

function validateConfig(c) {
  need(c && typeof c === 'object' && !Array.isArray(c), 'the top-level object');
  need(c.listen && typeof c.listen === 'object', 'listen');
  need(isText(c.listen.host), 'listen.host');
  need(isPort(c.listen.port, 0), 'listen.port');
  need(isPort(c.upstreamPort, 1), 'upstreamPort');
  need(isText(c.llamaServerBin), 'llamaServerBin');
  need(c.models && typeof c.models === 'object' && !Array.isArray(c.models) && Object.keys(c.models).length > 0, 'models');
  for (const [name, m] of Object.entries(c.models)) validateModel(name, m);
  if (c.keepAlive !== undefined) need(isText(c.keepAlive) || Number.isFinite(c.keepAlive), 'keepAlive');
  return c;
}

function loadConfig(file) {
  if (!file) throw new Error('llama-supervisor config: set LLAMA_SUPERVISOR_CONFIG to the path of the config file');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { throw new Error(`llama-supervisor config: cannot read ${file} (${e.code || e.message})`); }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (e) { throw new Error(`llama-supervisor config: ${file} is not valid JSON (${e.message})`); }
  return validateConfig(parsed);
}

module.exports = { validateConfig, loadConfig };
