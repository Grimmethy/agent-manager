'use strict';

// The pipeline's worker lanes -- ONE per GPU endpoint, named for the GPU (worker-3090, worker-p40, worker-rx580).
//
// Replaces the old worker-1 / worker-reasoning / worker-p40 / worker-reasoning-p40 layout
// (2026-09-19, Grimmethy: "merge worker and reasoning... just turn them into GPU lanes. The lane
// name should be the GPU that is running it. All tasks are just tasks that get picked up based on
// the priority list."). The reasoning/worker split existed to route high-tier work to a different
// model; with every lane on a local model the only real difference is the GPU. Lane identity used
// to be hard-coded separately in launch.sh, dead-process-check.js and the dashboard; this is now
// the single definition all of them read.
//
// 2026-10-17 (Grimmethy, on adding a third GPU -- grimm's RX 580 8 GB -- "we should look into refactoring how
// they are handled so that this process is smoother in the future rather than needing boutique coding every
// time"): lanes are now DATA. Adding a GPU is one entry in the lanes registry file; no code, no new special case.
//
// Where lanes come from, in order:
//   1. the host lane, named from AGENT_MANAGER_LOCAL_GPU, else the first `nvidia-smi` GPU
//      ("NVIDIA GeForce RTX 3090" -> 3090), else 'local'. Always present. local:true, preempt:'always'.
//   2. the legacy P40 lane `worker-p40`, when AGENT_MANAGER_P40_OLLAMA_URL and AGENT_MANAGER_P40_MODEL are both set
//      (kept so existing installs behave exactly as before; it can also be declared in the registry, which then wins).
//   3. every entry of the lanes registry: the JSON file at AGENT_MANAGER_LANES_PATH (default <repo>/lanes.json, absent =
//      none). See lanes.example.json and docs/agents/lanes.md. An entry with the id of an earlier lane REPLACES it.
//
// Registry entry: { gpu (required slug), ollamaUrl (required), model (required), id?, enabled?, preempt?, taskClasses?, profession? }
//   id          default `worker-${gpu}`; must match /^worker-[a-z0-9]+$/.
//   enabled     false skips the entry (kept in the file but not launched).
//   preempt     'always' | 'age-gated' | 'never' (default 'never'): whether an interactive chat turn may kill this lane's
//               in-flight call. The chat only takes over the HOST GPU (2026-09-21, "only take over the 3090. P40 should remain
//               in action"), so every registry lane -- a different endpoint -- defaults to never.
//   slow        true marks a categorically slower endpoint (the P40 is the model case): its calls get the longer per-call timeout
//               ceiling (local-client.js / local-tool-client.js) and the longer watchdog zombie threshold (dead-process-check.js), so a
//               legitimately still-generating lane is not killed mid-call. Default false. The legacy P40 lane is slow.
//   reviewer    optional boolean (default false): also run a REVIEW daemon on this lane's GPU (reviewer-<gpu>, src/review-runner.sh). The host lane always
//               has the plain `reviewer`; the legacy P40 lane reads AGENT_MANAGER_P40_REVIEWER=true. Two reviewers share queue/review/ through per-item claims.
//   numBatch    optional whole number 32..8192: the prompt-processing batch (num_batch) this lane's calls use -> AGENT_MANAGER_LANE_NUM_BATCH. Measured
//               on the RX 580: default 26 tok/s prompt processing, 1024 -> 178 tok/s.
//   numCtx      optional whole number 2048..131072: the ONE context window (num_ctx) this lane's calls use, for a card that cannot hold the
//               pipeline's default pin (49152, sized for the 24 GB cards). Becomes AGENT_MANAGER_LANE_NUM_CTX in the lane's env
//               (gpu-capacity.js reads it). Measured on an 8 GB RX 580 with qwen3-vl:8b: 49152 -> 10.6 tok/s at 80% GPU, 16384 -> 26.2 tok/s at 100%.
//   provider    optional 'ollama' (default, today's behaviour) | 'cloud'. A 'cloud' lane's ollamaUrl is the cloud-providers gateway (an
//               Ollama-compatible endpoint that forwards to a cloud model), not a GPU. It is EXPLICIT and BOUNDED: it takes an OPTIONAL
//               taskClasses allowlist (absent or null = any task source; a non-empty array = an allowlist; an empty array or non-array drops the entry), preempt must be 'never',
//               and it cannot run a reviewer daemon. numCtx/numBatch are ignored (they describe a GPU); a cloud lane's context budget is
//               `contextTokens` instead (whole number 8192..1000000, default 80% of the model's real window (800000 for a Claude 5.x model, 160000 otherwise) -> AGENT_MANAGER_LANE_NUM_CTX). A cloud lane carries provider:'cloud'
//               and cloud:true on its lane object; ollama lanes keep their exact shape (those keys are absent, read them as false).
//               'script' (2026-11-02): a lane whose work is a SCRIPT HANDLER (src/script-handler-registry.js), not a model draft -- ollamaUrl is the service the script
//               talks to (the GPU broker for the llm-tuner), `model` is optional (default 'script'). Bounded like a cloud lane (a non-empty taskClasses allowlist is REQUIRED, preempt
//               'never', no reviewer, numCtx/numBatch ignored) and carries provider:'script' and script:true; it is never probed, leased or offered to chat.
//   taskClasses optional allowlist of task SOURCE names (brain_dump_sort, change_review, ...). Absent = the lane claims any
//               task (today's behaviour for the host and P40 lanes). Present = the claim loop (next-claimable-task.js) only
//               offers this lane tasks of those sources, so a small GPU can be given only the work that fits it. A task
//               explicitly pinned to the lane (operator action) still wins. An EMPTY list is invalid (a lane that can claim
//               nothing is a misconfiguration, not a feature) and drops the entry.
//   profession optional slug matching /^[a-z0-9-]+$/ (the lane's profession group on the Workers tab). Absent = the lane gets no profession row; nothing else changes.
//
//   reviews    optional boolean on a cloud lane (default true; absent on ollama and script lanes). It is carried on the lane object;
//               nothing reads it yet. A non-boolean value drops the entry.
//
// FAIL CLOSED: a malformed file, or an entry missing a required field / with a bad id, URL, preempt or taskClasses, never
// creates a lane (and never widens one); the problem goes to stderr once per process and every other lane carries on.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { tierFromModel } = require('./capability-ledger.js');
const { readWorkerModelOverrides } = require('./worker-model-override.js');
const { readOneShotEntries } = require('./one-shot-lane-entries.js');

