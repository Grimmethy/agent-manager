'use strict';

// Thin wrapper over the local Ollama HTTP API for whichever model LOCAL_MODEL names,
// encoding the mechanics and guardrails documented in Docs/agents/local-delegation.md so
// no caller
// has to rediscover them: explicit num_ctx/num_predict (the `ollama run` CLI silently
// truncates), a degenerate-output detector for the failure modes that fail *silently*
// (done_reason: stop, syntactically fine, semantically garbage), retry-on-degenerate
// (these have been observed to self-heal), and a majority-vote helper for judgment
// calls that are otherwise an invisible coin flip at default temperature.

const fs = require('fs');
const { sharedInstancesDir } = require('./instances-dir.js');
const os = require('os');
const path = require('path');
const { postJson } = require('./ollama-http.js');
const { usageHeaders } = require('./usage-headers.js');
const inflightLock = require('./model-inflight-lock.js');
const gpuCapacity = require('./gpu-capacity.js');
const gpuGuard = require('./gpu-guard.js');
const { isSlowEndpoint, isCloudEndpoint } = require('./lanes.js');
const localThroughput = require('./local-throughput.js');
const { currentDateLine } = require('./current-date-line.js');
const { injectSideFindingInstruction, extractSideFindings, writeSideFindingInbox } = require('./side-finding.js');
const { isDraftTruncated } = require('./draft-truncation-guard.js');
const { injectAmplificationInstruction, extractAmplificationRequests } = require('./incident-amplification-marker.js');
const { runAmplificationSweep } = require('./incident-amplification.js');
const { injectConceptBuildInstruction, extractConceptBuildReport, recordConceptBuildTally } = require('./concepts.js');
const { logPipelineEvent } = require('./pipeline-history.js');
const localCpuSampler = require('./local-cpu-sampler.js');
const { EventEmitter } = require('events');
const emitter = new EventEmitter();

// Deliberately NOT config.js's getConfig() -- that throws if AGENT_MANAGER_REPO_ROOT is
// unset, which would turn every caller of this module (including test files that require
// it without setting up a full pipeline env) into a hard crash just from requiring
// local-client.js. Same pipelineDir-falls-back-to-repoRoot derivation config.js uses,
// just tolerant of "neither is set" (returns null -- the in-flight lock below then simply
// isn't taken, same as any other best-effort failure in acquire()).
function resolveInstancesDir() {
  const repoRoot = process.env.AGENT_MANAGER_REPO_ROOT;
  if (!repoRoot) return null;
  const pipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR || repoRoot;
  return sharedInstancesDir(pipelineDir);
}

// Same tolerant derivation as resolveInstancesDir() above, one level up (the pipelineDir
// itself rather than its instances/ subdir) -- side-finding inbox writes are just as
// best-effort as the in-flight lock, never a hard requirement to have a full pipeline env.
function resolvePipelineDir() {
  const repoRoot = process.env.AGENT_MANAGER_REPO_ROOT;
  if (!repoRoot) return null;
  return process.env.AGENT_MANAGER_PIPELINE_DIR || repoRoot;
}

// Persistent, human-auditable trail of every degenerate plan/implement attempt (2026-09-06,
// Grimmethy: "can we use the same end of task logging developed for diagnosing the in app
// chat" -- local-tool-client.js's logContextAudit closed the identical problem for the
// agentic tool-calling loop: a real Chat run hit done_reason:"length" 3 times with nothing
// persisting WHY at each turn, so a later investigation meant re-deriving it from a
// transcript's own visible text after the fact. The plain plan/implement call() below --
// used by every non-agentic source (pipeline_debrief, observability_fix, change_review,
// pipeline_forensics_fix, ...) -- had the exact same blind spot, just one level lower: only
// task.blockedReason's own final string survived past a degenerate attempt, and every
// EARLIER attempt within the SAME call's retry loop left no trace at all. Confirmed live
// investigating a 37-task truncation cluster spanning 6+ different sources: reconstructing
// "does this always hit the same numPredict ceiling, or does it vary" required manually
// cross-referencing model-stats.db against each task's own JSON, one at a time. One NDJSON
// line per degenerate attempt (not just the final one) means that's `grep` from now on.
// Same file-writing shape as logContextAudit (best-effort, must never break the real call).
// 2026-09-08: now a thin wrapper over pipeline-history.js's unified writer -- see that
// file's own header for why the 4 separately-invented per-class log files (this one
// included) were consolidated into one NDJSON stream discriminated by `type`, mirroring
// dspy.settings.GLOBAL_HISTORY. Same call signature as before this change; no call site
// anywhere in this file needed to change.
// instanceId (2026-09-08, Grimmethy: "I want to see a log of every time an agent is run
// and the outcome of that run" -- the per-instance Workers-tab run log this feeds needed
// a way to attribute a FAILED run to the worker that made it, which neither this log nor
// hard-failure-audit's own entries carried before now; model-stats-client.js's recordCall
// already stamps the exact same env var onto every SUCCESSFUL call for the identical
// reason (see its own instanceId comment) -- stamped here in the wrapper, not at each call
// site, so no future caller of either logger can forget it.
function logDegenerateAudit(entry) {
  logPipelineEvent(resolvePipelineDir(), 'degenerate', { ...entry, instanceId: process.env.AGENT_MANAGER_INSTANCE_ID || null });
}

// 2026-09-08, Second Brain [[dspy]] research applied (dspy/utils/exceptions.py's typed
// LMError hierarchy, plus ollama-http.js's new OLLAMA_ERROR_CODES tagging): a HARD call
// failure (timeout, connection refused, non-200) used to just get re-thrown after
// call()'s retries were exhausted, with zero persistent trail -- unlike degenerate OUTPUT
// just above, which this same file already logs per-attempt. This session diagnosed
// THREE completely different root causes (P40 thermal throttling, host RAM starvation, a
// model load-order eviction bug) that all surfaced as the identical generic symptom
// ("Ollama request timed out") and each needed a fresh, multi-hour LIVE investigation to
// tell apart. One NDJSON line per hard-failed attempt (not just the final re-thrown
// error), tagged with ollama-http.js's own error `code`, means the NEXT occurrence of
// this symptom is a `grep instances/hard-failure-audit.log` away from knowing which of
// the known classes it is, or that it's a genuinely new one -- same "make it grep-able
// instead of manual archaeology" discipline as logDegenerateAudit and every other audit
// log this pipeline has accumulated. Deliberately a SEPARATE file from degenerate-audit.log
// -- a call that never got a response at all and a call that got a real-but-bad response
// are different failure classes with different fixes. 2026-09-08: now a thin wrapper over
// pipeline-history.js's unified writer, same reasoning as logDegenerateAudit above.
// 2026-09-12 (screaminggoatclubmt, "The log needs to reflect the CPU contention as the
// reason for the error"): a hard failure's `message` (ECONNREFUSED, socket hang up, ...)
// only ever said WHAT happened at the socket, never WHY -- this session repeatedly had to
// manually correlate a burst of these against `uptime`'s load average by hand to notice
// the P40 VM and the local GPU lane were both saturating this box's 4 physical cores at
// the same moment. Capturing the REAL host load at the exact instant of failure, every
// time, removes that manual correlation step for the next occurrence.
//
// Deliberately data-first, not a hardcoded claim: `likelySystemCause` is only set when
// loadRatio (1-minute load average / core count) crosses a real oversubscription
// threshold, calibrated against this session's own confirmed incidents (ratio ~2.0-2.5
// during real P40 connection failures, on a 4-core host) -- comfortably above normal
// light background load, so this doesn't fire on every failure and misattribute a
// genuinely different cause (e.g. a VM reboot, an actual Ollama crash) to contention just
// because SOME load happened to be present. loadAvg1m/cpuCount/loadRatio are logged on
// EVERY hard failure regardless, so even a sub-threshold case still has the real numbers
// for a human to judge, rather than only the boolean verdict.
const CPU_CONTENTION_LOAD_RATIO_THRESHOLD = 1.5;

