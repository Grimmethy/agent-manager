'use strict';

// Shared HTTP POST helper for talking to Ollama -- both local-client.js (/api/generate)
// and local-tool-client.js (/api/chat) independently implemented the exact same raw
// http.request-with-timeout wrapper, each with its own comment explaining why (fetch/
// undici's ~5-minute built-in timeout is too short for this hardware's real generation
// times) instead of sharing one. The 4-minute overtime-fail tuning this exists for is a
// deliberate, hard-won value -- keeping one copy means it can't drift out of sync between
// the two callers by hand-editing only one of them.
//
// Raw http.request instead of fetch: with stream:false Ollama only answers once the whole
// generation is done, and fetch/undici's built-in header/body timeouts are too short to
// always let a real call finish, so this uses its own socket timeout instead.
//
// FORMALIZED CEILING (2026-07-19): no timeoutMs passed to postJson, and no worker-liveness
// threshold anywhere in this pipeline (queue-watchdog.ps1's $StaleHeartbeatSeconds /
// $WorkerZombieThresholdSeconds), should exceed 5 minutes (300_000ms / 300s). This was
// learned the hard way, twice, the same night: local-tool-client.js originally used a
// 30-minute timeout on the theory that a slower call class deserved more room, and that
// theory was actively harmful -- it let a genuinely hung call block a worker for 13+
// minutes with nothing catching it, and is a direct reason that whole call path is
// currently disabled. Separately, a first attempt at a worker-zombie-restart threshold used
// 15 minutes "to be safe," and got corrected down to 5 after the operator pointed out that
// repeated-failure downtime compounds fast and a bigger margin doesn't buy any real safety
// once you actually check what's bounding legitimate call duration (see
// docs/pipeline-incident-2026-07-19.md). If a future timeout genuinely needs to exceed 5
// minutes, that is itself a signal to question the design generating it, not just the
// number -- do not silently raise these values to "fix" a false-positive without revisiting
// this reasoning first.
//
// GPU ARBITER INTEGRATION (2026-12-04): every Ollama call goes through here, and every
// call acquires a GPU arbiter lease BEFORE the request is written, releasing it AFTER
// the response (success or error). The lease class is passed per-call in opts.cls so each
// caller can declare its priority (interactive > review > draft > audit > direct). This
// makes ollama-http.js the single owner of Ollama access for the agent-manager Node
// process -- no caller can bypass the arbiter by reaching for http.request directly.
//
// FAIL-CLOSED BEHAVIOR (when the arbiter is unreachable): if acquire() in gpu-arbiter.js
// throws (e.g. the instances directory is unwritable, the ticket dir can't be created,
// the flock is corrupted), the lease acquisition fails and the Ollama call is NOT made.
// This is fail-closed: a broken arbiter blocks all model access rather than allowing
// uncoordinated concurrent calls that would corrupt the GPU state. The caller sees the
// arbiter error (not an Ollama error), so operational tooling can distinguish "arbiter
// down" from "Ollama down" by checking the error code. This is intentional: a broken
// arbiter means the coordination protocol is compromised, and allowing calls through
// would risk the very contention the arbiter exists to prevent. To restore service after
// an arbiter failure, fix the arbiter (instances dir permissions, disk space, etc.) and
// restart the affected lane -- do NOT bypass the arbiter.

const http = require('http');
const { logPipelineEvent } = require('./pipeline-history.js');
const { ollamaLockKey, localOllamaLockKey } = require('./lib/ollama-lock-key.js');