const REPO = path.resolve(__dirname, '..');
const LANE_ID_RE = /^worker-[a-z0-9]+$/;
const PROFESSION_RE = /^[a-z0-9-]+$/;
const PREEMPT_MODES = ['always', 'age-gated', 'never'];
const PROVIDERS = ['ollama', 'cloud', 'script'];
// contextTokens (cloud lanes only, 2026-12-02): the context budget the agentic loop's forced-summary check uses on a cloud lane
// (local-tool-client.js compares its token estimate with PINNED_NUM_CTX, which gpu-capacity.js reads from AGENT_MANAGER_LANE_NUM_CTX).
// Without it a cloud lane inherited the local 24 GB card's 49152 pin, so every cloud agentic pass whose prompt starts at 24-43k tokens was
// forced to wrap up after 2-10 turns (pipeline-history context-budget rows, 2026-12-02) and the pass ended as 'budget-exhausted' or
// 'infra-error'. The gateway ignores num_ctx, so this only moves agent-manager's own check. Default = 80% of the model's real window
// (2026-12-21: every Claude 5.x model has a 1M-token window, not 200k; the flat 160000 held the cloud lanes to a sixth of it and stopped long passes on 'context').
// An older or unknown model keeps 80% of 200k. A lane's own contextTokens still wins.
const CLOUD_WINDOW_TOKENS = { five: 1000000, other: 200000 };
const CLOUD_DEFAULT_SHARE = 0.8;
function cloudDefaultContextTokens(model) {
  const window = /^claude-(?:fable|mythos|opus|sonnet|haiku)-5(?:-|$)/i.test(String(model || '')) ? CLOUD_WINDOW_TOKENS.five : CLOUD_WINDOW_TOKENS.other;
  return Math.floor(window * CLOUD_DEFAULT_SHARE);
}
const CLOUD_CONTEXT_TOKENS_MIN = 8192;
const CLOUD_CONTEXT_TOKENS_MAX = 1000000;

let registryError = false; // set when the registry file exists but cannot be read or parsed (the --env CLI refuses to print a lane then)
let detectedGpu; // cached per process
const warned = new Set();
const warnedCloudTaskClasses = new Set(); // lane ids that carried a taskClasses list now ignored because the lane is cloud

function warnOnce(msg) {
  if (warned.has(msg)) return;
  warned.add(msg);
  process.stderr.write(`lanes: ${msg}\n`);
}