// Pure threshold math, split out from the live os.loadavg()/os.cpus() reads below so it's
// directly testable with controlled inputs instead of depending on whatever load happens
// to be on the machine running the test suite.
function computeLoadContext(loadAvg1m, cpuCount) {
  if (!Number.isFinite(loadAvg1m) || !(cpuCount > 0)) return {};
  const roundedLoad = Math.round(loadAvg1m * 100) / 100;
  const loadRatio = Math.round((loadAvg1m / cpuCount) * 100) / 100;
  const ctx = { loadAvg1m: roundedLoad, cpuCount, loadRatio };
  if (loadRatio >= CPU_CONTENTION_LOAD_RATIO_THRESHOLD) {
    ctx.likelySystemCause = `host CPU contention (load avg ${roundedLoad} on ${cpuCount} cores, ratio ${loadRatio})`;
  }
  return ctx;
}

function systemLoadContext() {
  try {
    return computeLoadContext(os.loadavg()[0], os.cpus().length || 1);
  } catch {
    return {}; // os.loadavg()/cpus() are POSIX-only and best-effort -- never break the real audit write over this
  }
}

function logHardFailureAudit(entry) {
  logPipelineEvent(resolvePipelineDir(), 'hard-failure', { ...entry, ...systemLoadContext(), instanceId: process.env.AGENT_MANAGER_INSTANCE_ID || null });
}

const OLLAMA_URL = process.env.OLLAMA_URL || 'http://localhost:11434';
// 2026-09-11 (screaminggoatclubmt, "p40 is entirely blocked by ollama timeouts"):
// worker-p40/worker-reasoning-p40 set OLLAMA_URL to the P40 VM's Ollama instance
// (AGENT_MANAGER_P40_OLLAMA_URL) -- when this process's OLLAMA_URL matches it, this IS
// the P40 lane, confirmed by comparing the two resolved env vars directly rather than
// guessing from a hostname pattern.
const IS_P40_ENDPOINT = !!process.env.AGENT_MANAGER_P40_OLLAMA_URL && OLLAMA_URL === process.env.AGENT_MANAGER_P40_OLLAMA_URL;
// 2026-10-17: lanes are data now (src/lanes.js). ANY lane marked `slow` -- the P40 and any registry lane with "slow": true -- gets the same
// longer per-call ceiling; IS_P40_ENDPOINT stays for the legacy match, IS_SLOW_ENDPOINT is what the ceiling below keys on.
const IS_SLOW_ENDPOINT = IS_P40_ENDPOINT || isSlowEndpoint(OLLAMA_URL);
// No hardcoded fallback tag here on purpose (2026-08-22, Grimmethy: "The models are or
// should be fully interchangeable and their names should not be hardcoded anywhere") --
// this used to fall back to the bare literal string 'ornith', which isn't a real Ollama
// model tag at all (real tags are versioned, e.g. "ornith:35b"/"qwen3.8:27b-q4_K_M") and
// would have silently sent a bogus model name to Ollama's real API instead of failing
// clearly. An unset LOCAL_MODEL now surfaces as a real, loud Ollama "model not found"
// error at call time instead of a plausible-looking wrong one.
const MODEL = process.env.LOCAL_MODEL;
// Without this, Ollama falls back to its own default unload window between calls --
// observed live 2026-07-18 paying a ~38-40s cold-load penalty on the very next call
// whenever a gap (between passes, or between tasks) outlasted it. Free to set generously
// since nothing else is competing for the model slot on this box (OLLAMA_MAX_LOADED_MODELS
// effectively 1 already, per local-worker.ps1's own comment on why concurrent instances
// must share one model tier).
// 2026-08-24 (Grimmethy: "Ornith is no longer the default model... reference local
// instead") -- LOCAL_KEEP_ALIVE is the current name; ORNITH_KEEP_ALIVE still read as a
// fallback so an existing deployment's env doesn't silently stop working after this rename.
// 2026-08-31: exported so local-tool-client.js's /api/chat calls (the agentic tool loop --
// Chat panel + every local agentic draft tier) send the SAME keep_alive. Until then that
// path sent none at all and inherited Ollama's 5-minute default, so a single agentic turn
// that outran 5 min (model reasoning + a 240s run_bash + the GPU lock held elsewhere in
// between) paid a full cold reload (~114s observed) on the next turn.
// 2026-11-06 (owner: never unload, never swap): the default is no longer '30m' and a shorter override is ignored; see src/keep-alive.js.
const { resolveKeepAlive, NEVER_EXPIRE } = require('./keep-alive.js');
const { ensureResident } = require('./model-resident.js');
const KEEP_ALIVE = resolveKeepAlive(process.env.LOCAL_KEEP_ALIVE, process.env.ORNITH_KEEP_ALIVE);