// 2026-09-08, Second Brain [[dspy]] research applied (dspy/utils/exceptions.py's LMError
// hierarchy -- LMTimeoutError, LMRateLimitError, ContextWindowExceededError, etc. -- each
// carrying structured metadata, not just a string message): this session diagnosed THREE
// completely different root causes (P40 GPU thermal throttling, host RAM starvation from
// a VM's static allocation, a model load-order eviction bug) that all surfaced as the
// exact same generic symptom -- "Ollama request timed out" -- and each required a fresh,
// multi-hour LIVE investigation to tell apart, because nothing here classified WHY a call
// failed, only THAT it failed. A small, named set of failure codes (matching this
// pipeline's own real observed failure classes, not DSPy's whole commercial-API-oriented
// hierarchy -- no auth/billing/rate-limit concerns against a single local Ollama
// instance) means the NEXT time this symptom shows up, a log line already says which of
// the known classes it is, or that it's a genuinely new one, instead of starting the
// investigation from zero. Plain properties on the standard Error object (not a custom
// class hierarchy) -- lower-risk, and every existing `catch (e) { ... e.message ... }`
// call site keeps working unchanged; `e.code`/`e.timeoutMs`/`e.statusCode` are additive.
const OLLAMA_ERROR_CODES = {
  HTTP_ERROR: 'OLLAMA_HTTP_ERROR', // non-200 response
  BAD_JSON: 'OLLAMA_BAD_JSON', // 200 response, body didn't parse
  STREAM_ERROR: 'OLLAMA_STREAM_ERROR', // connection dropped mid-body (ECONNRESET/EPIPE/etc.)
  TIMEOUT: 'OLLAMA_TIMEOUT', // socket timeout -- the one with 3 confirmed different root causes this session
  DEADLINE_MISSING: 'OLLAMA_DEADLINE_MISSING', // strictDeadline set with no deadlineMs: the call never started
  CONNECTION_ERROR: 'OLLAMA_CONNECTION_ERROR', // request-level error before/without a response (ECONNREFUSED/DNS/etc.)
};