function slug(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

// "NVIDIA GeForce RTX 3090" -> "3090"; "Tesla P40" -> "p40". Last name token containing a digit.
function gpuSlugFromName(name) {
  const tokens = String(name || '').trim().split(/\s+/).filter((t) => /\d/.test(t));
  return tokens.length ? slug(tokens[tokens.length - 1]) : '';
}

function detectLocalGpu() {
  if (detectedGpu !== undefined) return detectedGpu;
  try {
    const out = execFileSync('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], {
      encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    detectedGpu = gpuSlugFromName(out.split('\n')[0]);
  } catch {
    detectedGpu = '';
  }
  return detectedGpu;
}

function lanesRegistryPath(env = process.env) {
  return env.AGENT_MANAGER_LANES_PATH || path.join(REPO, 'lanes.json');
}

// The registry's raw entries ([] when the file is absent; [] + a warning when it is unreadable or not a JSON array).
function readRegistry(env = process.env) {
  const file = lanesRegistryPath(env);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code !== 'ENOENT') { registryError = true; warnOnce(`cannot read ${file}: ${e.message}`); }
    return [];
  }
  try {
    const parsed = JSON.parse(text);
    const entries = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.lanes) ? parsed.lanes : null);
    if (!entries) { registryError = true; warnOnce(`${file} must be a JSON array of lanes (or {"lanes": [...]}); ignoring it`); return []; }
    return entries;
  } catch (e) {
    registryError = true; warnOnce(`${file} is not valid JSON (${e.message}); ignoring it`);
    return [];
  }
}

// Why the registry file as a whole cannot be used (unreadable, not JSON, not a lane list), or null. An absent file is fine. Callers that START lanes
// use this to fail closed: getLanes() alone would silently carry on with the host and legacy lanes.
function registryProblem(env = process.env) {
  let text;
  try {
    text = fs.readFileSync(lanesRegistryPath(env), 'utf8');
  } catch (e) {
    return e.code === 'ENOENT' ? null : e.message;
  }
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) || Array.isArray(parsed && parsed.lanes) ? null : 'not a JSON array of lanes';
  } catch (e) {
    return e.message;
  }
}

function validHttpUrl(u) {
  try { const p = new URL(String(u)); return p.protocol === 'http:' || p.protocol === 'https:'; } catch { return false; }
}

