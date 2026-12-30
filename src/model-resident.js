'use strict';
// Residency gate (owner decision 2026-11-06, disk-I/O pass). A cold load of the 21 GB local model takes ~2m20s-2m30s on this box while it saturates
// the SSD, and callers' request timeouts (gpu-capacity.js MIN_TIMEOUT_MS was 150 s then) fired mid-load: Ollama threw the half-loaded model away ("Load
// failed ... context canceled", HTTP 499) and the next request started the 21 GB read again, 29 times in 3 hours. The rule here: never send work
// to a model that is not resident. ensureResident() asks GET /api/ps; if the model is not there at the wanted context it takes ONE cross-process
// warm-up lock (single-flight-lock.js, key 'model-warmup'), sends a one-token warm-up whose client timeout is the load timeout (30 min, the same
// as the server's OLLAMA_LOAD_TIMEOUT), and releases. Every other process waits on the lock, then finds the model resident and skips. The caller's
// own request timeout therefore only ever covers real work, never a load. It never unloads anything. Any trouble degrades to the old behaviour
// (send the request anyway), except a load the arbiter refuses or the kernel killed: that throws ModelUnavailableError (see below).
const sfl = require('./single-flight-lock.js');
const { postJson, isServerKilled, OLLAMA_ERROR_CODES } = require('./ollama-http.js');
const gpuArbiter = require('./gpu-arbiter.js');

