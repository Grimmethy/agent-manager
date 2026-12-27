'use strict';

// llama-supervisor (feature lean-local-model-server, FF-3): starts llama-server for ONE named model with the explicit flags of the supervisor config, and
// holds it until it is told to unload. A model loads or unloads only through load() and unload() (the /supervisor/load and /supervisor/unload calls,
// made by Forge mode, the GPU broker or the dashboard). Nothing here acts on a clock, on idle, or on a field of a generation request.
//
// Triggers, not polls: readiness is llama-server's own "server is listening on" log line, the end is the child's exit event. A child that dies is
// reported as `failed` with the reason and is never restarted, because a restart would be a load nobody asked for.
//
// States: idle | loading | loaded | unloading | failed, each with model, since (ISO time) and reason.

const { llamaSpec } = require('./llama-spec.js');

function supervisorError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

// The llama-server command for one configured model. Every value comes from the config.
function modelSpec(config, name) {
  const m = config.models[name];
  const extra = [
    '--n-gpu-layers', String(m.gpuLayers),
    ...(m.mmap ? [] : ['--no-mmap']),
    '--cache-type-k', m.cacheTypeK,
    '--cache-type-v', m.cacheTypeV,
    ...(m.extraArgs || []),
  ];
  return llamaSpec({ bin: config.llamaServerBin, port: config.upstreamPort, blob: m.blobPath, gpu: m.gpu, ctx: m.ctxSize, batch: m.batch, extra });
}

function createSupervisor({ config, spawn = require('child_process').spawn, now = () => new Date() } = {}) {
  if (!config || !config.models) throw new Error('createSupervisor needs a checked config (src/llama-supervisor-config.js)');
  let current = { state: 'idle', model: null, since: now().toISOString(), reason: 'started; nothing is loaded until /supervisor/load' };
  let child = null;
  let loading = null;
  let unloading = null;

  const set = (state, model, reason) => { current = { state, model, since: now().toISOString(), reason }; };
  const status = () => ({
    ...current,
    pid: child && child.pid !== undefined ? child.pid : null,
    keepAlive: config.keepAlive === undefined ? null : config.keepAlive,
  });

  // The child is gone (exit, or it could not start). Only the current child counts.
  function ended(c, reason) {
    if (child !== c) return;
    child = null;
    if (current.state === 'unloading') {
      set('idle', null, 'unloaded on request');
      const u = unloading;
      unloading = null;
      if (u) u.resolve(status());
      return;
    }
    set('failed', current.model, reason);
    const l = loading;
    loading = null;
    if (l) l.reject(supervisorError('failed', reason));
  }

  function start(name) {
    const spec = modelSpec(config, name);
    const l = deferred();
    loading = l;
    set('loading', name, 'load requested');
    let c;
    try {
      c = spawn(spec.cmd, spec.args, { env: { ...process.env, ...spec.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      loading = null;
      set('failed', name, `could not start llama-server: ${e.message}`);
      l.reject(supervisorError('failed', current.reason));
      return l.promise;
    }
    child = c;
    let tail = '';
    const lastLine = () => tail.trim().split('\n').pop() || '';
    const onData = (d) => {
      tail = (tail + d).slice(-8192);
      if (child !== c || loading !== l || current.state !== 'loading') return;
      if (!spec.ready.test(tail)) return;
      set('loaded', name, 'llama-server reported it is listening');
      loading = null;
      l.resolve(status());
    };
    if (c.stdout) c.stdout.on('data', onData);
    if (c.stderr) c.stderr.on('data', onData);
    c.on('error', (e) => ended(c, `could not start llama-server: ${e.message}`));
    c.on('exit', (code, signal) => {
      const last = lastLine();
      ended(c, `llama-server ended (${signal || `exit ${code}`})${last ? `: ${last}` : ''}`);
    });
    return l.promise;
  }

  // Load one named model. Same model loaded: resolves at once; same model loading: the same pending promise. Another model loaded or loading:
  // rejects with code 'conflict' and touches nothing -- the caller unloads first, explicitly.
  function load(name) {
    if (!Object.prototype.hasOwnProperty.call(config.models, name)) {
      return Promise.reject(supervisorError('unknown_model', `no model "${name}" in the supervisor config (known: ${Object.keys(config.models).join(', ')})`));
    }
    if (current.state === 'loaded' && current.model === name) return Promise.resolve(status());
    if (current.state === 'loading' && current.model === name) return loading.promise;
    if (current.state === 'loading' || current.state === 'loaded' || current.state === 'unloading') {
      return Promise.reject(supervisorError('conflict', `${current.model} is ${current.state}; unload it before loading ${name}`));
    }
    return start(name);
  }

  // Stop llama-server; resolves on the child's exit event. A pending load is rejected with code 'unloaded'. From idle it changes nothing; from failed
  // it clears the failure back to idle.
  function unload() {
    if (current.state === 'unloading' && unloading) return unloading.promise;
    if (!child) {
      if (current.state === 'failed') set('idle', null, `cleared on request after: ${current.reason}`);
      return Promise.resolve(status());
    }
    const pending = loading;
    loading = null;
    set('unloading', current.model, 'unload requested');
    unloading = deferred();
    const done = unloading.promise;
    if (pending) pending.reject(supervisorError('unloaded', 'unload requested before the model finished loading'));
    child.kill('SIGTERM');
    return done;
  }

  return { load, unload, status, modelSpec: (name) => modelSpec(config, name) };
}

module.exports = { createSupervisor, modelSpec, supervisorError };