// One registry entry -> a lane, or null (with a warning) when it must not exist. Pure apart from warnOnce.
function laneFromEntry(raw, index) {
  const where = `lanes registry entry #${index + 1}`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { warnOnce(`${where} is not an object; skipped`); return null; }
  if (raw.enabled === false) return null;
  const gpu = slug(raw.gpu);
  if (!gpu) { warnOnce(`${where} has no usable "gpu"; skipped`); return null; }
  const id = raw.id === undefined ? `worker-${gpu}` : String(raw.id).trim().toLowerCase();
  if (!LANE_ID_RE.test(id)) { warnOnce(`${where} id "${raw.id}" must match ${LANE_ID_RE}; skipped`); return null; }
  if (!validHttpUrl(raw.ollamaUrl)) { warnOnce(`${where} (${id}) needs an http(s) "ollamaUrl"; skipped`); return null; }
  // profession (optional, a label only): a value that is not a string or fails the slug check is refused here, like the other invalid fields.
  let profession;
  if (raw.profession !== undefined && raw.profession !== null) {
    if (typeof raw.profession !== 'string' || !PROFESSION_RE.test(raw.profession)) { warnOnce(`${where} (${id}) profession must be a slug matching ${PROFESSION_RE}; skipped`); return null; }
    profession = raw.profession;
  }
  const provider = raw.provider === undefined ? 'ollama' : raw.provider;
  if (!PROVIDERS.includes(provider)) { warnOnce(`${where} (${id}) provider must be one of ${PROVIDERS.join('|')}; skipped`); return null; }
  const script = provider === 'script';
  const model = typeof raw.model === 'string' ? raw.model.trim() : (script && raw.model === undefined ? 'script' : '');
  if (!model) { warnOnce(`${where} (${id}) needs a "model"; skipped`); return null; }
  const cloud = provider === 'cloud';
  const bounded = cloud || script; // not a GPU: no ctx/batch, no reviewer, never preempted, and a script lane must name what it may claim
  if (script && (raw.taskClasses === undefined || raw.taskClasses === null)) { warnOnce(`${where} (${id}) is a ${provider} lane and needs a taskClasses allowlist; skipped`); return null; }
  if (raw.slow !== undefined && typeof raw.slow !== 'boolean') { warnOnce(`${where} (${id}) slow must be true or false; skipped`); return null; }
  let numCtx = null;
  if (!bounded && raw.numCtx !== undefined && raw.numCtx !== null) {
    if (!Number.isInteger(raw.numCtx) || raw.numCtx < 2048 || raw.numCtx > 131072) { warnOnce(`${where} (${id}) numCtx must be a whole number between 2048 and 131072; skipped`); return null; }
    numCtx = raw.numCtx;
  }
  let numBatch = null;
  if (!bounded && raw.numBatch !== undefined && raw.numBatch !== null) {
    if (!Number.isInteger(raw.numBatch) || raw.numBatch < 32 || raw.numBatch > 8192) { warnOnce(`${where} (${id}) numBatch must be a whole number between 32 and 8192; skipped`); return null; }
    numBatch = raw.numBatch;
  }
  let contextTokens = null;
  if (cloud) {
    contextTokens = cloudDefaultContextTokens(model);
    if (raw.contextTokens !== undefined && raw.contextTokens !== null) {
      if (!Number.isInteger(raw.contextTokens) || raw.contextTokens < CLOUD_CONTEXT_TOKENS_MIN || raw.contextTokens > CLOUD_CONTEXT_TOKENS_MAX) {
        warnOnce(`${where} (${id}) contextTokens must be a whole number between ${CLOUD_CONTEXT_TOKENS_MIN} and ${CLOUD_CONTEXT_TOKENS_MAX}; skipped`); return null;
      }
      contextTokens = raw.contextTokens;
    }
  }
  if (raw.reviewer !== undefined && typeof raw.reviewer !== 'boolean') { warnOnce(`${where} (${id}) reviewer must be true or false; skipped`); return null; }
  if (bounded && raw.reviewer === true) { warnOnce(`${where} (${id}) a ${provider} lane cannot run a reviewer daemon; skipped`); return null; }
  const preempt = raw.preempt === undefined ? 'never' : raw.preempt;
  if (!PREEMPT_MODES.includes(preempt)) { warnOnce(`${where} (${id}) preempt must be one of ${PREEMPT_MODES.join('|')}; skipped`); return null; }
  if (bounded && preempt !== 'never') { warnOnce(`${where} (${id}) a ${provider} lane must use preempt "never"; skipped`); return null; }
  let tier = tierFromModel(model);
  if (raw.tier !== undefined && raw.tier !== null) {
    if (typeof raw.tier !== 'number' || !(raw.tier > 0)) { warnOnce(`${where} (${id}) tier must be a positive number (billions of parameters); skipped`); return null; }
    tier = raw.tier;
  }
  const reserve = raw.reserve === undefined || raw.reserve === null ? 'auto' : raw.reserve;
  if (reserve !== 'auto' && reserve !== 'always' && reserve !== false) { warnOnce(`${where} (${id}) reserve must be "auto", "always" or false; skipped`); return null; }
  let taskClasses = null;
  if (raw.taskClasses !== undefined && raw.taskClasses !== null) {
    const list = Array.isArray(raw.taskClasses) ? raw.taskClasses.map((c) => String(c).trim()).filter(Boolean) : [];
    if (!list.length) { warnOnce(`${where} (${id}) taskClasses must be a non-empty array of task source names; skipped`); return null; }
    taskClasses = [...new Set(list)];
  }
  if (cloud && taskClasses && !warnedCloudTaskClasses.has(id)) {
    warnedCloudTaskClasses.add(id);
    warnOnce(`${where} (${id}) is a cloud lane and its taskClasses list is ignored; removing`);
  }
  let projects = null;
  if (raw.projects !== undefined && raw.projects !== null) {
    if (!Array.isArray(raw.projects)) { warnOnce(`${where} (${id}) projects must be an array of project labels; skipped`); return null; }
    const list = [];
    for (const p of raw.projects) {
      if (typeof p !== 'string') { warnOnce(`${where} (${id}) projects entry must be a string; skipped`); return null; }
      const t = p.trim();
      if (!t) { warnOnce(`${where} (${id}) projects entry must be a non-empty string; skipped`); return null; }
      list.push(t);
    }
    if (!list.length) { warnOnce(`${where} (${id}) projects must be a non-empty array of project labels; skipped`); return null; }
    projects = [...new Set(list)];
  }
  let raisedFromPrefix = null;
  if (raw.raisedFromPrefix !== undefined && raw.raisedFromPrefix !== null) {
    if (!Array.isArray(raw.raisedFromPrefix)) { warnOnce(`${where} (${id}) raisedFromPrefix must be an array of strings; skipped`); return null; }
    const list = [];
    for (const p of raw.raisedFromPrefix) {
      if (typeof p !== 'string') { warnOnce(`${where} (${id}) raisedFromPrefix entry must be a string; skipped`); return null; }
      const t = p.trim();
      if (!t) { warnOnce(`${where} (${id}) raisedFromPrefix entry must be a non-empty string; skipped`); return null; }
      list.push(t);
    }
    if (!list.length) { warnOnce(`${where} (${id}) raisedFromPrefix must be a non-empty array of strings; skipped`); return null; }
    raisedFromPrefix = [...new Set(list)];
  }
  if (raw.reviews !== undefined && typeof raw.reviews !== 'boolean') { warnOnce(`${where} (${id}) reviews must be true or false; skipped`); return null; }
  const reviews = cloud ? (raw.reviews === undefined ? true : raw.reviews) : undefined;
  // node (rx580 FF-3): the registered node (src/node-registry.js) whose machine serves this lane's model. While that node reports its pause the lane claims
  // nothing and stops a call in flight (src/host-pause.js). Optional; must be a valid node id.
  let node = null;
  if (raw.node !== undefined && raw.node !== null) {
    if (typeof raw.node !== 'string' || !/^[a-z0-9][a-z0-9-]{0,30}$/.test(raw.node.trim())) { warnOnce(`${where} (${id}) node must be a node id (lowercase letters, digits, dashes); skipped`); return null; }
    if (bounded) { warnOnce(`${where} (${id}) a ${provider} lane has no model host, so it cannot name a node; skipped`); return null; }
    node = raw.node.trim();
  }
  return {
    id,
    gpu,
    // GPU_YIELD_APPS emptied: the yield-to-ComfyUI check watches the HOST GPU, not a remote endpoint's.
    env: {
      OLLAMA_URL: String(raw.ollamaUrl).trim(), LOCAL_MODEL: model, AGENT_MANAGER_GPU_YIELD_APPS: '',
      ...(numCtx ? { AGENT_MANAGER_LANE_NUM_CTX: String(numCtx) } : {}),
      ...(contextTokens ? { AGENT_MANAGER_LANE_NUM_CTX: String(contextTokens) } : {}),
      ...(numBatch ? { AGENT_MANAGER_LANE_NUM_BATCH: String(numBatch) } : {}),
      ...(node ? { AGENT_MANAGER_LANE_NODE: node } : {}),
      // A script lane's OLLAMA_URL is the service its script talks to (GPU broker, dashboard), NOT a model server: lane_take_review
      // (scripts/agent-manager-common.sh) and pickClaimableTasks (src/next-claimable-task.js) read this to never start a model review from it
      // (2026-12-19: worker-tuner / worker-uiconf reviews all failed 'Ollama HTTP 404' and blocked their tasks).
      ...(script ? { AGENT_MANAGER_LANE_PROVIDER: 'script' } : {}),
    },
    local: false,
    slow: raw.slow === true,
    numCtx,
    numBatch,
    reviewer: raw.reviewer === true,
    reviewerId: `reviewer-${gpu}`,
    preempt,
    taskClasses,
    projects,
    raisedFromPrefix,
    model,
    tier,
    reserve,
    ...(profession !== undefined ? { profession } : {}),
    ...(node ? { node } : {}),
    ...(cloud ? { provider: 'cloud', cloud: true, reviews, contextTokens } : {}),
    ...(script ? { provider: 'script', script: true } : {}),
  };
}