function taggedError(message, code, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

// The model server died under the request (seen live 2026-12-17: the kernel OOM-killed llama-server while ollama loaded the 35b model, and
// ollama answered HTTP 500 'llama-server process has terminated: signal: killed'). Kept as OLLAMA_HTTP_ERROR (every existing reader and the
// INFRA_FAILURE_PATTERN copies keep working) with an additive `serverKilled: true` flag; src/model-resident.js reads it to record the kill.
const SERVER_KILLED_PATTERN = /process has terminated: signal: killed/i;
function httpError(statusCode, data) {
  const body = String(data || '');
  return taggedError(`Ollama HTTP ${statusCode}: ${body.slice(0, 500)}`, OLLAMA_ERROR_CODES.HTTP_ERROR,
    SERVER_KILLED_PATTERN.test(body) ? { statusCode, serverKilled: true } : { statusCode });
}
function isServerKilled(e) {
  return !!(e && (e.serverKilled || SERVER_KILLED_PATTERN.test(String(e.message || ''))));
}

// req.destroy(err) (the timeout handler below) closes the socket and, per Node's own
// documented behavior, re-emits that SAME error object via req's 'error' event -- so
// without this check, req.on('error') below would unconditionally re-wrap an
// already-tagged OLLAMA_TIMEOUT error as OLLAMA_CONNECTION_ERROR, discarding its real
// code and timeoutMs. Confirmed live via this file's own tests: the timeout path only
// reports correctly once already-tagged errors pass through unchanged here.
function isAlreadyTagged(e) {
  return !!(e && Object.values(OLLAMA_ERROR_CODES).includes(e.code));
}

/**
 * @param {string} urlString - Full URL to POST to.
 * @param {object} bodyObj - JSON body.
 * @param {number} timeoutMs - Socket timeout. Both current callers pass 240_000 (4 min,
 *   under the 5-min ceiling documented above) via their own REQUEST_TIMEOUT_MS constants --
 *   kept as separate named constants per caller rather than one shared value here, so each
 *   call site's reasoning stays visible next to it.
 * @param {object} [extraHeaders] - Additional headers merged into the request. Used to pass
 *   X-TokenFold-Session (see local-client.js) -- without it, TokenFold's registry.py-adjacent
 *   proxy hashes each call's own prompt into a fresh, one-off session_id, so its dictionary
 *   bootstrap can never amortize across calls (see encoder.py: "One-shot requests stay at face
 *   value") and nearly every request loses more to the bootstrap tax than it gains from
 *   aliasing, falling back to representation="original". Confirmed live 2026-08-21: with no
 *   session header, 273 real requests netted 0.27% total savings and 198/273 fell back to
 *   "original".
 */
// A CLOUD lane that was switched off makes no further cloud call, even for the task it has in hand (owner 2026-12-01: the Haiku lane was switched off
// because tokens were running out, and it made 3 more gateway calls in the next 45 seconds; the spend stopped only when the gateway was stopped by hand).
// Every model call of a lane process goes through postJson / postJsonStream below, so the check sits here, before the request is written.
//   - Only for a process that IS a lane (AGENT_MANAGER_INSTANCE_ID) calling a cloud lane's gateway (lanes.js isCloudEndpoint). A local lane, the dashboard,
//     the chat plugin and every call to a local model are untouched: a local lane still finishes the task in hand.
//   - Only the lane's own switch (worker-switch.js isSwitchedOff), not a node or global pause.
//   - The call fails with the same code as an unreachable gateway (OLLAMA_CONNECTION_ERROR, plus laneSwitchedOff: true), so the task takes the path that
//     already exists for that: the pass ends as an infrastructure error and the task is retried cleanly by a lane that is on.
//   - Kill switch AGENT_MANAGER_CLOUD_OFF_STOPS_CALLS=false. Any failure of the check itself means "not off": it must never break a call.
// Returns the error to reject with, or null.
const guardDeps = {
  isCloudEndpoint: (origin, env) => require('./lanes.js').isCloudEndpoint(origin, env),
  isSwitchedOff: (id, env) => require('./worker-switch.js').isSwitchedOff(id, env),
};
const cloudOriginCache = new Map();
function extractModelFromUrl(urlString) {
  // Extract model name from URL if present (e.g., /api/generate?model=xxx). Returns null
  // if no model param, so the arbiter uses the default serialization key.
  try {
    const u = new URL(urlString);
    return u.searchParams.get('model') || null;
  } catch {
    return null;
  }
}

function cloudLaneOffError(urlString, env = process.env, deps = guardDeps) {
  try {
    const id = env.AGENT_MANAGER_INSTANCE_ID;
    if (!id || String(env.AGENT_MANAGER_CLOUD_OFF_STOPS_CALLS || '').trim().toLowerCase() === 'false') return null;
    const u = new URL(urlString);
    const origin = `${u.protocol}//${u.host}`;
    const cacheable = env === process.env && deps === guardDeps;        // the lane registry does not change under a running lane process
    let cloud = cacheable ? cloudOriginCache.get(origin) : undefined;
    if (cloud === undefined) { cloud = !!deps.isCloudEndpoint(origin, env); if (cacheable) cloudOriginCache.set(origin, cloud); }
    if (!cloud || !deps.isSwitchedOff(id, env)) return null;
    return taggedError(`cloud lane ${id} is switched off: no cloud call was made`, OLLAMA_ERROR_CODES.CONNECTION_ERROR, { laneSwitchedOff: true });
  } catch (_) {
    return null;
  }
}

// A lane whose model runs on ANOTHER machine stops at once when that machine's site is in use (rx580 FF-3, owner 2026-12-09: "a force quit when someone
// accesses any of the hosted websites"). The lane names its model host with lanes.json "node" (env AGENT_MANAGER_LANE_NODE, src/lanes.js); the host's
// pause comes from wok's node registry (src/host-pause.js). Only for a lane process calling its OWN model endpoint (env OLLAMA_URL): every other call is
// untouched. A call is refused before it is written while the host is paused, and a call already in flight is stopped the moment the pause lands (an
// fs.watch on the registry, no timer), with this message, which scripts/local-worker.sh matches to send the task back to pending/ uncounted and unload
// the model. Kill switch AGENT_MANAGER_HOST_PAUSE_STOPS_CALLS=false. Any failure of the check means "not paused": it must never break a call.
const hostPauseDeps = {
  hostPause: (node, env) => require('./host-pause.js').hostPause(node, env),
  watchHostPause: (node, cb, env) => require('./host-pause.js').watchHostPause(node, cb, env),
};
function hostPauseMessage(node) {
  return `lane host ${node} is paused (site in use): model call stopped`;
}
function hostPauseTarget(urlString, env) {
  try {
    const node = String(env.AGENT_MANAGER_LANE_NODE || '').trim();
    if (!node || !env.AGENT_MANAGER_INSTANCE_ID || !env.OLLAMA_URL) return null;
    if (String(env.AGENT_MANAGER_HOST_PAUSE_STOPS_CALLS || '').trim().toLowerCase() === 'false') return null;
    if (new URL(urlString).origin !== new URL(env.OLLAMA_URL).origin) return null;
    return node;
  } catch (_) {
    return null;
  }
}
function hostPausedError(urlString, env = process.env, deps = hostPauseDeps) {
  try {
    const node = hostPauseTarget(urlString, env);
    if (!node || !deps.hostPause(node, env)) return null;
    return taggedError(hostPauseMessage(node), OLLAMA_ERROR_CODES.CONNECTION_ERROR, { hostPaused: true, node });
  } catch (_) {
    return null;
  }
}
// Starts the in-flight watch for one call; stop(err) runs once when the host pauses. Returns a close function (a no-op when nothing is watched).
function guardHostPause(urlString, stop, env = process.env, deps = hostPauseDeps) {
  try {
    const node = hostPauseTarget(urlString, env);
    if (!node) return () => {};
    const w = deps.watchHostPause(node, () => stop(taggedError(hostPauseMessage(node), OLLAMA_ERROR_CODES.CONNECTION_ERROR, { hostPaused: true, node })), env);
    return () => { try { w.close(); } catch (_) { /* already closed */ } };
  } catch (_) {
    return () => {};
  }
}

// Bounded retry ceiling for HTTP 429 (rate limit) responses from Ollama. Ollama itself
// returns 429 when too many concurrent requests hit the model; the pipeline's draft path
// makes several sequential calls (plan, critique, revision) and a busy machine can
// easily trigger this. Retrying with exponential backoff recovers from transient
// throttling without giving up, which is the behaviour the stalled-task worker filed
// this task to fix. Non-429 errors keep their current behaviour (fail immediately).
// One-shot setTimeout delays only, never setInterval -- no new poll/timer (ADR-0024).
// Per-class 429 policy. Replaces the earlier 5-attempt exponential backoff (1s/2s/4s/8s, previously MAX_429_ATTEMPTS = 5 and BASE_429_DELAY_MS = 1000).
// MAX_RATE_LIMIT_RETRIES is the number of RETRIES after the first request, so a 429 that never clears costs exactly 4 requests (1 + 3 retries), with a
// fixed RATE_LIMIT_WAIT_MS one-shot wait before each retry. Both classes use the same bound. A 429 whose body names a plan limit is classed 'plan-limit'
// and is not counted as a failure by this function; anything else is 'rate-limit'. Every outcome is logged with logPipelineEvent (type 'ollama-429'),
// and the error body is never logged (it can contain account or plan details).
const MAX_RATE_LIMIT_RETRIES = 3;
const RATE_LIMIT_WAIT_MS = 2000;
const PLAN_LIMIT_PATTERN = /plan limit/i;
function classify429(err) {
  return PLAN_LIMIT_PATTERN.test(String((err && err.message) || '')) ? 'plan-limit' : 'rate-limit';
}
function log429(outcome, fields) {
  // Best-effort: logPipelineEvent never throws, and a missing pipeline dir just skips the write.
  logPipelineEvent(process.env.AGENT_MANAGER_PIPELINE_DIR, 'ollama-429', { outcome, ...fields });
}

// The class of a call that names none: 'interactive' inside a chat turn's own node child (python/dashboard/local_tool_client.py sets
// AGENT_MANAGER_PRIORITY_HOLDER), so a caller that raised its own class never goes ahead of the owner's chat; 'direct' otherwise.
// AGENT_MANAGER_LEASE_CLASS names the class of a whole program's calls (scripts/review-runner.sh sets 'review').
function defaultLeaseClass(env = process.env) {
  return env.AGENT_MANAGER_PRIORITY_HOLDER ? 'interactive' : (env.AGENT_MANAGER_LEASE_CLASS || 'direct');
}

// The lease key of a call: the endpoint its URL names, so calls to two machines never wait for each other. The process's own endpoint gets the key every other lease
// of this process uses (localOllamaLockKey), whichever of its loopback names the URL has. Until 2026-12-30 no key was passed and all calls stood in one nameless queue.
function endpointLeaseKey(urlString, env = process.env) {
  const place = (raw) => { const u = new URL(raw); return `${['127.0.0.1', '[::1]'].includes(u.hostname) ? 'localhost' : u.hostname}:${u.port || u.protocol}`; };
  try {
    if (place(urlString) === place(env.OLLAMA_URL || 'http://localhost:11434')) return localOllamaLockKey(env);
    return ollamaLockKey(`http://${place(urlString)}`);
  } catch { return ollamaLockKey(urlString); }
}

// A Claude model runs on no local GPU, so its call takes no GPU lease. Until 2026-12-21 every such call did: the lease key comes from a ?model= URL
// parameter no caller sets, so all cloud lanes queued one at a time in the same default ticket queue (12 waiting, 80-480 s per model call).
function needsGpuLease(bodyObj) {
  return !/^claude[-:]/i.test(String((bodyObj && bodyObj.model) || ''));
}

// The test-run refusal. Under the test runner (NODE_TEST_CONTEXT set), a model call to the local Ollama port 11434 is refused, and so is a call whose
// AGENT_MANAGER_PIPELINE_DIR resolves to a folder outside the temp roots. No request is sent: a test must stub the model server instead.
// lineDir() is the shared instances folder for the lease, or null when AGENT_MANAGER_PIPELINE_DIR is unset or (under the test runner) outside the temp roots.
function lineDir() {
  const pipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR;
  if (!pipelineDir) return null;
  const dir = require('./instances-dir.js').sharedInstancesDir(pipelineDir);
  if (process.env.NODE_TEST_CONTEXT && !require('./gpu-arbiter.js').inTempDir(dir)) return null;
  return dir;
}
function refusedUnderTest(urlString) {
  if (!process.env.NODE_TEST_CONTEXT) return null;
  const refuse = (what) => taggedError(`Ollama call ${what} refused inside a test run: no request was sent; stub the model server in this test`, OLLAMA_ERROR_CODES.CONNECTION_ERROR, { testRefused: true });
  let port = '';
  try { port = new URL(urlString).port; } catch { return null; }
  if (port === '11434') return refuse(`to ${urlString}`);
  if (process.env.AGENT_MANAGER_PIPELINE_DIR && !lineDir()) return refuse('with AGENT_MANAGER_PIPELINE_DIR outside the temp folders');
  return null;
}

function postJson(urlString, bodyObj, timeoutMs, extraHeaders, opts, ticketId, cls) {
  const refusal = refusedUnderTest(urlString);
  if (refusal) return Promise.reject(refusal);
  // opts.cls: GPU arbiter lease class (interactive/review/draft/audit/direct). Defaults to
  // 'direct' (lowest priority) if not passed -- every caller should pass its own class.
  // opts.model: serialization key for the lease (defaults to the URL's model if present).
  // ticketId / cls (trailing): when both are provided, X-Arbiter-Ticket and X-Arbiter-Class
  // headers are merged into the request AFTER extraHeaders so callers can override.
  const leaseCls = (opts && opts.cls) || defaultLeaseClass();
  const model = (opts && opts.model) || extractModelFromUrl(urlString);
  const instancesDir = lineDir();
  const withGpu = require('./gpu-arbiter.js').withGpu;
  const baseCall = () => {
    if (instancesDir && needsGpuLease(bodyObj)) {
      return withGpu(instancesDir, { cls: leaseCls, model, lockKey: endpointLeaseKey(urlString), oneCall: true, taskId: null, phase: null }, () => postJsonInner(urlString, bodyObj, timeoutMs, extraHeaders, ticketId, cls, opts));
    }
    return postJsonInner(urlString, bodyObj, timeoutMs, extraHeaders, ticketId, cls, opts);
  };
  // MAX_RATE_LIMIT_RETRIES retries after the first request: MAX_RATE_LIMIT_RETRIES + 1 attempts in total.
  return retryOn429(baseCall, MAX_RATE_LIMIT_RETRIES + 1, RATE_LIMIT_WAIT_MS);
}

// Retry a postJsonInner call on HTTP 429 with exponential backoff. Non-429 errors are
// propagated immediately (no retry). Uses one-shot setTimeout delays only -- no
// setInterval, no new poll/timer (ADR-0024). The retry count is capped at `maxAttempts`;
// after that the last 429 error is propagated so the caller sees a real failure instead
// of a silent fallback. This is the fix for the "fixed number of attempts" failure mode:
// the draft path no longer marks a task as failed when Ollama is momentarily
// rate-limiting.
async function retryOn429(call, maxAttempts, baseDelayMs) {
  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const result = await call();
      if (attempt > 0) log429('rate-limit-recovered', { attempt: attempt + 1 });
      return result;
    } catch (err) {
      if (err && err.statusCode === 429) {
        err.rateLimitClass = classify429(err);
        if (attempt < maxAttempts - 1 && err.rateLimitClass !== 'plan-limit') {
          lastError = err;
          log429('rate-limit-retry', { attempt: attempt + 1, class: err.rateLimitClass });
          // Fixed one-shot wait before the retry (setTimeout only, ADR-0024).
          await new Promise((resolve) => setTimeout(resolve, baseDelayMs));
          continue;
        }
        // Bounded attempts used up. A plan-limit 429 is deferred by the caller: no existing QUEUE_STATES value fits a deferred
        // task, so a new state is needed to park it. postJson does not own task state (P-12), so it only reports the outcome here.
        log429(err.rateLimitClass === 'plan-limit' ? 'plan-limit-deferred' : 'rate-limit-exhausted', { attempt: attempt + 1, class: err.rateLimitClass });
      }
      throw err;
    }
  }
  // All attempts exhausted: re-throw the last 429 error.
  throw lastError;
}