// LOCAL_MODEL_NUM_THREAD / LOCAL_MODEL_NUM_GPU: optional Ollama options.num_thread / num_gpu.
// Unset or empty gives undefined, and callOnce then leaves those keys out of options entirely.
// A set but invalid value throws here at module load, naming the variable. No default.
function parseOptionalPositiveInt(name, raw) {
  if (raw === undefined || raw === '') return undefined;
  const s = String(raw).trim();
  const n = Number(s);
  if (!/^\d+$/.test(s) || !Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer (got ${JSON.stringify(raw)})`);
  }
  return n;
}
const LOCAL_MODEL_NUM_THREAD = parseOptionalPositiveInt('LOCAL_MODEL_NUM_THREAD', process.env.LOCAL_MODEL_NUM_THREAD);
const LOCAL_MODEL_NUM_GPU = parseOptionalPositiveInt('LOCAL_MODEL_NUM_GPU', process.env.LOCAL_MODEL_NUM_GPU);

// LOCAL_MODEL_CPU_LOG (read at call time, so each test can point it at its own temp path):
// when set, each callOnce appends one jsonl row (model, cpu_seconds, wall_seconds,
// eval_count, prompt_eval_count). Unset writes nothing. Best-effort: a failed append is
// reported to stderr and the call still returns.
function appendCpuLogRow(row) {
  const logPath = process.env.LOCAL_MODEL_CPU_LOG;
  if (!logPath) return;
  try {
    fs.appendFileSync(logPath, JSON.stringify(row) + '\n');
  } catch (err) {
    console.error(`[local-client] LOCAL_MODEL_CPU_LOG append failed: ${err && err.message ? err.message : err}`);
  }
}

// 2026-11-07 (owner: never unload, never swap a model). Ollama restarts its runner -- a full reload of the 21 GB model -- whenever a request's num_ctx
// differs from the loaded one. Three checks sent a small hardcoded 8192 (candidate-premise-check, deep-dive-grounding-check, plan-critique) and
// each use cost two reloads. A caller-supplied numCtx that is not the pipeline's pinned value is therefore ignored here, once-per-(source, value)
// warning; AGENT_MANAGER_ALLOW_CALLER_NUM_CTX=1 restores caller control (A/B eval work that really wants another context).
const warnedNumCtx = new Set();
function pinNumCtx(callerNumCtx, pinned, source) {
  if (!callerNumCtx || callerNumCtx === pinned || process.env.AGENT_MANAGER_ALLOW_CALLER_NUM_CTX === '1') return callerNumCtx || pinned;
  const key = `${source || 'none'}|${callerNumCtx}`;
  if (!warnedNumCtx.has(key)) {
    warnedNumCtx.add(key);
    console.warn(`[local-client] ignoring numCtx=${callerNumCtx} from source=${source || 'none'}: a different context restarts the model runner; using ${pinned}`);
  }
  return pinned;
}

function detectDegenerate(text, { allowEmpty = false, doneReason, isDraft = false } = {}) {
  // 2026-09-05, Grimmethy: root-caused a whole cluster of blocked pipeline_forensics_fix
  // tasks (AC-4/6/8/20) whose PLAN pass came back non-empty, real-looking, non-degenerate
  // text that just... stopped mid-sentence ("**Scope:** `src/local-tool-client.js` only.
  // No other", "in `src/prompts.js` (imported via `require('./prompts.js')") -- Ollama's
  // own done_reason:"length" (num_predict reached before the model emitted a real stop
  // token, likely `think:true` reasoning eating most of the budget before any visible
  // answer) was silently accepted as a complete, trustworthy response because nothing
  // here ever looked at it. The truncated plan then fed a real implement call nothing
  // coherent to work from, which failed its OWN separate way ("Implement pass degenerate:
  // empty") 3 attempts running -- the actual root cause was one call earlier and
  // invisible. done_reason:"length" is UNAMBIGUOUS (Ollama only sets it when generation
  // was cut off before a natural stop, never for a genuinely complete response), so this
  // checks it first, unconditionally (even ahead of allowEmpty) and feeds the SAME
  // existing retry-on-degenerate loop callOnce()'s caller already runs for every other
  // degenerate reason -- no new mechanism, just closing a blind spot in this one.
  if (doneReason === 'length') return 'truncated';

  // 2026-09-13 (brain-dump bd-1788780905388): doneReason:'length' is unambiguous but not
  // exhaustive -- a real incident named a draft whose PLAN table or IMPLEMENT section was
  // cut off mid-content even though Ollama's own doneReason wasn't 'length', costing a
  // full requeue cycle that ended in the same false-positive dismissal. isDraftTruncated
  // (draft-truncation-guard.js) catches that shape directly from the text itself: an
  // unclosed markdown table row, a missing IMPLEMENT body, or an odd code-fence count.
  // Silent (false) on empty/whitespace input, so this is safe to check before the
  // empty-response check below.
  // Gated on isDraft (AC-70, 2026-09-25): a plan/implement draft's own markdown-table/
  // code-fence shape is what this heuristic looks for, but detectDegenerate is generic
  // and shared by every caller including claude-client.js's review/analysis calls, whose
  // final non-empty line can legitimately BE a markdown table row (a comparison table,
  // for instance) with no truncation at all. Applying the draft heuristic there discarded
  // valid responses as false positives. Defaults to false so every existing caller keeps
  // today's behavior unless it explicitly opts in as a real draft call.
  if (isDraft && isDraftTruncated(text)) return 'truncated';
  if (!text || text.trim().length === 0) return allowEmpty ? null : 'empty';

  // The local model sometimes writes the literal two-character JSON-style empty-string
  // representation ('""' or "''") instead of a genuinely empty response -- review-task.js's
  // own isEffectivelyEmpty() already treats these the same as a real empty string for its
  // review-stage check. Without the same handling here, this quirk skips the check above
  // entirely (text.trim().length is 2, not 0) and burns a full critique+revision cycle on
  // two characters. Treated identically to a genuinely empty response, respecting the same
  // allowEmpty escape hatch: a source explicitly told to output nothing when there's
  // nothing real to report can legitimately produce this quirky two-char form instead of a
  // truly empty string.
  const trimmed = text.trim();
  if (trimmed === '""' || trimmed === "''") return allowEmpty ? null : 'empty';

  // Repeated-character garbage (e.g. a literal run of "000000..." was observed for 20
  // straight calls in one documented overnight run).
  const charCounts = {};
  for (const ch of text) charCounts[ch] = (charCounts[ch] || 0) + 1;
  const dominant = Math.max(...Object.values(charCounts));
  if (text.length > 20 && dominant / text.length > 0.4) return 'repeated-character';

  // Verbatim-paragraph repetition loop leaking into the visible response.
  const words = text.trim().split(/\s+/);
  if (words.length > 30) {
    const chunk = words.slice(0, 8).join(' ');
    const repeats = text.split(chunk).length - 1;
    if (repeats >= 3) return 'repetition-loop';
  }

  // Multi-script / gibberish word-salad for what should be an English task.
  const nonAscii = [...text].filter((ch) => ch.charCodeAt(0) > 127).length;
  if (nonAscii / text.length > 0.3) return 'non-ascii-gibberish';

  return null;
}

// 2026-08-23: this used to call getCapacitySnapshot() here -- a LIVE nvidia-smi + /api/ps
// read on every call, feeding gpuCapacity.computeMaxSafeNumCtx() to clamp num_ctx --
// removed after confirming live that it was the actual cause of the "pin num_ctx to one
// stable value" fix (gpu-capacity.js's own PINNED_NUM_CTX) not holding in practice: every
// real pipeline call is a FRESH node subprocess (no cross-process cache; capacityCache
// only ever helped within a single process's own lifetime, which no caller here has), so
// under concurrent GPU load (multiple worker/reviewer lanes, each spawning their own
// subprocess) the live VRAM reading is genuinely noisy call to call -- watched it directly:
// three consecutive model loads landed at three different context sizes (7168, 4096,
// 7168) purely from this clamp fluctuating, each triggering Ollama's own severe
// slow-reprocessing behavior for a context change. PINNED_NUM_CTX was already verified
// safe for this box's real VRAM headroom (see gpu-capacity.js's own comment) -- there is
// no remaining reason to re-derive a safety ceiling from a noisy per-call reading when the
// pinned value's own safety was already established once, not per call.
function estimateTokens(text) {
  return Math.ceil((text || '').length / 4); // rough chars-per-token estimate -- only used to bucket a context window and a timeout budget, not to enforce a hard limit.
}

// 2026-10-17 (first call on grimm's 8 GB lane): a model WITHOUT the thinking capability (qwen3-vl:8b-instruct) rejects any request carrying
// think:true with HTTP 400 `"<model>" does not support thinking`, and callOnce's default is think:true, so every plan/implement pass on such a
// lane hard-failed in ~2 ms. Learn it once per (endpoint, model): on that exact 400, retry the same request WITHOUT the think field (omitted rather
// than false, so it is accepted whichever way a given Ollama treats think:false on a non-thinking model), and send later requests for that model
// without it up front. Any other error, or a request that did not ask for thinking, is untouched.
const THINK_UNSUPPORTED = new Set(); // `${url}|${model}`
const THINK_UNSUPPORTED_RE = /does not support thinking/i;
function isThinkUnsupportedError(e) {
  return !!e && e.statusCode === 400 && THINK_UNSUPPORTED_RE.test(String(e.message || ''));
}
function withoutThink(body) {
  const { think, ...rest } = body;
  void think;
  return rest;
}
// The whole-call deadline (ollama-http.js opts.deadlineMs, fires whatever the socket does: a server that closed or went silent cannot hold the call or
// its GPU lease) is the same bound as timeoutMs: resolveRequestTimeoutMs derives it from this model's own throughput records (local-throughput.js),
// or from the owner's LOCAL_TIMEOUT_MS when set. Without it the call fell to ollama-http.js's fixed default, shorter than a slow lane's real bound.
async function postGenerate({ url, body, timeoutMs, headers, post = postJson, unsupported = THINK_UNSUPPORTED, gpuClass }) {
  const opts = {};
  if (gpuClass) opts.cls = gpuClass; // the arbiter class of this call; none = postJson's own default
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) opts.deadlineMs = timeoutMs;
  const lease = Object.keys(opts).length ? [opts] : [];
  const key = `${url}|${body.model}`;
  const target = `${url}/api/generate`;
  const sent = (body.think && unsupported.has(key)) ? withoutThink(body) : body;
  try {
    return await post(target, sent, timeoutMs, headers, ...lease);
  } catch (e) {
    if (sent.think && isThinkUnsupportedError(e)) {
      unsupported.add(key);
      return post(target, withoutThink(sent), timeoutMs, headers, ...lease);
    }
    throw e;
  }
}

// Test seam (step 1 of 4): a test installs a stub with setCallStubForTest(fn) and call()/callOnce() return its result instead of reaching
// postGenerate. A later step adds the guard that makes call()/callOnce() refuse (the error says "refused") under the test runner when no stub is
// installed; this step adds no guard, so callers that never install a stub behave exactly as before. Nothing here reads OLLAMA_URL.
let callStub = null;
function setCallStubForTest(fn) {
  if (typeof fn !== 'function') throw new TypeError('setCallStubForTest requires a function');
  callStub = fn;
}
function clearCallStubForTest() {
  callStub = null;
}