// -> [{ id, gpu, env, local, slow, numCtx, preempt, taskClasses, model, tier, reserve }]. `env` is the per-lane environment launch.sh / the watchdog must apply
// when spawning the lane ({} = inherit, i.e. the host's own Ollama). `taskClasses` null = claims any task.
function getLanes(env = process.env, overrides = undefined) {
  const local = slug(env.AGENT_MANAGER_LOCAL_GPU) || detectLocalGpu() || 'local';
  // The host lane's model is the base LOCAL_MODEL, which launch.sh also exports as AGENT_MANAGER_HOST_LOCAL_MODEL because a remote lane's
  // worker overrides LOCAL_MODEL in its own process. Without either signal the tier is unknown (null) and capability routing leaves it alone.
  const hostModel = env.AGENT_MANAGER_HOST_LOCAL_MODEL || (!env.AGENT_MANAGER_INSTANCE_ID || env.AGENT_MANAGER_INSTANCE_ID === `worker-${local}` ? env.LOCAL_MODEL : '') || null;
  const lanes = [{ id: `worker-${local}`, gpu: local, env: {}, local: true, slow: false, numCtx: null, numBatch: null, reviewer: true, reviewerId: 'reviewer', preempt: 'always', taskClasses: null, model: hostModel, tier: tierFromModel(hostModel), reserve: 'auto' }];
  if (env.AGENT_MANAGER_P40_OLLAMA_URL && env.AGENT_MANAGER_P40_MODEL) {
    lanes.push({
      id: 'worker-p40',
      gpu: 'p40',
      env: {
        OLLAMA_URL: env.AGENT_MANAGER_P40_OLLAMA_URL,
        LOCAL_MODEL: env.AGENT_MANAGER_P40_MODEL,
        AGENT_MANAGER_GPU_YIELD_APPS: '',
      },
      local: false,
      slow: true,
      numCtx: null,
      numBatch: null,
      reviewer: /^(1|true|yes|on)$/i.test(String(env.AGENT_MANAGER_P40_REVIEWER || '').trim()),
      reviewerId: 'reviewer-p40',
      preempt: 'never',
      taskClasses: null,
      model: env.AGENT_MANAGER_P40_MODEL,
      tier: tierFromModel(env.AGENT_MANAGER_P40_MODEL),
      reserve: 'auto',
    });
  }
  readRegistry(env).forEach((raw, i) => {
    const lane = laneFromEntry(raw, i);
    if (!lane) return;
    const at = lanes.findIndex((l) => l.id === lane.id);
    if (at >= 0) {
      // The host lane is never replaced by a remote definition (its identity IS the host's own Ollama); other lanes are.
      if (lanes[at].local) { warnOnce(`lanes registry entry ${lane.id} collides with the host lane; skipped`); return; }
      lanes[at] = lane;
    } else {
      lanes.push(lane);
    }
  });
  // One-shot lanes (src/one-shot-lane-entries.js): one cloud-shaped entry per JSON file in the one-shot folder, read on each call (no timer).
  // Each goes through laneFromEntry, exactly like a registry entry. It is exempt from the shared-endpoint rule below. A one-shot entry never replaces a lane.
  const oneShot = readOneShotEntries(env);
  for (const s of oneShot.skipped) warnOnce(`one-shot lane file ${s.file} skipped: ${s.reason}`);
  oneShot.entries.forEach((raw, i) => {
    const lane = laneFromEntry(raw, i);
    if (!lane) return;
    if (lanes.some((l) => l.id === lane.id)) { warnOnce(`one-shot lane ${lane.id} collides with a configured lane; skipped`); return; }
    lanes.push({ ...lane, oneShot: true });
  });
  // A lane's Ollama endpoint is what the GPU arbiter serializes on (src/lib/ollama-lock-key.js): two lanes on one endpoint would
  // share one lock and one GPU, so refuse the later one rather than silently double-booking a card.
  const seen = new Map();
  const distinct = lanes.filter((l) => {
    const url = l.env.OLLAMA_URL;
    if (!url || l.oneShot) return true;   // a one-shot lane shares a cloud gateway and has its own lock key (ollama-lock-key.js)
    if (seen.has(url)) { warnOnce(`lane ${l.id} shares its Ollama endpoint ${url} with ${seen.get(url)}; skipped`); return false; }
    seen.set(url, l.id);
    return true;
  });
  return applyWorkerModelOverrides(distinct, overrides === undefined ? (env === process.env ? readWorkerModelOverrides() : {}) : overrides);
}