// One-shot deadline for a whole call (ADR-0024: setTimeout only). Armed at call start and cleared on settle; it fires whatever the socket is doing, so a
// trickle of bytes cannot keep a call alive past it. Built-in default = the 240_000 ms ceiling both current callers pass (see the timeoutMs note above).
// A caller overrides it with opts.deadlineMs. With opts.strictDeadline === true and no deadlineMs the call fails at once with OLLAMA_DEADLINE_MISSING,
// naming the deadlineMs key. That strict mode is off by default.
const DEFAULT_DEADLINE_MS = 240000;
function resolveDeadlineMs(opts) {
  const v = opts && opts.deadlineMs;
  if (Number.isFinite(v) && v > 0) return v;
  if (opts && opts.strictDeadline === true) return null;
  return DEFAULT_DEADLINE_MS;
}

function postJsonInner(urlString, bodyObj, timeoutMs, extraHeaders, ticketId, cls, opts) {
  const off = cloudLaneOffError(urlString);
  if (off) return Promise.reject(off);
  const paused = hostPausedError(urlString);
  if (paused) return Promise.reject(paused);
  const suspect = require('./model-check.js').refusal(urlString, bodyObj);
  if (suspect) return Promise.reject(suspect);
  let unguard = () => {};
  const url = new URL(urlString);
  const payload = JSON.stringify(bodyObj);
  const headers = Object.assign(
    { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    extraHeaders || {}
  );
  if (ticketId && cls) {
    headers['X-Arbiter-Ticket'] = ticketId;
    headers['X-Arbiter-Class'] = cls;
  }
  return new Promise((resolveRaw, rejectRaw) => {
    // Settle once: every resolve/reject (end, error, timeout, close, deadline) goes through this guard, so the first outcome wins and the deadline is cleared.
    let settled = false;
    let timer = null;
    const resolve = (value) => { if (settled) return; settled = true; clearTimeout(timer); resolveRaw(value); };
    const reject = (err) => { if (settled) return; settled = true; clearTimeout(timer); rejectRaw(err); };
    const deadlineMs = resolveDeadlineMs(opts);
    if (deadlineMs === null) {
      reject(taggedError('Ollama call has no deadline: opts.deadlineMs is not set and strictDeadline is on (config key: deadlineMs)', OLLAMA_ERROR_CODES.DEADLINE_MISSING, { configKey: 'deadlineMs' }));
      return;
    }
    let req = null;
    // One-shot deadline (setTimeout, cleared on settle): fires whatever the socket is doing.
    timer = setTimeout(() => {
      const err = taggedError(`Ollama request exceeded its ${deadlineMs}ms deadline`, OLLAMA_ERROR_CODES.TIMEOUT, { timeoutMs: deadlineMs, deadline: true });
      reject(err);
      if (req) req.destroy(err);
    }, deadlineMs);
    // Premature close: the response closed before its 'end' (STREAM_ERROR), or the socket closed with no response at all (CONNECTION_ERROR).
    // After a normal 'end' both are no-ops, because the settle guard above has already resolved.
    const watchPrematureClose = (r) => {
      let gotResponse = false;
      r.on('response', (res) => {
        gotResponse = true;
        res.on('close', () => reject(taggedError('Ollama response closed before end', OLLAMA_ERROR_CODES.STREAM_ERROR)));
      });
      r.on('close', () => {
        if (!gotResponse) reject(taggedError('Ollama socket closed with no response', OLLAMA_ERROR_CODES.CONNECTION_ERROR));
      });
    };
    const requestWatched = (o, cb) => { const r = http.request(o, cb); watchPrematureClose(r); return r; };
    req = requestWatched({
      hostname: url.hostname,
      port: url.port || 80,
      path: url.pathname,
      method: 'POST',
      headers,
      timeout: timeoutMs,
      // agent: false -- confirmed live 2026-08-22: Node's http.globalAgent defaults to
      // keepAlive:true (as of this Node version), pooling TCP connections across calls
      // made from the SAME process. A single draftTask() call makes several SEQUENTIAL
      // Ollama calls (plan, critique, revision) with the single-flight lock released in
      // between each -- during that gap another worker can hold the lock for a real
      // generation call lasting 1-3+ minutes, leaving THIS process's pooled connection
      // to TokenFold idle for an unbounded, often-long duration. That's the textbook
      // stale-pooled-socket race: the server (or an intermediate proxy) can close its
      // side of an idle keep-alive connection at any point during that gap, and Node's
      // own client-side pruning doesn't always detect it before the next write reuses
      // it -- surfacing as "write EPIPE" on a call that has nothing wrong with it,
      // confirmed live as a real, recurring pattern across multiple task sources (not
      // reproducible with a short artificial idle gap, but consistent with the actual
      // multi-minute gaps this pipeline's own lock contention produces). Forcing a fresh
      // connection per call (agent:false, same effect as keepAlive:false) costs a
      // negligible extra TCP handshake on localhost and eliminates this whole class of
      // race by construction, rather than chasing a hard-to-pin-down window.
      agent: false,
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          reject(httpError(res.statusCode, data));
          return;
        }
        try { resolve(JSON.parse(data)); } catch (e) { reject(taggedError(`Ollama returned unparseable JSON: ${e.message}`, OLLAMA_ERROR_CODES.BAD_JSON)); }
      });
      // Without this, a connection reset (or any other stream error) arriving AFTER
      // headers but mid-body has no listener on `res` itself (only `req` was covered
      // below) -- Node throws it as an uncaught exception, killing the whole worker
      // process with zero stdout written. Confirmed live 2026-08-23: 159 blocked tasks
      // sharing the identical, content-free reason "draft call failed 5 times in a row
      // (most recent: )" -- draft_result was truly empty every time (not a caught error
      // with a blank message), meaning local-draft.js's node process was dying outright
      // before ever reaching its own process.stdout.write. Doubly bad: an empty message
      // never matches local-worker.sh's INFRA_FAILURE_PATTERN regex either, so every one
      // of these permanently blocked instead of going through the bounded infra-requeue
      // path a real "ECONNRESET"-bearing Error would have qualified for.
      res.on('error', (e) => reject(taggedError(e.message, OLLAMA_ERROR_CODES.STREAM_ERROR, { nodeCode: e.code })));
    });
    req.on('timeout', () => { req.destroy(taggedError(`Ollama request timed out after ${timeoutMs}ms`, OLLAMA_ERROR_CODES.TIMEOUT, { timeoutMs })); });
    req.on('error', (e) => reject(isAlreadyTagged(e) ? e : taggedError(e.message, OLLAMA_ERROR_CODES.CONNECTION_ERROR, { nodeCode: e.code })));
    unguard = guardHostPause(urlString, (err) => { reject(err); req.destroy(err); });
    req.write(payload);
    req.end();
  }).finally(() => unguard());
}