async function callOnce({ prompt, images, think = true, temperature = 0.4, numCtx, numPredict = 1200, repeatPenalty, format, model, timeoutMs, source, allowSideFindings = true, allowAmplification = false, conceptId = null, post, gpuClass, consumer, taskId, taskClass } = {}) {
  if (callStub) return await callStub(arguments[0] || {});
  // Forge exclusion (2026-10-14): never START a model call while PromptForge's comfyui-lease is held -- it would reload the model
  // PromptForge just evicted. Checked here, before any prompt building, in-flight lock or network I/O. See gpu-guard.js ForgePauseError.
  // A lease may be scoped to certain endpoints (gpu-guard.js leaseHeldFor): only a call to a leased card is refused, the other cards' lanes carry on.
  if (gpuGuard.forgePauseEnabled() && gpuGuard.leaseHeldFor(OLLAMA_URL)) throw new gpuGuard.ForgePauseError();
  // Pipeline-wide side-finding capture (2026-09-05, see side-finding.js's own header):
  // tell the model the SIDE-FINDING: convention exists, unless this specific call needs
  // clean/parseable-only output (allowSideFindings: false -- set by known strict-schema
  // callers: brain_dump_sort's classify pass, digest-verdict parsing, decompose's JSON
  // response, path-prefetch-resolve) OR the call is already grammar-constrained
  // (`format` set) -- a constrained decode literally cannot emit free text, so the
  // instruction would just be wasted prompt tokens.
  let effectivePrompt = (allowSideFindings && !format) ? injectSideFindingInstruction(prompt) : prompt;
  // Incident Amplification (2026-09-08, see incident-amplification-marker.js's own
  // header): unlike SIDE-FINDING, this is opt-in (default false) -- it's a heavier,
  // deliberate action (a real broad grep sweep + N filed brain-dump entries), not a cheap
  // flag, so it shouldn't be prompted on every routine call, only where a caller has
  // explicitly opted in (the Chat panel).
  if (allowAmplification && !format) effectivePrompt = injectAmplificationInstruction(effectivePrompt);
  // Concept-build self-report (2026-09-06, see concepts.js's own header): only injected
  // when the CALLER opted this specific task into concept tracking (conceptId set) --
  // unlike side-finding, never on by default, since this is a deliberate audit tag, not
  // a general-purpose channel.
  if (conceptId && !format) effectivePrompt = injectConceptBuildInstruction(effectivePrompt);
  const datedPrompt = `${currentDateLine()}\n\n${effectivePrompt}`;
  const promptTokens = estimateTokens(datedPrompt);

  // 2026-10-24 (rx580, change_review): the plan budget for a >10000-char diff is 6000-8000 tokens from the FIRST call; at ~16 tok/s that is
  // ~375 s against the 300 s ceiling, so it timed out every time the model used it (one task ran 8 cycles, ~2 h). The retry clamp below only
  // limits ESCALATED budgets, so cap the one actually sent. Skipped when the caller or operator chose the timeout on purpose, and when no
  // rate has been recorded for this endpoint+model (DEFAULT_TPS is a guess for a cold machine).
  if (!timeoutMs && !ENV_TIMEOUT_MS_OVERRIDE) {
    const recordedTps = localThroughput.getTokensPerSecond(resolveInstancesDir(), OLLAMA_URL, model || MODEL);
    if (recordedTps !== localThroughput.DEFAULT_TPS) {
      const capped = capNumPredictToFit({ numPredict, promptTokens, tokensPerSecond: recordedTps, ceilingMs: perCallCeilingMs() });
      if (capped !== numPredict) {
        console.warn(`[local-client] num_predict capped to fit the per-call ceiling | requested=${numPredict} sent=${capped} rate=${Math.round(recordedTps * 10) / 10}tok/s promptTokens=${promptTokens} source=${source || 'none'}`);
        numPredict = capped;
      }
    }
  }

  const resolvedNumCtx = pinNumCtx(numCtx, gpuCapacity.resolveNumCtx({ estimatedTokens: promptTokens, numPredict }), source);

  const options = { num_ctx: resolvedNumCtx, num_predict: numPredict, temperature };
  if (repeatPenalty) options.repeat_penalty = repeatPenalty;
  const laneBatch = gpuCapacity.laneNumBatch();
  if (laneBatch) options.num_batch = laneBatch; // this lane's own prompt-processing batch (lanes registry numBatch)
  // Optional, env-set only (LOCAL_MODEL_NUM_THREAD / LOCAL_MODEL_NUM_GPU): added only when defined, so unset leaves the request body exactly as before.
  if (LOCAL_MODEL_NUM_THREAD !== undefined) options.num_thread = LOCAL_MODEL_NUM_THREAD;
  if (LOCAL_MODEL_NUM_GPU !== undefined) options.num_gpu = LOCAL_MODEL_NUM_GPU;

  const body = { model: model || MODEL, prompt: datedPrompt, think, stream: false, keep_alive: KEEP_ALIVE, options };
  // Grammar-constrained decoding. When `format` is set ("json", or a full JSON-schema object),
  // Ollama restricts the sampler to tokens valid for that grammar, so a malformed or
  // markdown-fenced response is *unrepresentable* rather than merely discouraged in the prompt.
  // This is the structural replacement for "Output ONLY the draft JSON"-style instructions that
  // the model is documented to ignore (Docs/agents/local-delegation.md — a real state_targets
  // implement draft came back ```json-fenced despite that exact instruction). The constraint
  // applies only to `response`; the `thinking` trace is left unconstrained.
  if (format) body.format = format;
  // Vision call (lib/task-images.js): base64 pictures the model should look at. Ollama's /api/generate `images` field.
  if (Array.isArray(images) && images.length) body.images = images;

  // In-flight lock (model-inflight-lock.js) -- held for the exact span of the real
  // network call, so agent-manager-common.sh's should_yield_for_model_swap can see "a
  // DIFFERENT model is actively being served right now" and refuse to swap Ollama's
  // resident model out from under it, regardless of what queue/pending/ backlog counts
  // say (see that guard's own updated comment for the race this closes). instancesDir
  // resolving to null (no pipeline env configured -- e.g. a bare unit-test require of
  // this module) just means no lock is taken, same as any other best-effort failure path
  // here.
  const instancesDir = resolveInstancesDir();
  const lockModel = model || MODEL;
  // Residency gate (2026-11-06, owner: never time out a model load, never swap): make sure the model is resident at this call's num_ctx BEFORE the
  // request clock starts; see src/model-resident.js. Skipped with no pipeline env (bare test requires), never throws.
  await ensureResident({ url: OLLAMA_URL, model: lockModel, numCtx: resolvedNumCtx, instancesDir });
  const lockPath = instancesDir ? inflightLock.acquire(instancesDir, lockModel, process.env.AGENT_MANAGER_INSTANCE_ID) : null;
  const resolvedTimeoutMs = timeoutMs || resolveRequestTimeoutMs({ promptTokens, numPredict, instancesDir, model: lockModel });
  // Stable per-worker-lane session id (not per-call) so TokenFold sees these as a
  // continuing session instead of hashing each distinct prompt into its own one-off
  // session -- see postJson's extraHeaders doc for why that continuity is what lets its
  // dictionary bootstrap cost amortize at all across this pipeline's calls.
  const tokenFoldHeaders = { 'X-TokenFold-Session': `agent-manager-${process.env.AGENT_MANAGER_INSTANCE_ID || 'default'}` };
  // Per-task-type dictionary (Grimmethy, 2026-08-21: "Each job type could have it's own
  // folded dictionary") -- one worker lane's session bounces between many different
  // task sources (observability_review, arch_discovery, ...) whose PROMPT TEMPLATES
  // (prompts.js) are each internally consistent but very different from each other;
  // sharing one dictionary across all of them diluted every template's own real
  // repetition into a single mixed pool. `source` is optional (some callers, e.g. the
  // A/B eval harness, don't have a real task) -- falls through to TokenFold's own
  // default/global scope when omitted, same as it always did before this existed.
  if (source) tokenFoldHeaders['X-TokenFold-Scope'] = source;
  // FF-1/1b: stamp who made this call (consumer, task id, task class) for the gateway ledger.
  Object.assign(tokenFoldHeaders, usageHeaders({ consumer, taskId, taskClass, source }));
  try {
    const cpuSample = localCpuSampler.startCallSample();
    const wallStart = Date.now();
    const result = await postGenerate({ url: OLLAMA_URL, body, timeoutMs: resolvedTimeoutMs, headers: tokenFoldHeaders, post, gpuClass });
    const wallSeconds = (Date.now() - wallStart) / 1000;
    const cpuRecord = localCpuSampler.endCallSample(result, cpuSample);
    if (cpuRecord) {
      appendCpuLogRow({
        model: body.model,
        cpu_seconds: cpuRecord.cpuSeconds,
        wall_seconds: wallSeconds,
        eval_count: result.eval_count ?? null,
        prompt_eval_count: result.prompt_eval_count ?? null,
      });
    }
    localThroughput.recordSample(instancesDir, { evalCount: result.eval_count, evalDurationNs: result.eval_duration, endpoint: OLLAMA_URL, model: lockModel });
    emitter.emit('local-model-ready');
    // 2026-08-23, Grimmethy: "we need a way to differentiate 'working' from 'loading'...
    // this isn't the first time a lack of verbosity has caused us confusion" -- Ollama's
    // own response already carries this exact breakdown (load_duration -- time spent
    // loading/reloading the model, e.g. a context-size swap, BEFORE any generation even
    // starts -- separate from prompt_eval_duration and eval_duration), but callOnce()
    // silently discarded it; only reasoning-bench.js's own offline benchmark ever read
    // it. Diagnosing the real Ollama-timeout root cause this session required
    // reconstructing this same signal after the fact from journalctl/ps aux archaeology
    // across a dozen ollama restarts -- this makes it visible directly in the caller's
    // own log (worker-1.log/review-runner.log, via their existing 2>>"$LOG_FILE"
    // redirect) for every real call going forward, no reconstruction needed next time.
    const loadMs = result.load_duration != null ? Math.round(result.load_duration / 1e6) : null;
    const promptEvalMs = result.prompt_eval_duration != null ? Math.round(result.prompt_eval_duration / 1e6) : null;
    const evalMs = result.eval_duration != null ? Math.round(result.eval_duration / 1e6) : null;
    const totalMs = result.total_duration != null ? Math.round(result.total_duration / 1e6) : null;
    console.error(`[local-client] call timing: model=${body.model} source=${source || 'none'} numCtx=${resolvedNumCtx} loadMs=${loadMs} promptEvalMs=${promptEvalMs} evalMs=${evalMs} totalMs=${totalMs}`);
    return result;
  } finally {
    inflightLock.release(lockPath);
  }
}