// A dashboard model override (workerModelOverrides) changes the model the lane's worker really calls, so the lane's model and tier follow it: the health
// probe, capability routing and the tier lookups must see the model that is actually resident. Only the process environment reads the live settings file
// by default; a caller that passes its own env (tests, dry-runs) gets the registered models unless it passes `overrides` too.
function applyWorkerModelOverrides(lanes, overrides) {
  if (!overrides || !Object.keys(overrides).length) return lanes;
  return lanes.map((l) => {
    const m = overrides[l.id];
    if (!m || m === l.model) return l;
    return { ...l, model: m, registeredModel: l.model, tier: tierFromModel(m) };
  });
}

// The review daemons the pipeline runs: the host lane's plain `reviewer` first, then one `reviewer-<gpu>` per lane that opted in. Each entry
// carries the lane it runs on (its env decides which Ollama the votes go to).
function reviewerLanes(env = process.env) {
  return getLanes(env).filter((l) => l.reviewer).map((l) => ({ reviewerId: l.reviewerId, lane: l }));
}

function laneById(id, env = process.env) {
  return getLanes(env).find((l) => l.id === id) || null;
}

// May this lane claim a task of this source? Cloud lanes (provider 'cloud') always claim anything -- their taskClasses allowlist is ignored.
// A lane with no allowlist (host, P40, most registry lanes) claims anything. An unknown /
// unresolvable source name never matches a restricted lane (fail closed).
function laneAllowsSource(lane, sourceName) {
  if (lane && lane.provider === 'cloud') return true;
  if (!lane || !Array.isArray(lane.taskClasses)) return true;
  return typeof sourceName === 'string' && lane.taskClasses.includes(sourceName);
}

// May this lane claim a task with these attributes? Cloud lanes (provider 'cloud') always claim anything -- their taskClasses, projects and
// raisedFromPrefix are ignored. Scope is ignored for reviewer lanes.
// A reviewer (reviewer:true or role==='reviewer') always returns true. Otherwise the lane's
// projects (if set) must contain `project` exactly, and raisedFromPrefix (if set) must have an
// entry that `raisedFrom` starts with; both project and raisedFrom must be present. taskClasses
// still applies (fail closed). `project` comes from the visited pipeline directory, not the
// task record.
function laneAllowsTask(lane, task, project) {
  if (lane && (lane.reviewer === true || lane.role === 'reviewer')) return true;
  if (lane && lane.provider === 'cloud') return true;
  if (!laneAllowsSource(lane, task && task.source)) return false;
  if (!project) return false;
  if (lane.projects && !lane.projects.includes(project)) return false;
  if (lane.raisedFromPrefix && !lane.raisedFromPrefix.some((p) => (task && task.raisedFrom) && task.raisedFrom.startsWith(p))) return false;
  return true;
}