// Load gate + kill hold (2026-12-21, after the 2026-12-17 OOM-kill restart loop on wok). Before a load starts, the GPU arbiter
// (src/gpu-arbiter.js checkLoadFits) is asked whether the model fits in free memory and whether an earlier load of it was OOM-killed
// at this much free memory. A refusal, or a warm-up the kernel killed, throws ModelUnavailableError (code 'model-unavailable', a plain
// reason) instead of "sending the request anyway": that request would only start the same doomed load again. The kill is recorded in
// the arbiter (recordLoadKill), so every later caller is refused by the gate: one load per kill, not one per caller. Optional load
// size: AGENT_MANAGER_MODEL_LOAD_MB (the measured peak of the load, from config; unset = only the kill hold gates).
class ModelUnavailableError extends Error {
  constructor(reason) {
    super(`model unavailable: ${reason}`);
    this.name = 'ModelUnavailableError';
    this.code = 'model-unavailable';
    this.reason = reason;
  }
}
function configuredLoadMb() {
  const n = Number(process.env.AGENT_MANAGER_MODEL_LOAD_MB);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
const { usageHeaders } = require('./usage-headers.js');
const { NEVER_EXPIRE } = require('./keep-alive.js');

const WARM_LOCK_KEY = 'model-warmup';
const WARM_REQUEST_TIMEOUT_MS = 30 * 60 * 1000; // = OLLAMA_LOAD_TIMEOUT=30m in the ollama systemd override
const PS_TIMEOUT_MS = 5000;
const RESIDENT_CACHE_MS = 30 * 1000; // a positive answer is trusted this long so a burst of calls costs one /api/ps, not one each
const cache = new Map(); // `${url}|${model}|${numCtx}` -> expiresAt (ms)

// Returns the array of loaded models from GET /api/ps, or null when Ollama cannot be asked.
async function readPs(url, fetchFn = globalThis.fetch) {
  try {
    const res = await fetchFn(`${String(url).replace(/\/$/, '')}/api/ps`, { signal: AbortSignal.timeout(PS_TIMEOUT_MS) });
    if (!res || !res.ok) return null;
    const body = await res.json();
    return Array.isArray(body.models) ? body.models : [];
  } catch {
    return null;
  }
}

// True when `model` is loaded and (if /api/ps reports a context length) at the wanted numCtx: a different context is a different runner.
function isResident(models, model, numCtx) {
  return models.some((m) => (m.name === model || m.model === model) && (!numCtx || !m.context_length || m.context_length === numCtx));
}

async function ensureResident({ url, model, numCtx, instancesDir, fetchFn, post = postJson, withLock = sfl.withLock, now = Date.now, log = console.error,
  readMem = undefined, requiredMb = configuredLoadMb(), arbiter = gpuArbiter }) {
  if (!instancesDir || !model || !url) return { skipped: 'not-configured' };
  if (/^claude[-:]/i.test(model)) return { skipped: 'cloud-model' };   // nothing to load: a warm-up would only spend a request and queue every lane on one lock
  const key = `${url}|${model}|${numCtx || ''}`;
  if ((cache.get(key) || 0) > now()) return { resident: true, waitedMs: 0, cached: true };
  const first = await readPs(url, fetchFn);
  if (first === null) return { skipped: 'ps-unreachable' };
  if (isResident(first, model, numCtx)) { cache.set(key, now() + RESIDENT_CACHE_MS); return { resident: true, waitedMs: 0 }; }
  const t0 = now();
  try {
    await withLock(instancesDir, async () => {
      const again = await readPs(url, fetchFn); // another process may have finished the load while this one waited for the lock
      if (again && isResident(again, model, numCtx)) return;
      const gate = arbiter.checkLoadFits({ instancesDir, model, requiredMb, ...(readMem ? { readMem } : {}) });
      if (!gate.ok) throw new ModelUnavailableError(gate.reason);
      try {
        await post(`${String(url).replace(/\/$/, '')}/api/generate`, {
          model, prompt: 'hi', stream: false, keep_alive: NEVER_EXPIRE, options: { num_ctx: numCtx, num_predict: 1 },
        }, WARM_REQUEST_TIMEOUT_MS, usageHeaders({ consumer: 'loop:model-resident' }), { deadlineMs: WARM_REQUEST_TIMEOUT_MS });
      } catch (e) {
        // Killed under the load: ollama said so (HTTP 500 '... signal: killed'), or the connection hung up and the server no longer answers.
        // The warm-up ran out of its own 30-minute client deadline, so the load did not finish for this client. Throw before any caller request
        // is sent: the server does not cancel a queued request whose client has gone, and that request would unload the working model later.
        if (e && e.code === OLLAMA_ERROR_CODES.TIMEOUT) throw new ModelUnavailableError(`warm-up of ${model} timed out after ${WARM_REQUEST_TIMEOUT_MS / 60000} min; the model did not load`);
        let killed = isServerKilled(e);
        if (!killed && /socket hang up|ECONNRESET/i.test(String(e.message || ''))) killed = (await readPs(url, fetchFn)) === null;
        if (!killed) throw e;
        const rec = arbiter.recordLoadKill({ instancesDir, model, memAvailableMb: gate.availableMb, at: new Date(now()).toISOString(), detail: e.message });
        throw new ModelUnavailableError(`${rec.reason}; further loads are held until more memory is free (kills: ${rec.killCount})`);
      }
      arbiter.recordLoadSuccess({ instancesDir, model, at: new Date(now()).toISOString() });
    }, WARM_LOCK_KEY, { skipPriorityBackoff: true });
  } catch (e) {
    if (e && e.code === 'model-unavailable') {
      log(`[model-resident] ${e.message}; the request is not sent`);
      throw e;
    }
    log(`[model-resident] warm-up of ${model} did not complete (${e.message}); sending the request anyway`);
    return { resident: false, waitedMs: now() - t0, error: e.message };
  }
  cache.set(key, now() + RESIDENT_CACHE_MS);
  const waitedMs = now() - t0;
  if (waitedMs > 1000) log(`[model-resident] waited ${(waitedMs / 1000).toFixed(1)}s for ${model} (numCtx=${numCtx}) to become resident before sending work`);
  return { resident: true, waitedMs };
}

function clearCache() { cache.clear(); }

module.exports = { ensureResident, isResident, readPs, clearCache, ModelUnavailableError, WARM_LOCK_KEY, WARM_REQUEST_TIMEOUT_MS };