// 2026-11-10 (HUB0408): register a listener for the 'local-model-ready' event, emitted
// once per successful top-level call or callOnce (never on a thrown error). Returns an
// unsubscribe function that removes the listener, so callers can clean up without keeping
// a reference to the emitter.
function onLocalModelReady(fn) {
  emitter.on('local-model-ready', fn);
  return () => {
    emitter.off('local-model-ready', fn);
  };
}

// 2026-09-18 (pipeline throughput investigation, following the qwen2.5:3b GPU-thrashing
// fix and the resume-loop pacing fix earlier this session): PER_CALL_TIMEOUT_CEILING_MS
// used to stay at 240s specifically (not ollama-http.js's full 300s
// HARD_TIMEOUT_CEILING_MS) because dead-process-check.js's WORKER_ZOMBIE_THRESHOLD_SECONDS
// was, at the time, 1200s (20 min) -- "4 sequential localCall()s per task, each bounded
// by 240s -- worst case 960s, deliberate slack to 1200s," and letting a call float to the
// full 300s would have erased that slack entirely (4*300s = 1200s, zero margin). That
// threshold has since been raised to 1680s (28 min, sized against REVIEW's own worst-case
// chain, the larger of the two -- see dead-process-check.js's own comment), which the
// 240s-specific self-restriction here was never revisited against: 4*300s = 1200s still
// leaves 480s of margin under the current 1680s threshold, the exact same "deliberate
// slack, not zero" property the original 240s choice was protecting. Confirmed live this
// session the 240s ceiling is now genuinely too low, not just theoretically: resolveTimeoutMs's
// OWN formula, at the host's real measured ~36.6 tok/s (local-throughput.js) and a normal
// ~2800-token implement-pass budget (computePlanNumPredict), computes ~261s BEFORE this
// ceiling clamps it down to 240s -- a legitimate, correctly-sized call gets cut off by a
// ceiling that is now the tighter constraint than the zombie-threshold math it was
// standing in for. Raised to match ollama-http.js's own HARD_TIMEOUT_CEILING_MS (300s) --
// i.e. simply stops adding a SECOND, tighter restriction on top of the pipeline's own
// formally documented "nothing should exceed 5 minutes" rule (docs/pipeline-incident-
// 2026-07-19.md), rather than exceeding that rule. A computed timeout can still come in
// BELOW 300s for cheap calls (failing faster, freeing a stuck lane sooner), same as
// before. An explicit LOCAL_TIMEOUT_MS (or the older ORNITH_TIMEOUT_MS name) still
// overrides everything below, same as before this module existed.
const PER_CALL_TIMEOUT_CEILING_MS = 300_000;

// 2026-09-11 (screaminggoatclubmt, "p40 is entirely blocked by ollama timeouts"): the
// 240s ceiling above was sized for the local RTX 3090's throughput. Confirmed live via
// pipeline-history.log: 100% of real worker-p40/worker-reasoning-p40 draft calls hit
// OLLAMA_TIMEOUT at exactly 240000ms once a plan pass needed the 2800-token budget
// (computePlanNumPredict) -- at the P40's real measured ~9.3 tok/s, 2800 tokens of
// generation alone takes ~301s, already past this ceiling before the 2.5x safety
// margin or prompt-eval time. This is structural, not intermittent: a fixed wall-clock
// cap doesn't scale with hardware that is ~3.5x slower. Raised for the P40 endpoint
// specifically (see IS_P40_ENDPOINT above) rather than for every caller, since a
// generously long ceiling on the FAST local GPU would just let a genuinely hung call
// sit for 15 minutes before anyone notices. dead-process-check.js's
// WORKER_ZOMBIE_THRESHOLD_SECONDS has a matching P40-specific exception so a legitimately
// still-generating P40 worker isn't SIGKILL'd mid-call by the watchdog -- the two values
// must be changed together (see that file's own comment on the worst-case chain math).
// A deliberate, named exception to docs/pipeline-incident-2026-07-19.md's formalized
// "nothing in this pipeline should exceed 5 minutes" rule -- that rule was calibrated to
// the local RTX 3090; the P40 VM is a categorically different, ~3.5x slower, physically
// isolated endpoint (see gpu-capacity.js's resolveTimeoutMs hardCeilingMs param for the
// mechanism this passes through). This is the "revisit this reasoning first" the
// incident doc itself requires before exceeding its ceiling, not a silent bump.
const P40_PER_CALL_TIMEOUT_CEILING_MS = 900_000;
const ENV_TIMEOUT_MS_OVERRIDE = require('./client-silence.js').silenceOverrideMs(process.env);

// The per-call ceiling this endpoint's calls run under: one place, so the timeout above and the truncation escalation below cannot drift apart.
function perCallCeilingMs() {
  return IS_SLOW_ENDPOINT ? P40_PER_CALL_TIMEOUT_CEILING_MS : PER_CALL_TIMEOUT_CEILING_MS;
}

function resolveRequestTimeoutMs({ promptTokens, numPredict, instancesDir, model }) {
  if (ENV_TIMEOUT_MS_OVERRIDE) return ENV_TIMEOUT_MS_OVERRIDE;
  const tokensPerSecond = localThroughput.getTokensPerSecond(instancesDir, OLLAMA_URL, model);
  return gpuCapacity.resolveTimeoutMs({
    promptTokens,
    numPredict,
    tokensPerSecond,
    ceilingMs: perCallCeilingMs(),
    hardCeilingMs: IS_SLOW_ENDPOINT ? P40_PER_CALL_TIMEOUT_CEILING_MS : undefined,
  });
}