// Is `url` the Ollama endpoint of a lane marked slow? Used by the client modules, which only know their own OLLAMA_URL.
function isSlowEndpoint(url, env = process.env) {
  if (!url) return false;
  try { return getLanes(env).some((l) => l.slow && l.env.OLLAMA_URL === url); } catch { return false; }
}

// Is `url` the endpoint of an enabled cloud lane (provider 'cloud')? A cloud endpoint is the cloud-providers gateway, not a GPU, so the GPU-only
// logic (Forge lease yield, host VRAM headroom, health probes by tokens/s) must skip it. Trailing slashes are ignored. Never throws: unknown = false.
function isCloudEndpoint(url, env = process.env) {
  if (!url) return false;
  const norm = (u) => String(u).trim().replace(/\/+$/, '');
  try { return getLanes(env).some((l) => l.cloud && norm(l.env.OLLAMA_URL) === norm(url)); } catch { return false; }
}

// Is `url` the endpoint of an enabled script lane (provider 'script')? It is the service a script handler talks to (the GPU broker), not an Ollama GPU, so the
// same GPU-only logic as isCloudEndpoint must skip it. Trailing slashes are ignored. Never throws: unknown = false.
function isScriptEndpoint(url, env = process.env) {
  if (!url) return false;
  const norm = (u) => String(u).trim().replace(/\/+$/, '');
  try { return getLanes(env).some((l) => l.script && norm(l.env.OLLAMA_URL) === norm(url)); } catch { return false; }
}

// Is this lane id a slow lane? The legacy worker-p40 id counts even when its lane is not currently configured (a stale heartbeat
// from it must keep the long zombie threshold, exactly as before).
function isSlowLane(id, env = process.env) {
  if (id === 'worker-p40') return true;
  try { const l = laneById(id, env); return !!(l && l.slow); } catch { return false; }
}

// --validate <file>: run the real laneFromEntry on each entry of a candidate lanes file and report accept/reject per entry. No second parser:
// a rejection's reason is the warning laneFromEntry itself raised. The collision rules are getLanes' own: an id that repeats an earlier accepted
// lane REPLACES it (flagged replaces:true), and two GPU lanes (not cloud, not script) on one ollamaUrl are refused, the later one. A clash with
// the host lane's id is not checked here (that needs the live host env).
function validateLanesFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return { file, error: e.code === 'ENOENT' ? 'file not found' : `cannot read: ${e.message}`, entries: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { file, error: `not valid JSON: ${e.message}`, entries: [] };
  }
  const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.lanes) ? parsed.lanes : null);
  if (!list) return { file, error: 'not a JSON array of lanes (or {"lanes": [...]})', entries: [] };
  const entries = [];
  const byId = new Map();  // id -> { url } of the accepted lane currently holding that id
  const byUrl = new Map(); // ollamaUrl -> id of the accepted GPU lane holding it
  const realWarnOnce = warnOnce;
  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    // laneFromEntry returns null silently for a disabled entry, so it is handled here: kept on file, launches nothing.
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.enabled === false) {
      const id = raw.id === undefined ? `worker-${slug(raw.gpu)}` : String(raw.id).trim().toLowerCase();
      entries.push({ index: i, id, accept: true, reason: 'disabled, launches nothing' });
      continue;
    }
    // Capture the one warning laneFromEntry raises for a rejected entry (warnOnce is a plain function binding in this module).
    let warnMsg = null;
    warnOnce = (m) => { warnMsg = m; };
    let lane = null;
    try { lane = laneFromEntry(raw, i); } finally { warnOnce = realWarnOnce; }
    if (!lane) {
      const reason = warnMsg ? String(warnMsg).replace(/^lanes registry entry #\d+\s*/, '').replace(/; skipped$/, '') : 'invalid entry';
      const id = raw && typeof raw === 'object' && raw.id !== undefined ? String(raw.id) : `unnamed-${i}`;
      entries.push({ index: i, id, accept: false, reason });
      continue;
    }
    const id = lane.id;
    const isGpu = !lane.cloud && !lane.script;
    const url = isGpu ? lane.env.OLLAMA_URL : null;
    const holder = url ? byUrl.get(url) : undefined;
    if (holder !== undefined && holder !== id) {
      entries.push({ index: i, id, accept: false, reason: `shares ollamaUrl ${url} with lane ${holder}; refused` });
      continue;
    }
    const replaces = byId.has(id);
    if (replaces) {
      // The earlier lane with this id is replaced, so its endpoint no longer counts (as in getLanes).
      const old = byId.get(id);
      if (old.url && byUrl.get(old.url) === id) byUrl.delete(old.url);
    }
    byId.set(id, { url });
    if (url) byUrl.set(url, id);
    const result = { index: i, id, accept: true };
    if (replaces) result.replaces = true;
    entries.push(result);
  }
  return { file, entries };
}