/**
 * Streaming sibling of postJson, for callers that want to relay tokens live (Chat panel's
 * onChunk, 2026-08-26: Open WebUI does the same over Socket.IO/SSE -- this is the
 * equivalent for our http.request-based client). Ollama's stream:true response is NDJSON,
 * one JSON object per line -- TokenFold's proxy (vendor/tokenfold/.../ollama_native.py's
 * own _stream_ndjson) already speaks this shape, so no new upstream contract is needed.
 * Calls onLine(obj) for every parsed line as it arrives; resolves once the response body
 * ends. Errors mid-body (a dropped connection, a non-JSON line) reject the same as
 * postJson's own error paths -- a bad HTTP status is still a hard reject, but a mid-stream
 * failure the proxy already turned into an {error, done_reason:"error"} NDJSON frame is
 * left for the caller to notice via onLine, same as any other line.
 */
function postJsonStream(urlString, bodyObj, timeoutMs, extraHeaders, onLine, opts, ticketId, cls) {
  const refusal = refusedUnderTest(urlString);
  if (refusal) return Promise.reject(refusal);
  // opts.cls: GPU arbiter lease class (interactive/review/draft/audit/direct). Defaults to
  // 'direct' (lowest priority) if not passed -- every caller should pass its own class.
  // opts.model: serialization key for the lease (defaults to the URL's model if present).
  // ticketId / cls (trailing): when both are provided, X-Arbiter-Ticket and X-Arbiter-Class
  // headers are merged into the request AFTER extraHeaders so callers can override.
  const leaseCls = (opts && opts.cls) || defaultLeaseClass();
  const model = (opts && opts.model) || extractModelFromUrl(urlString);
  const instancesDir = lineDir();
  const withGpu = require('./gpu-arbiter.js').withGpu;
  if (instancesDir && needsGpuLease(bodyObj)) {
    return withGpu(instancesDir, { cls: leaseCls, model, lockKey: endpointLeaseKey(urlString), oneCall: true, taskId: null, phase: null }, () => postJsonStreamInner(urlString, bodyObj, timeoutMs, extraHeaders, onLine, ticketId, cls));
  }
  return postJsonStreamInner(urlString, bodyObj, timeoutMs, extraHeaders, onLine, ticketId, cls);
}