// Calls the local model once, retrying up to maxRetries times if the degenerate-output
// detector fires — per the doc, degeneracy is usually a transient inference-state glitch
// that self-heals on a later call with identical input, not a stable property of the
// prompt.
//
// opts.allowEmpty: several prompt templates (archDiscoveryImplementPrompt,
// deepDiveImplementPrompt, archImportImplementPrompt, projectSearchImplementPrompt --
// see prompts.js) explicitly instruct the local model to "output the empty string and
// nothing else" when there is genuinely nothing to report, rather than force a
// fabricated candidate. Without this flag, detectDegenerate's 'empty' check can't tell
// that apart from a real empty-output failure, so a correct "nothing applies here"
// response burned 3 attempts (all correctly empty) before permanently blocking the task
// with "Implement pass degenerate: empty" -- confirmed live 2026-08-16: 64 of 181
// blocked tasks, the single largest group in queue/blocked/, were exactly this -- the
// local model
// following its own instructions, not a model or resource problem.
// 2026-08-23, Grimmethy: "Why are 17 tasks sitting in review instead of being processed
// fully?" -- traced to review-runner's majorityVote() aborting its ENTIRE 3-vote call the
// instant the FIRST vote's callOnce() throws (a real network/timeout error, not a
// degenerate-content retry, which this loop already handled) -- confirmed live: 59 of the
// last 62 review attempts failed this way, each report showing only ONE timeout even
// though up to 3 votes were supposed to run, because the very first one killed the whole
// attempt before the other two ever got a chance. This loop already retries maxRetries
// times for a bad-content (degenerate) response; a hard network failure got zero retry
// benefit at all, propagating immediately on attempt 0 regardless of maxRetries. Now a
// hard failure is retried exactly the same as a degenerate one -- lastError is tracked
// separately from lastDegenerate so, if every attempt hard-fails with no usable response
// at all, the real error still propagates (existing callers -- draft's infra-requeue
// regex match, review-runner's own equivalent -- depend on receiving a real thrown Error
// with the actual message, e.g. "Ollama request timed out...", not a swallowed one).
// 2026-09-06: logDegenerateAudit's very first real production data (the mechanism it
// was built to enable) showed this loop's blind spot immediately -- two brain-dump-
// spawned adhoc plan passes each hit doneReason:"length" on ALL 3 attempts with
// evalCount === numPredict every single time, identically. Unlike the other degenerate
// classes (empty/repeated-character/non-ascii-gibberish/repetition-loop), which the
// module doc above correctly calls "usually a transient inference-state glitch" worth
// retrying unchanged, a numPredict ceiling is not transient: the SAME ceiling on the
// SAME prompt reproduces the SAME cutoff deterministically, so retrying identically
// burns the entire retry budget for zero chance of success. Escalating numPredict
// (not numCtx -- resolveNumCtx already ignores numPredict and returns the fixed
// PINNED_NUM_CTX/24576 regardless, so there is always ample headroom left for a
// bigger numPredict on the same prompt) on a truncated retry gives a REAL chance the
// next attempt actually completes, at the same latency cost the identical-retry
// approach was already paying either way.
const TRUNCATION_RETRY_MULTIPLIER = 2;
const TRUNCATION_RETRY_NUM_PREDICT_CEILING = 8000;

// 2026-10-24 (rx580 lane, 66 truncated plan calls in one day, every one stopped at its numPredict with a ~1k-token prompt): the escalation above
// doubled 1400 -> 2800 -> 5600, but at the lane's ~16 tok/s a 5600-token generation takes ~350 s and the per-call ceiling is 300 s, so attempts 3-5
// were all OLLAMA_TIMEOUT and a doomed task held the lane ~20 min before ending 'Plan pass degenerate: truncated' (same class as the P40 incident in
// gpu-capacity.js resolveTimeoutMs). The largest numPredict that can finish inside the ceiling at a MEASURED rate: 90% of the ceiling, less prefill
// at the 150 tok/s floor gpu-capacity.js uses, times tokens/s. Pure; 0 when the budget is spent before generation could start.
function maxNumPredictThatFits({ promptTokens = 0, tokensPerSecond, ceilingMs }) {
  const generationSeconds = (ceilingMs * 0.9) / 1000 - promptTokens / 150;
  return Math.max(0, Math.floor(generationSeconds * tokensPerSecond));
}

// How many HARD failures (timeout, connection refused, HTTP 5xx -- anything that makes callOnce() throw) one call() may absorb. Kept
// separate from `maxRetries`, which now bounds only attempts that returned a response: 2026-10-16, a plan call on the P40 hit an HTTP 500,
// then a 427 s timeout, and its first real response (truncated at numPredict 1400) arrived on attempt 3 -- the loop was over, so the
// truncation escalation below (numPredict x2, think off) never got to run and the task was recorded as 'Plan pass degenerate: truncated'.
// Equal to maxRetries + 1, i.e. exactly the attempts a call that never gets any response has always made.
function hardFailureAllowance(maxRetries) {
  return maxRetries + 1;
}

// A numPredict the call can actually finish inside the per-call ceiling at a recorded rate: unchanged when it already fits, and unchanged when
// the fit would drop below this floor (a prompt whose prefill alone spends most of the budget -- a uselessly short output is worse than a long wait).
const MIN_CAPPED_NUM_PREDICT = 1024;
function capNumPredictToFit({ numPredict, promptTokens = 0, tokensPerSecond, ceilingMs }) {
  const fit = maxNumPredictThatFits({ promptTokens, tokensPerSecond, ceilingMs });
  if (numPredict <= fit || fit < MIN_CAPPED_NUM_PREDICT) return numPredict;
  return fit;
}

// HUB0280-02: stages whose callers already write their own model_calls row (src/local-draft.js, src/lib/implement-critique.js,
// src/local-agentic-write-draft.js, src/research-agentic-draft.js); call() skips these so a model call is recorded exactly once.
const CALLER_RECORDED_STAGES = ['plan', 'implement', 'implement-retry', 'critique', 'revise', 'agentic-write'];

// Best-effort row in model_calls for a call whose caller does not record it (reviewer votes, needs-clarification triage votes). The model
// label is the call's model or this module's default; latency covers the whole call including retries while the token counts are the final
// attempt's, as on the plan/implement rows. Never throws.
function recordUnrecordedCall(opts, startedAt, latencyMs, result) {
  try {
    if (!opts || typeof opts.taskId !== 'string' || !opts.taskId) return;
    if (typeof opts.stage !== 'string' || !opts.stage || CALLER_RECORDED_STAGES.includes(opts.stage)) return;
    if (!result || result.degenerate) return;
    require('./model-stats-client.js').recordCall({
      taskId: opts.taskId, stage: opts.stage, model: opts.model || MODEL, startedAt, latencyMs, result, source: opts.source || null,
    });
  } catch (e) {
    console.warn(`[local-client] model_calls record failed for ${opts && opts.taskId} (non-fatal): ${e && e.message}`);
  }
}

async function call(opts, maxRetries = 2) {
  if (callStub) return await callStub(opts);
  const startedAt = new Date().toISOString();
  const startMs = Date.now();
  const result = await callUnrecorded(opts, maxRetries);
  recordUnrecordedCall(opts, startedAt, Date.now() - startMs, result);
  return result;
}