// The lane definitions in definition order (host, legacy P40, registry, one-shot), each carrying its optional profession field.
function worker_lane_defs(env = process.env, overrides = undefined) {
  return getLanes(env, overrides);
}

module.exports = { cloudDefaultContextTokens, reviewerLanes, getLanes, worker_lane_defs, laneById, laneAllowsSource, laneAllowsTask, isSlowEndpoint, isCloudEndpoint, isScriptEndpoint, isSlowLane, gpuSlugFromName, lanesRegistryPath, registryProblem, validateLanesFile };

if (require.main === module) {
  const [flag, arg] = process.argv.slice(2);
  const lanes = getLanes();
  if (flag === '--validate') {
    // --validate <file>: accept/reject per entry (validateLanesFile). Exit 0 only when the file parses and every entry is accepted.
    const result = arg ? validateLanesFile(arg) : { file: null, error: 'usage: node src/lanes.js --validate <file>', entries: [] };
    console.log(JSON.stringify(result, null, 2));
    if (result.error || !result.entries.every((e) => e.accept)) process.exitCode = 1;
  } else if (flag === '--ids') {
    for (const l of lanes) if (!l.oneShot) console.log(l.id);   // launch.sh starts these; a one-shot lane is run by its own runner
  } else if (flag === '--reviewers') {
    // "<reviewerId> <workerLaneId>" for every reviewer daemon EXCEPT the host's plain `reviewer` (launch.sh starts that one itself).
    for (const l of lanes) if (l.reviewer && !l.local) console.log(`${l.reviewerId} ${l.id}`);
  } else if (flag === '--json') {
    // The documented read surface for plugins (docs/PLUGIN_API.md): every lane with its tier, context/batch settings and allowlist. `env` is omitted
    // (it carries endpoint URLs and is launch plumbing, not part of the contract); `endpoint` is the Ollama URL a lane's calls go to.
    console.log(JSON.stringify(lanes.map((l) => ({
      id: l.id, gpu: l.gpu, model: l.model || null, tier: l.tier ?? null, numCtx: l.numCtx ?? null, numBatch: l.numBatch ?? null,
      slow: !!l.slow, local: !!l.local, reviewer: !!l.reviewer, reviewerId: l.reviewerId || null, preempt: l.preempt, taskClasses: l.taskClasses || null, reserve: l.reserve ?? 'auto',
      endpoint: (l.env && l.env.OLLAMA_URL) || null,
    })), null, 2));
  } else if (flag === '--env') {
    // KEY=VALUE lines for one lane, for `env "${lane_env[@]}" bash local-worker.sh <id>`.
    if (registryError) { console.error(`lanes registry ${lanesRegistryPath()} is unreadable or malformed; refusing to print lane env`); process.exit(1); }
    const lane = lanes.find((l) => l.id === arg);
    if (!lane) { console.error(`unknown lane: ${arg}`); process.exit(1); }
    for (const [k, v] of Object.entries(lane.env)) console.log(`${k}=${v}`);
    // The lane's claim allowlist and reviewer daemon, so the worker can re-read them each tick. Empty = claims any source / no reviewer.
    console.log(`LANE_TASK_CLASSES=${lane.taskClasses ? lane.taskClasses.join(',') : ''}`);
    // Lane scope (feature lane-scope-let-a-lane-claim-only-named-projects-or-one-feature): projects and raisedFromPrefix, comma-joined, empty when unscoped.
    // The worker re-reads these every tick via reload_lane_rules (scripts/agent-manager-common.sh).
    console.log(`LANE_PROJECTS=${(lane.projects || []).join(',')}`);
    console.log(`LANE_RAISED_FROM_PREFIX=${(lane.raisedFromPrefix || []).join(',')}`);
    console.log(`LANE_REVIEWS=${lane.reviewer ? lane.reviewerId : ''}`);
    // A cloud lane's `reviews` flag (default true): may this lane take review work before it drafts (feature cloud-agent-pool). Printed for cloud lanes only, so every other lane's output is unchanged.
    if (lane.cloud) console.log(`LANE_CLOUD_REVIEWS=${lane.reviews === false ? 'false' : 'true'}`);
  } else {
    console.log(JSON.stringify(lanes));
  }
}