function postJsonStreamInner(urlString, bodyObj, timeoutMs, extraHeaders, onLine, ticketId, cls) {
  const off = cloudLaneOffError(urlString);
  if (off) return Promise.reject(off);
  const paused = hostPausedError(urlString);
  if (paused) return Promise.reject(paused);
  const suspect = require('./model-check.js').refusal(urlString, bodyObj);
  if (suspect) return Promise.reject(suspect);
  let unguard = () => {};
  const url = new URL(urlString);
  const payload = JSON.stringify(Object.assign({}, bodyObj, { stream: true }));
  const headers = Object.assign(
    { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    extraHeaders || {}
  );
  if (ticketId && cls) {
    headers['X-Arbiter-Ticket'] = ticketId;
    headers['X-Arbiter-Class'] = cls;
  }
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port || 80,
      path: url.pathname,
      method: 'POST',
      headers,
      timeout: timeoutMs,
      agent: false, // same stale-pooled-socket reasoning as postJson above
    }, (res) => {
      if (res.statusCode !== 200) {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => reject(httpError(res.statusCode, data)));
        res.on('error', (e) => reject(taggedError(e.message, OLLAMA_ERROR_CODES.STREAM_ERROR, { nodeCode: e.code })));
        return;
      }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try { onLine(JSON.parse(line)); } catch (e) { reject(taggedError(`Ollama returned unparseable NDJSON line: ${e.message}`, OLLAMA_ERROR_CODES.BAD_JSON)); }
        }
      });
      res.on('end', () => {
        const line = buf.trim();
        if (line) {
          try { onLine(JSON.parse(line)); } catch (e) { reject(taggedError(`Ollama returned unparseable NDJSON line: ${e.message}`, OLLAMA_ERROR_CODES.BAD_JSON)); }
        }
        resolve();
      });
      res.on('error', (e) => reject(taggedError(e.message, OLLAMA_ERROR_CODES.STREAM_ERROR, { nodeCode: e.code })));
    });
    req.on('timeout', () => { req.destroy(taggedError(`Ollama request timed out after ${timeoutMs}ms`, OLLAMA_ERROR_CODES.TIMEOUT, { timeoutMs })); });
    req.on('error', (e) => reject(isAlreadyTagged(e) ? e : taggedError(e.message, OLLAMA_ERROR_CODES.CONNECTION_ERROR, { nodeCode: e.code })));
    unguard = guardHostPause(urlString, (err) => { reject(err); req.destroy(err); });
    req.write(payload);
    req.end();
  }).finally(() => unguard());
}

module.exports = {  endpointLeaseKey,
 postJson, postJsonStream, classify429, OLLAMA_ERROR_CODES, taggedError, isServerKilled, cloudLaneOffError, guardDeps, hostPausedError, guardHostPause, hostPauseMessage, hostPauseDeps };