async function callUnrecorded(opts, maxRetries = 2) {
  let lastDegenerate = null;
  let lastError = null;
  // Every HARD failure that preceded a successful response, in order. Attached to the success result below so the caller can tell
  // "first attempt timed out, retry worked" from "everything was fine" -- previously the first error survived only in the audit log.
  const priorHardFailures = [];
  let gotAnyResponse = false;
  let callOpts = opts;
  let responses = 0;
  let hardFailures = 0;
  const maxHardFailures = hardFailureAllowance(maxRetries);
  for (let attempt = 0; responses <= maxRetries && hardFailures < maxHardFailures; attempt++) {
    let result;
    try {
      result = await callOnce(callOpts);
    } catch (e) {
      if (gpuGuard.isForgePause(e)) throw e;   // not a failure: no retry, no hard-failure audit (the lease is still held on every attempt)
      if (e && e.code === 'model-unavailable') throw e;   // the arbiter holds the load (src/model-resident.js): a retry would only be refused again
      lastError = e;
      hardFailures += 1;
      priorHardFailures.push({
        attempt: attempt + 1, code: e.code || null, message: String(e.message || e).slice(0, 300),
        statusCode: e.statusCode, timeoutMs: e.timeoutMs, nodeCode: e.nodeCode,
      });
      logHardFailureAudit({
        source: opts.source, taskId: opts.taskId, stage: opts.stage, attempt: attempt + 1, maxRetries,
        model: opts.model || MODEL, code: e.code || null, message: String(e.message || e).slice(0, 300),
        timeoutMs: e.timeoutMs, statusCode: e.statusCode, nodeCode: e.nodeCode, think: callOpts.think,
      });
      continue;
    }
    gotAnyResponse = true;
    responses += 1;
    // Extract any SIDE-FINDING: block(s) BEFORE degenerate-detection judges the response,
    // so a response that's otherwise degenerate/empty except for a stray finding isn't
    // misjudged either way, and so the caller's own downstream RESOLUTION:/JSON parsing
    // never sees the raw marker text.
    if (opts.allowSideFindings !== false && result.response && result.response.includes('SIDE-FINDING:')) {
      const { cleanText, findings } = extractSideFindings(result.response);
      result = { ...result, response: cleanText };
      if (findings.length) {
        const pipelineDir = resolvePipelineDir();
        for (const finding of findings) {
          writeSideFindingInbox(finding, { source: opts.source, taskId: opts.taskId, stage: opts.stage, pipelineDir });
        }
      }
    }
    if (opts.allowAmplification && result.response && result.response.includes('AMPLIFY:')) {
      const { cleanText, requests } = extractAmplificationRequests(result.response);
      result = { ...result, response: cleanText };
      if (requests.length) {
        const pipelineDir = resolvePipelineDir();
        for (const req of requests) {
          runAmplificationSweep({
            rootCauseSummary: req.rootCauseSummary, query: req.query, dir: req.dir,
            excludeFiles: req.exclude, pipelineDir, source: opts.source, taskId: opts.taskId,
          });
        }
      }
    }
    if (opts.conceptId && result.response && result.response.includes('CONCEPT-BUILD:')) {
      const { cleanText, report } = extractConceptBuildReport(result.response);
      result = { ...result, response: cleanText };
      if (report) {
        recordConceptBuildTally(resolvePipelineDir(), opts.conceptId, report.kind);
      }
    }
    const degenerate = detectDegenerate(result.response, { allowEmpty: opts.allowEmpty, doneReason: result.done_reason, isDraft: opts.isDraft });
    if (!degenerate) return { ...result, degenerate: null, attempts: attempt + 1, priorHardFailures: priorHardFailures.slice() };
    lastDegenerate = degenerate;
    // Logged for THIS attempt, not just once the whole call gives up -- so a later
    // investigation can see the retry PATTERN (e.g. all 3 attempts hit numPredict
    // identically vs. attempt 1 empty then 2-3 truncated), not just the final verdict
    // task.blockedReason alone preserves today.
    logDegenerateAudit({
      source: opts.source, taskId: opts.taskId, stage: opts.stage, attempt: attempt + 1, maxRetries,
      model: opts.model || MODEL, numPredict: callOpts.numPredict, doneReason: result.done_reason,
      degenerate, promptEvalCount: result.prompt_eval_count, evalCount: result.eval_count,
      // Whether THIS attempt asked for reasoning: the think-off retry below could not be verified from the log before (2026-10-16: 3090 attempts 2
      // and 3 still hit their ceiling with evalCount == numPredict and nothing recorded about think).
      think: callOpts.think,
    });
    if (degenerate === 'truncated' && callOpts.numPredict) {
      const escalated = Math.min(
        Math.round(callOpts.numPredict * TRUNCATION_RETRY_MULTIPLIER),
        TRUNCATION_RETRY_NUM_PREDICT_CEILING,
      );
      let retryable = true;
      if (escalated > callOpts.numPredict) {
        let nextNumPredict = escalated;
        // Only against a rate this endpoint+model has actually recorded: DEFAULT_TPS is a guess for a cold machine and must not shrink the ladder.
        const measuredTps = localThroughput.getTokensPerSecond(resolveInstancesDir(), OLLAMA_URL, opts.model || MODEL);
        if (measuredTps !== localThroughput.DEFAULT_TPS) {
          const fits = maxNumPredictThatFits({ promptTokens: result.prompt_eval_count || 0, tokensPerSecond: measuredTps, ceilingMs: perCallCeilingMs() });
          nextNumPredict = Math.min(escalated, fits);
          // Nothing bigger can finish in time: another call would only time out, so hand back the truncated result now.
          if (nextNumPredict <= callOpts.numPredict) retryable = false;
        }
        if (retryable) callOpts = { ...callOpts, numPredict: nextNumPredict };
      }
      // 2026-09-14, root-caused against a real blocked backlog (21 tasks, every one
      // truncated with ZERO visible characters -- confirmed via model_calls: eval_count
      // present, response empty): doneReason:'length' with no real content at all means
      // <think> reasoning ate the WHOLE budget before any visible answer, not that a
      // real answer got cut short partway. Escalating numPredict alone doesn't
      // reliably fix this -- observability-fix-ac-37's own history shows numPredict
      // already escalated 1400 -> 2800 -> 5600 across 3 attempts and STILL came back
      // truncated at 0 chars, because a runaway reasoning chain just keeps consuming
      // whatever budget it's given rather than converging. Mirrors the ALREADY-PROVEN
      // implNoThink pattern (local-draft.js's computeImplementBudget: think disabled
      // outright for pipeline_forensics/pipeline_debrief, sources where reasoning was
      // found not to help) -- but scoped precisely to the confirmed failure signature
      // (truncated + zero real content) rather than a blanket per-source list, so it
      // only touches the exact case that needs it and never a partial-but-real
      // truncation that might still be benefiting from the reasoning already spent.
      if (callOpts.think && !(result.response || '').trim()) {
        callOpts = { ...callOpts, think: false };
      }
      if (!retryable) break;
    }
  }
  // Only propagate the hard error if NO attempt ever got a real response, degenerate or
  // not -- a degenerate response on an earlier attempt followed by a hard failure on a
  // later retry is still a real, legitimate degenerate outcome, not an infra failure.
  if (!gotAnyResponse && lastError) throw lastError;
  return { response: '', thinking: '', degenerate: lastDegenerate, attempts: responses + hardFailures };
}

// Majority-vote helper for qualitative judgment calls. Runs the SAME prompt `n` times
// at low temperature and returns the majority verdict, requiring an ABSOLUTE count of
// agreeing REAL (non-degenerate) votes (`minAgreeing`), not a relative comparison of
// two buckets that can both be small — that relative-comparison bug once let 1 genuine
// verdict + 2 degenerate "unclear" votes pass as a confident 1-0 consensus.
// 2026-08-24: model/numCtx/numPredict added -- previously silently dropped, so a
// model-profile-registry.js profile naming a specific model/context/output-length had no
// way to actually reach a vote (majorityVote is the only caller of call() review-task.js
// uses). All three are plain pass-throughs to the same-named callOnce() options this
// function's own internal call() already accepts; omitted entirely (undefined) preserves
// today's exact behavior (call()'s own defaults / this module's MODEL const) for every
// existing caller that doesn't pass them.
// allowSideFindings:false -- a majorityVote() is always a BINARY CLASSIFIER (CONFIRM/DENY,
// APPROVE/REJECT), never an exploratory pass, so the SIDE-FINDING: channel is pure noise
// here: the vote model free-associates commentary about its own prompt instead of voting.
// Confirmed live -- the entire needs_clarification_triage brain-dump family (serials
// 644-669, all taskId:null, serial 644 "Different Scope" dedup-counted to 406, several
// promoted to dud tasks against already-resolved work; two even echoed the instruction's
// own "<1-3 sentences of detail>" placeholder verbatim). false suppresses BOTH the prompt
// injection and the response extraction. Real problems with what's being voted on go
// through the verdict itself (a REJECT reason), not a side-finding.
// taskId/stage are still threaded through for call()'s hard-failure-audit log
// (logHardFailureAudit keys off opts.taskId).
// JSON schema for a vote verdict, passed as `format` on each majorityVote() call (grammar-constrained decoding). Exported so tests can assert on it.
const VOTE_FORMAT = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['APPROVE', 'REJECT'] },
    reasoning: { type: 'string' },
  },
  required: ['verdict', 'reasoning'],
};

// The default schema asks for APPROVE or REJECT. A classifier that reads other words (CONFIRM, DENY) gets those words asked for, or
// the model is forced to answer APPROVE/REJECT and its real verdict is left to be guessed from the reasoning.
function voteFormatFor(format, classify) {
  const markers = classify && classify.markers;
  if (format !== VOTE_FORMAT || !markers) return format;
  return { ...VOTE_FORMAT, properties: { ...VOTE_FORMAT.properties, verdict: { type: 'string', enum: markers } } };
}

async function majorityVote({ prompt, classify, n = 3, minAgreeing = 2, format = VOTE_FORMAT, temperature = 0.2, source, model, numCtx, numPredict, taskId, stage, determinism = true, contextIsolation = true }) {
  // 2026-12-07: the defaults are TRUE because every caller of THIS majorityVote is the local model path, which the tri-state rule (34e579fa6)
  // itself says declares both properties. With null defaults no caller passed them, so every vote was excluded: 0/3 real votes on every
  // review, staleness flag, auto-confirm and triage vote since 2026-12-05 08:43. A caller that cannot vouch for a vote passes false or null.
  const votes = [];
  const excludedVotes = [];
  // Every vote records who cast it (feature cloud-agent-pool, FF-2b): provider 'cloud' when this process's OLLAMA_URL is a cloud-providers gateway (src/lanes.js isCloudEndpoint),
  // else 'ollama', and the model the pass used (call()'s own `model || LOCAL_MODEL` rule). Two keys added; nothing existing is renamed or reordered, and readers that ignore them are unaffected.
  const voteProvider = isCloudEndpoint(OLLAMA_URL) ? 'cloud' : 'ollama';
  const voteModel = model || MODEL || null;
  const voteErrors = [];
  for (let i = 0; i < n; i++) {
    let result;
    try {
      result = await call({ prompt, think: false, format: voteFormatFor(format, classify), temperature, source, model, numCtx, numPredict, taskId, stage, allowSideFindings: false }, 1);
    } catch (e) {
      if (gpuGuard.isForgePause(e)) throw e;   // the Forge family took the GPU mid-vote: abandon the whole vote (never tally the partial one)
      // This ONE vote hard-failed (e.g. a network timeout that survived call()'s own
      // retry above) -- must not abort the other n-1 votes, which may well succeed under
      // exactly the same slow-but-not-dead conditions. See this function's own 2026-08-23
      // header note: 59 of the last 62 real review attempts failed this way, each
      // discarding whatever votes DID land because the first failure killed the whole
      // majorityVote() call outright.
      console.warn(`[local-client] majorityVote: vote ${i + 1}/${n} hard-failed: ${e.message}`);
      voteErrors.push(e.message);
      continue;
    }
    if (result.degenerate) continue;
    const verdict = classify(result.response);
    if (!verdict) continue;
    
    // Tri-state capability check: if the worker fails to declare both determinism and
    // context-isolation as true, exclude this vote from the tally. A vote without these
    // guarantees could be non-deterministic or from an unverified source, undermining the
    // voting mechanism's correctness. The local model path (standard worker) declares
    // both as true; any caller that cannot verify these properties passes null, which
    // triggers exclusion.
    const vote = { verdict, response: result.response, provider: voteProvider, model: voteModel, determinism, contextIsolation };
    if (determinism !== true || contextIsolation !== true) {
      excludedVotes.push({ sampleIndex: i, vote });
      continue;
    }
    votes.push(vote);

    // Early-exit once any verdict has mathematically already secured minAgreeing votes
    // -- no remaining vote can change the outcome (adding to a losing verdict's tally, or
    // starting a fresh one, can never overtake a count that's already >= minAgreeing out
    // of n total). 2026-08-23, Grimmethy: "Are there opportunities to make the actual
    // review more efficient?" -- the common 2-of-3-agree case was still always paying for
    // a full 3rd real generation call whose result could never change the verdict, pure
    // wasted GPU time on every single review. Safe for any n/minAgreeing combination, not
    // just the default 3/2 -- a verdict's own count can only ever go UP as more votes
    // come in, never down, so "already >= minAgreeing" is a permanent, not provisional,
    // fact once observed.
    const earlyCounts = {};
    for (const v of votes) earlyCounts[v.verdict] = (earlyCounts[v.verdict] || 0) + 1;
    if (Object.values(earlyCounts).some((c) => c >= minAgreeing)) break;
  }

  // Only when EVERY vote hard-failed (zero real responses of any kind, not even a
  // degenerate one) is this a genuine infra failure rather than a legitimate "no
  // consensus reached" outcome -- rethrow so the caller's existing infra-requeue
  // detection (the same real-error-message match draft's own path already relies on)
  // still catches it, instead of silently reporting a false "inconclusive" verdict for
  // what was actually zero real votes cast.
  if (voteErrors.length === n) {
    throw new Error(voteErrors[voteErrors.length - 1]);
  }

  const tally = {};
  for (const v of votes) tally[v.verdict] = (tally[v.verdict] || 0) + 1;

  let winner = null;
  let winnerCount = 0;
  for (const [verdict, count] of Object.entries(tally)) {
    if (count > winnerCount) {
      winner = verdict;
      winnerCount = count;
    }
  }

  return {
    verdict: winnerCount >= minAgreeing ? winner : null,
    confident: winnerCount >= minAgreeing,
    votes,
    realVoteCount: votes.length,
    requestedVotes: n,
    voteErrors,
    excludedVotes,
  };
}

module.exports = { setCallStubForTest, clearCallStubForTest, call, callOnce, CALLER_RECORDED_STAGES, hardFailureAllowance, majorityVote, VOTE_FORMAT, detectDegenerate, logDegenerateAudit, logHardFailureAudit, KEEP_ALIVE, NEVER_EXPIRE, maxNumPredictThatFits, capNumPredictToFit, PER_CALL_TIMEOUT_CEILING_MS, P40_PER_CALL_TIMEOUT_CEILING_MS, IS_P40_ENDPOINT, IS_SLOW_ENDPOINT, postGenerate, isThinkUnsupportedError, THINK_UNSUPPORTED, resolveRequestTimeoutMs, computeLoadContext, CPU_CONTENTION_LOAD_RATIO_THRESHOLD, onLocalModelReady };

// CLI: node local-client.js <request.json>
// request.json: { prompt, think, temperature, numCtx, numPredict, repeatPenalty, maxRetries,
//                 format, mode: "single" | "majority-vote", classifyMarkers: [string, ...] }
//   format: "json" (or a JSON-schema object) grammar-constrains the response — use for passes
//           that must emit pure JSON (e.g. the state_targets implement pass drafting index.json).
// Writes the JSON result to stdout.
if (require.main === module) {
  const fs = require('fs');
  const requestPath = process.argv[2];
  if (!requestPath) {
    console.error('usage: node local-client.js <request.json>');
    process.exit(1);
  }
  const req = JSON.parse(fs.readFileSync(requestPath, 'utf8'));

  (async () => {
    try {
      if (req.mode === 'majority-vote') {
        const markers = req.classifyMarkers || [];
        const minReasoningChars = req.minReasoningChars || 0;
        const classify = require('./lib/vote-marker.js').voteClassifier(markers, minReasoningChars);
        const result = await majorityVote({ ...req, classify });
        process.stdout.write(JSON.stringify(result));
      } else {
        const result = await call(req, req.maxRetries ?? 2);
        process.stdout.write(JSON.stringify(result));
      }
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
  })();
}
