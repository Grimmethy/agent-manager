'use strict';

// Node registry: which machines are part of this Agent Manager, whether they are alive, and who to tell when one goes quiet (multi-node plan, piece 2c).
//
// Two small files in the nodes directory (AGENT_MANAGER_NODES_DIR, default $HOME/.local/state/agent-manager/nodes), both outside any repository:
//   nodes.json         a map id -> record {id, address, cores, ramGb, gpu, allowedProviders, concurrencyCap, pauseRules, lastSeen, lastAddress, state, load,
//                      freeRamGb, paused, capabilities}; written atomically.
//   nodes-tokens.json  a map id -> token string, mode 600. A token is created when a node is registered and printed ONCE; it is never part of a node record.
//
// capabilities (FF-5, grimm-as-a-node): an object of boolean capabilities the node asserts it has, e.g. {reviewCapable: true}. The node pulls the full pipeline
// (draft, review, verify, merge) only when its record says reviewCapable is true; otherwise the draft is shipped to wok via the outbox as before. Set at
// registration (or updated by a heartbeat) -- see src/node-capabilities.js for the switch that reads it.
//
// behindSince (node code sync, piece 5a): the heartbeat time at which a node's codeSha first differed from the sha wok published for agent-manager
// (latest.json in AGENT_MANAGER_CODE_PUBLISH_DIR, default <AGENT_MANAGER_PIPELINE_DIR>/code-publish). Set on the first mismatch, kept while it lasts,
// deleted when the shas match, left alone when either sha is unknown. Stored with the record, so a registry restart keeps the clock.
//
// behindTooLong / markBehindNotified (node code sync, piece 5b): a heartbeat whose behindSince is older than AGENT_MANAGER_NODE_BEHIND_MIN minutes (default 30)
// earns ONE summary notice per episode (src/node-registry-server.js); behindNotified on the record holds the stamp already noticed, so the same episode is not
// announced again, and it is what a later recovery notice checks. Neither runs on a timer: the heartbeat is the trigger.
//
// Skills sha (owner 2026-12-09, Q14: skills are the same on every owned node, GitHub is the source): skills.json in the nodes directory holds {sha, at, by}, the
// skills-repo commit a session pushed last (recordSkillsSha: POST /skills-sha from a node, or the CLI on this machine). The heartbeat reply carries it, the node pulls
// its skills checkout when it differs, and its heartbeat reports the sha it has (skillsSha). skillsBehindSince / skillsBehindNotified work exactly like behindSince /
// behindNotified for code: set on the first mismatch, deleted on a match, left alone when either sha is unknown, one notice per episode. No polling of GitHub.
//
// A heartbeat (recordHeartbeat) refreshes lastSeen and the reported state. The status of a node is computed, never stored:
//   stale   no heartbeat for AGENT_MANAGER_NODE_STALE_MIN minutes (default 5), or never one
//   off     the node reported state "off" (an operator turned it off on purpose)
//   paused  the node reported that its machine pause is active
//   up      otherwise
// sweepStale raises ONE urgent notification (src/notify.js, key stale-node:<id>, which de-duplicates by key itself) for every node that has been seen
// before and has gone stale. It is called after every heartbeat, so a heartbeat from any node (wok heartbeats too) checks all the others: an event, not a
// polling loop. A node that never sent a heartbeat, and a node that is off, raise nothing.
//
// registerNode refuses to write when an existing nodes.json or nodes-tokens.json cannot be parsed: it throws with the file path and leaves both files untouched.
//
// CLI (the dashboard's GET /api/nodes shells out to `list`):
//   node src/node-registry.js register <id> [--address <ip>] [--cores <n>] [--ram-gb <n>] [--gpu <text>] [--providers <a,b>] [--cap <n>] [--rotate]
//   node src/node-registry.js list
//   node src/node-registry.js skills-sha <40-hex sha> [--by <who>]     record the skills sha pushed on this machine (a node uses POST /skills-sha)

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { writeJsonAtomicSync } = require('./atomic-write.js');
const { notify } = require('./notify.js');
const { readPublished } = require('./node-code-publish.js');

const NODE_ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const HEARTBEAT_STATES = ['up', 'off'];
const MAX_HELD_ID_LENGTH = 300;

// Optional heartbeat listener hook (step 1 of 2: onboard-node). A Set of listeners called after a heartbeat is recorded and saved.
const _heartbeatListeners = new Set();

function subscribeHeartbeat(listener) {
  if (typeof listener !== 'function') throw new Error('listener must be a function');
  _heartbeatListeners.add(listener);
  return () => unsubscribeHeartbeat(listener);
}

function unsubscribeHeartbeat(listener) {
  _heartbeatListeners.delete(listener);
}

function nodesDir(env = process.env) {
  const override = String(env.AGENT_MANAGER_NODES_DIR || '').trim();
  if (override) return override;
  return path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager', 'nodes');
}

function staleMinutes(env = process.env) {
  const n = Number(env.AGENT_MANAGER_NODE_STALE_MIN);
  return Number.isFinite(n) && n > 0 ? n : 5;
}

function isValidNodeId(id) {
  return typeof id === 'string' && NODE_ID_RE.test(id);
}

function readMap(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (e) {
    return {};
  }
}

// Strict read for single-record lookups: a missing file gives null; every other read or parse error propagates. Unlike readMap it never turns an error into an empty map.
function readNodesFileStrict(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
  return JSON.parse(text);
}

// Returns one node record by id, or null when the nodes file is missing, the file is not an object, the id has no entry, or the entry is not an object.
// Read and parse errors propagate to the caller. The record is the stored node record; tokens are never in it.
function readNodeRecord(id, env = process.env) {
  const nodes = readNodesFileStrict(path.join(nodesDir(env), 'nodes.json'));
  if (nodes === null) return null;
  if (typeof nodes !== 'object' || Array.isArray(nodes)) return null;
  if (!Object.prototype.hasOwnProperty.call(nodes, id)) return null;
  const record = nodes[id];
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  return record;
}

const loadNodes = (env = process.env) => readMap(path.join(nodesDir(env), 'nodes.json'));
const loadTokens = (env = process.env) => readMap(path.join(nodesDir(env), 'nodes-tokens.json'));

// Strict map read for registerNode: a missing file gives {}. A file that exists but cannot be read or parsed, or is not a JSON object, throws with its path and
// no file contents (the tokens file holds secrets), so the write that follows can never replace it. Unlike readMap it never turns an error into an empty map.
function readMapStrict(file) {
  let parsed;
  try {
    parsed = readNodesFileStrict(file);
  } catch (e) {
    throw new Error(`${file} exists but cannot be read or parsed as JSON; refusing to overwrite it. Fix or restore the file by hand, then retry.`);
  }
  if (parsed === null) return {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${file} is not a JSON object; refusing to overwrite it. Fix or restore the file by hand, then retry.`);
  return parsed;
}
const loadNodesStrict = (env = process.env) => readMapStrict(path.join(nodesDir(env), 'nodes.json'));
const loadTokensStrict = (env = process.env) => readMapStrict(path.join(nodesDir(env), 'nodes-tokens.json'));

function saveNodes(nodes, env = process.env) {
  fs.mkdirSync(nodesDir(env), { recursive: true });
  writeJsonAtomicSync(path.join(nodesDir(env), 'nodes.json'), nodes);
}

function saveTokens(tokens, env = process.env) {
  const dir = nodesDir(env);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'nodes-tokens.json');
  writeJsonAtomicSync(file, tokens);
  fs.chmodSync(file, 0o600);
}

function positiveNumber(value, name) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return n;
}

// Known capability keys and their allowed values. Anything else is dropped silently so a future field does not poison an old record.
const CAPABILITY_KEYS = ['reviewCapable'];
const CAPABILITY_BOOL_RE = /^(true|false)$/;

// Normalizes a capabilities payload: keeps only known keys, coerces to boolean strings, falls back to previous for any missing key. Returns {} when nothing
// usable is provided (never returns undefined or null).
function normalizeCapabilities(next, previous) {
  const merged = { ...(previous && typeof previous === 'object' ? previous : {}) };
  if (!next || typeof next !== 'object' || Array.isArray(next)) return Object.keys(merged).length ? merged : {};
  for (const key of CAPABILITY_KEYS) {
    if (key in next) {
      merged[key] = CAPABILITY_BOOL_RE.test(String(next[key])) ? String(next[key]) : merged[key];
    }
  }
  return merged;
}

// The review-capability mode the primary applies to a node, read from its own registry entry: 'off' or 'shadow'. Absent and 'false' give 'off' silently;
// 'shadow' and 'true' give 'shadow'; any other stored value gives 'off' and logs one line. Read-only: never writes to the registry.
function reviewCapableMode(registry, nodeId) {
  const record = registry && typeof registry === 'object' && Object.prototype.hasOwnProperty.call(registry, nodeId) ? registry[nodeId] : null;
  const caps = record && typeof record === 'object' && record.capabilities && typeof record.capabilities === 'object' ? record.capabilities : {};
  const value = caps.reviewCapable;
  if (value === undefined || value === null || value === 'false' || value === false) return 'off';
  if (value === 'true' || value === true || value === 'shadow') return 'shadow';
  console.warn(`[node-registry] reviewCapable for node ${JSON.stringify(nodeId)} has unknown value ${JSON.stringify(value)}; treating as off`);
  return 'off';
}

// A blank spec value (absent, null, an empty or whitespace-only string, or an empty list) means the spec does not set the field, so the stored value stays.
const isBlank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);

// Creates or updates a node and returns {record, token}. The token is returned only when a new one was made (a new node, or rotate true); updating an
// existing node's details keeps its token and returns token null.
function registerNode(spec = {}, env = process.env, { rotate = false } = {}) {
  if (!isValidNodeId(spec.id)) throw new Error(`invalid node id ${JSON.stringify(spec.id)} (lowercase letters, digits and dashes, at most 31 characters)`);
  // Strict reads: a corrupt nodes or tokens file throws here, before any write, instead of being replaced by an empty map.
  const nodes = loadNodesStrict(env);
  const tokens = loadTokensStrict(env);
  const previous = nodes[spec.id] || {};
  const providers = Array.isArray(spec.allowedProviders) ? spec.allowedProviders.map(String) : [];
  const capabilities = normalizeCapabilities(spec.capabilities, previous.capabilities);
  const record = {
    ...previous,
    id: spec.id,
    // A blank spec value (absent, null, '' or an empty list) keeps the stored value; a non-blank value replaces it.
    address: isBlank(spec.address) ? String(previous.address || '') : String(spec.address),
    cores: isBlank(spec.cores) ? (previous.cores ?? null) : positiveNumber(spec.cores, 'cores'),
    ramGb: isBlank(spec.ramGb) ? (previous.ramGb ?? null) : positiveNumber(spec.ramGb, 'ramGb'),
    gpu: isBlank(spec.gpu) ? String(previous.gpu || '') : String(spec.gpu),
    allowedProviders: isBlank(spec.allowedProviders) ? (Array.isArray(previous.allowedProviders) ? previous.allowedProviders : []) : providers,
    concurrencyCap: isBlank(spec.concurrencyCap) ? (previous.concurrencyCap ?? null) : positiveNumber(spec.concurrencyCap, 'concurrencyCap'),
    pauseRules: spec.pauseRules && typeof spec.pauseRules === 'object' ? spec.pauseRules : (previous.pauseRules || {}),
    lastSeen: previous.lastSeen || null,
    lanes: Array.isArray(spec.lanes) ? spec.lanes : (previous.lanes || []),
    hourlyPrice: isBlank(spec.hourlyPrice) ? (previous.hourlyPrice ?? null) : numberOrNull(spec.hourlyPrice),
    startTimeout: isBlank(spec.startTimeout) ? (previous.startTimeout ?? null) : positiveNumber(spec.startTimeout, 'startTimeout'),
    capabilities,
  };
  nodes[spec.id] = record;
  let token = null;
  if (!tokens[spec.id] || rotate) {
    token = crypto.randomBytes(24).toString('hex');
    tokens[spec.id] = token;
    saveTokens(tokens, env);
  }
  saveNodes(nodes, env);
  return { record, token };
}

// Constant-time token check: both sides are hashed first so the comparison always sees equal lengths.
function verifyToken(id, token, env = process.env) {
  if (!isValidNodeId(id) || typeof token !== 'string' || token === '') return false;
  const expected = loadTokens(env)[id];
  if (typeof expected !== 'string') return false;
  const digest = (s) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(digest(expected), digest(token));
}

function numberOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

// A node's code version: the HEAD sha of its checkout, exactly 40 lowercase hex characters, otherwise null (never throws).
function codeShaOrNull(v) {
  return typeof v === 'string' && /^[0-9a-f]{40}$/.test(v) ? v : null;
}

// The sha a node's running units loaded: same rule as codeShaOrNull (exactly 40 lowercase hex characters, otherwise null; never throws).
function loadedShaOrNull(v) {
  return typeof v === 'string' && /^[0-9a-f]{40}$/.test(v) ? v : null;
}

// The sha wok published for agent-manager, or null when nothing usable is published (never throws).
function publishedSha(env) {
  const dir = String(env.AGENT_MANAGER_CODE_PUBLISH_DIR || '').trim()
    || (String(env.AGENT_MANAGER_PIPELINE_DIR || '').trim() ? path.join(String(env.AGENT_MANAGER_PIPELINE_DIR).trim(), 'code-publish') : '');
  if (!dir) return null;
  const entry = readPublished(dir, 'agent-manager');
  return entry && typeof entry.sha === 'string' ? codeShaOrNull(entry.sha) : null;
}

const countOrNull = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
function escalationFields(report, cap) {
  const inFlight = report && typeof report === 'object' ? countOrNull(report.inFlight) : null;
  const freeLanes = report && typeof report === 'object' ? countOrNull(report.freeLanes) : null;
  if (inFlight === null || freeLanes === null) return { escalation: undefined, escalationFree: undefined };
  // A plan-limit marker on the node's gateways (its subscription is spent): kept on the record so wok can say why, and no carry fits until it clears.
  const limit = report.planLimit && typeof report.planLimit === 'object' && !Array.isArray(report.planLimit) ? report.planLimit : null;
  const planLimit = limit ? { window: String(limit.window || 'unknown').slice(0, 40), resetsAt: typeof limit.resetsAt === 'string' ? limit.resetsAt.slice(0, 40) : null } : null;
  const room = Number.isInteger(cap) && cap > 0 && !planLimit ? Math.max(0, cap - inFlight) : 0;
  return { escalation: planLimit ? { inFlight, freeLanes, planLimit } : { inFlight, freeLanes }, escalationFree: Math.min(room, freeLanes) };
}

const skillsFile = (env) => path.join(nodesDir(env), 'skills.json');

// Records the skills-repo sha a session pushed last. Throws on a sha that is not 40 lowercase hex characters. -> {sha, at, by}
function recordSkillsSha(sha, by, env = process.env, now = Date.now()) {
  if (!codeShaOrNull(sha)) throw new Error('sha must be 40 lowercase hex characters');
  const entry = { sha, at: new Date(now).toISOString(), by: String(by || 'unknown').slice(0, 64) };
  writeJsonAtomicSync(skillsFile(env), entry);
  return entry;
}

// The skills sha recorded last, or null (never throws).
function readSkillsSha(env = process.env) {
  try { return codeShaOrNull(JSON.parse(fs.readFileSync(skillsFile(env), 'utf8')).sha); } catch (e) { return null; }
}

// Records a heartbeat for a registered node and returns its record plus previousBehindSince (the stamp before this heartbeat, or null; not stored). Throws on an unknown node, an unusable state or a non-boolean paused.
function recordHeartbeat(payload = {}, env = process.env, now = Date.now()) {
  const nodes = loadNodes(env);
  const record = nodes[payload.id];
  if (!isValidNodeId(payload.id) || !record) throw new Error(`unknown node ${JSON.stringify(payload.id)}`);
  const state = payload.state === undefined ? 'up' : payload.state;
  if (!HEARTBEAT_STATES.includes(state)) throw new Error(`state must be one of ${HEARTBEAT_STATES.join(', ')}`);
  if (payload.paused !== undefined && typeof payload.paused !== 'boolean') throw new Error('paused must be true or false');
  // FF-5: capabilities can be self-reported on heartbeat so a node can flip its own review capability without a CLI re-register. Unknown keys are dropped.
  const capabilities = normalizeCapabilities(payload.capabilities, record.capabilities);
  const updated = {
    ...record,
    lastSeen: new Date(now).toISOString(),
    lastAddress: typeof payload.address === 'string' ? payload.address.slice(0, 64) : (record.lastAddress || ''),
    state,
    load: numberOrNull(payload.load),
    freeRamGb: numberOrNull(payload.freeRamGb),
    paused: payload.paused === true,
    // pauseSource (owner 2026-12-23): what set the node's pause, as the node reported it. Kept only while paused; a heartbeat without it counts as a full pause.
    pauseSource: payload.paused === true && typeof payload.pauseSource === 'string' && payload.pauseSource ? payload.pauseSource.slice(0, 32) : undefined,
    capabilities,
    // pausedSince (rx580 FF-3): when this pause episode began, so a lane held by it can say since when (src/host-pause.js). Kept while paused, removed on resume.
    pausedSince: payload.paused === true ? (record.paused === true && record.pausedSince ? record.pausedSince : new Date(now).toISOString()) : undefined,
    codeSha: codeShaOrNull(payload.codeSha),
    loadedSha: loadedShaOrNull(payload.loadedSha),
    // Escalation lanes (owner 2026-12-09): what the node reported (carry pins in flight, cloud lanes free) and, from it and this record's concurrencyCap, how many more
    // carries fit now (escalationFree). A heartbeat without the report drops all three, so a stale count never outlives the heartbeat that sent it.
    ...escalationFields(payload.escalation, record.concurrencyCap),
    skillsSha: codeShaOrNull(payload.skillsSha),
    // Pull state (node-pull entry, piece 4/8): the node's last pull outcome, stored alongside lastSeen and returned by /api/nodes. Kept when the heartbeat omits it, so a 'gave-up' is remembered until the node reports a different state.
    pullState: payload.pullState === undefined ? record.pullState : (typeof payload.pullState === 'string' ? payload.pullState.slice(0, 64) : payload.pullState),
    pullSince: payload.pullSince === undefined ? record.pullSince : (typeof payload.pullSince === 'string' ? payload.pullSince.slice(0, 64) : payload.pullSince),
    pullReason: payload.pullReason === undefined ? record.pullReason : (typeof payload.pullReason === 'string' ? payload.pullReason.slice(0, 512) : payload.pullReason),
  };
  const wokSha = publishedSha(env);
  if (wokSha && updated.codeSha) {
    if (updated.codeSha === wokSha) delete updated.behindSince;
    else if (!updated.behindSince) updated.behindSince = updated.lastSeen;
  }
  const skillsSha = readSkillsSha(env);
  if (skillsSha && updated.skillsSha) {
    if (updated.skillsSha === skillsSha) delete updated.skillsBehindSince;
    else if (!updated.skillsBehindSince) updated.skillsBehindSince = updated.lastSeen;
  }
  if (updated.pausedSince === undefined) delete updated.pausedSince;
  if (updated.pauseSource === undefined) delete updated.pauseSource;
  if (updated.escalation === undefined) { delete updated.escalation; delete updated.escalationFree; }
  // FF-2: in-flight and blocked task ids (report-only arrays of strings, dropped when invalid).
  if (Array.isArray(payload.inFlight) && payload.inFlight.every((id) => typeof id === 'string' && id.length > 0 && id.length <= MAX_HELD_ID_LENGTH)) {
    updated.inFlight = payload.inFlight.slice(0, MAX_HELD_ID_LENGTH);
  } else { delete updated.inFlight; }
  if (Array.isArray(payload.blocked) && payload.blocked.every((id) => typeof id === 'string' && id.length > 0 && id.length <= MAX_HELD_ID_LENGTH)) {
    updated.blocked = payload.blocked.slice(0, MAX_HELD_ID_LENGTH);
  } else { delete updated.blocked; }
  // Intake bind status (docs/agents/nodes.md): stored only when it is one of the two contract values; otherwise the record's previous intake is kept (the spread above).
  if (payload.intake && typeof payload.intake === 'object' && ['listening', 'bind-failed'].includes(payload.intake.status)) {
    updated.intake = { status: payload.intake.status };
  }
  nodes[payload.id] = updated;
  saveNodes(nodes, env);
  // Notify listeners that a heartbeat was recorded (step 1 of 2: onboard-node).
  for (const listener of _heartbeatListeners) {
    try { listener(payload.id, new Date(now).toISOString()); } catch (e) { /* listener errors are swallowed */ }
  }
  return { ...updated, previousBehindSince: record.behindSince || null, previousSkillsBehindSince: record.skillsBehindSince || null };
}

const DEFAULT_BEHIND_MIN = 30;

// Whole minutes a node has been behind when its stamp is parsable and strictly older than N minutes, else null. N comes from AGENT_MANAGER_NODE_BEHIND_MIN (a bad or
// non-positive value gives 30). Pure.
function behindTooLong(behindSince, now, env = process.env) {
  const since = Date.parse(behindSince);
  if (typeof behindSince !== 'string' || !Number.isFinite(since) || !Number.isFinite(now)) return null;
  const limit = Number(env && env.AGENT_MANAGER_NODE_BEHIND_MIN);
  const minutes = Number.isFinite(limit) && limit > 0 ? limit : DEFAULT_BEHIND_MIN;
  return now - since > minutes * 60000 ? Math.floor((now - since) / 60000) : null;
}

// Records (or, with null, clears) the behindSince stamp already noticed for a node. Returns true when the record was written.
// field: 'behindNotified' (code, the default) or 'skillsBehindNotified' (skills).
function markBehindNotified(id, stamp, env = process.env, field = 'behindNotified') {
  if (field !== 'behindNotified' && field !== 'skillsBehindNotified') throw new Error(`unknown field ${field}`);
  const nodes = loadNodes(env);
  if (!nodes[id]) return false;
  if (stamp === null) delete nodes[id][field];
  else nodes[id][field] = stamp;
  saveNodes(nodes, env);
  return true;
}

function statusOf(record, env = process.env, now = Date.now()) {
  const seen = Date.parse(record.lastSeen);
  if (!Number.isFinite(seen) || now - seen > staleMinutes(env) * 60 * 1000) return 'stale';
  if (record.state === 'off') return 'off';
  if (record.paused === true) return 'paused';
  return 'up';
}

// Does this node's reported pause hold the work wok would lend it? A node paused by site-traffic only (a website visitor) still runs its cloud lanes, so wok
// keeps lending; those tasks are claimed there only by lanes the pause does not hold (src/worker-switch.js pauseHoldsLane). Every other pause, a pause
// without a source (an older node) or an unreadable record holds everything, as before. Not paused = holds nothing. Never throws.
function pauseHoldsNodeWork(record) {
  try {
    if (!record || record.paused !== true) return false;
    return record.pauseSource !== 'site-traffic';
  } catch (e) {
    return true;
  }
}

function listNodes(env = process.env, now = Date.now()) {
  const nodes = loadNodes(env);
  return Object.keys(nodes).sort().map((id) => ({ ...nodes[id], status: statusOf(nodes[id], env, now) }));
}

// One urgent notification per stale node that has been seen before (notify() de-duplicates by key). Returns the ids it tried to raise.
async function sweepStale(env = process.env, now = Date.now(), send = notify) {
  const raised = [];
  for (const node of listNodes(env, now)) {
    if (node.status !== 'stale' || !node.lastSeen || node.state === 'off') continue;
    const minutes = Math.round((now - Date.parse(node.lastSeen)) / 60000);
    await send({ level: 'urgent', key: `stale-node:${node.id}`, title: `${node.id} is not answering`, text: `No heartbeat from ${node.id} for ${minutes} minutes.` }, { env, now: () => now });
    raised.push(node.id);
  }
  return raised;
}

function flags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue;
    const name = argv[i].slice(2);
    out[name] = i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return out;
}

// Parses the --capabilities CLI flag: "reviewCapable:true,reviewCapable:false" or "reviewCapable:true". Unknown keys are dropped. Returns an object of
// known keys or {} when the flag is missing / empty / unparseable.
function parseCapabilitiesFlag(value) {
  if (typeof value !== 'string' || !value.trim()) return {};
  const out = {};
  for (const pair of value.split(',').map((s) => s.trim()).filter(Boolean)) {
    const eq = pair.indexOf('=');
    if (eq <= 0 || eq >= pair.length - 1) continue;
    const key = pair.slice(0, eq).trim();
    const val = pair.slice(eq + 1).trim();
    if (!CAPABILITY_KEYS.includes(key)) continue;
    if (CAPABILITY_BOOL_RE.test(val)) out[key] = val;
  }
  return out;
}

const DEFAULT_PROBE_PORT = 7450;
const PROBE_TIMEOUT_MS = 5000;

// Checks that a node answers on its health route: GET http://<address>:<port>/health. Port: spec.probePort, then AGENT_MANAGER_NODE_PROBE_PORT, then 7450 (the node cloud gateway's documented health port). Returns {ok, reason}; never throws.
async function probeNode(address, port, { fetch: doFetch = globalThis.fetch } = {}) {
  if (typeof address !== 'string' || !address.trim()) return { ok: false, reason: 'no address to probe' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await doFetch(`http://${address.trim()}:${port}/health`, { signal: controller.signal });
    return res && res.ok ? { ok: true, reason: 'ok' } : { ok: false, reason: `HTTP ${res && res.status}` };
  } catch (e) {
    return { ok: false, reason: e && e.name === 'AbortError' ? 'timeout' : String((e && e.message) || 'unreachable') };
  } finally {
    clearTimeout(timer);
  }
}

// Registers a node only after probeNode succeeds. A failed probe throws before anything is written: no nodes.json and no token.
async function registerNodeProbed(spec = {}, env = process.env, { rotate = false, fetch: doFetch } = {}) {
  const port = spec.probePort || env.AGENT_MANAGER_NODE_PROBE_PORT || DEFAULT_PROBE_PORT;
  const probe = await probeNode(spec.address, port, { fetch: doFetch });
  if (!probe.ok) throw new Error(`probe of node ${JSON.stringify(spec.id)} at ${spec.address || '(no address)'}:${port}/health failed (${probe.reason}); nothing was registered`);
  return registerNode(spec, env, { rotate });
}

// CLI entry: 'register' goes through the probe; every other command is main() unchanged.
async function mainAsync(argv, env = process.env, log = (s) => console.log(s), { fetch: doFetch } = {}) {
  const [cmd, id, ...rest] = argv;
  if (cmd !== 'register') return main(argv, env, log);
  const f = flags(rest);
  const providers = typeof f.providers === 'string' ? f.providers.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  const capabilities = parseCapabilitiesFlag(f.capabilities);
  const { record, token } = await registerNodeProbed({ id, address: f.address, cores: f.cores, ramGb: f['ram-gb'], gpu: f.gpu, allowedProviders: providers, concurrencyCap: f.cap, capabilities, probePort: f['probe-port'] }, env, { rotate: f.rotate === true, fetch: doFetch });
  log(JSON.stringify({ record, token }));
  return 0;
}

function main(argv, env = process.env, log = (s) => process.stdout.write(`${s}\n`)) {
  const [cmd, id, ...rest] = argv;
  if (cmd === 'list') { log(JSON.stringify(listNodes(env))); return 0; }
  if (cmd === 'register') {
    const f = flags(rest);
    // An absent --providers flag is undefined, so registerNode keeps the stored list instead of clearing it.
    const providers = typeof f.providers === 'string' ? f.providers.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const capabilities = parseCapabilitiesFlag(f.capabilities);
    const { record, token } = registerNode({ id, address: f.address, cores: f.cores, ramGb: f['ram-gb'], gpu: f.gpu, allowedProviders: providers, concurrencyCap: f.cap, capabilities }, env, { rotate: f.rotate === true });
    log(JSON.stringify({ record, token }));
    return 0;
  }
  if (cmd === 'skills-sha') {
    const f = flags(rest);
    log(JSON.stringify(recordSkillsSha(id, typeof f.by === 'string' ? f.by : 'cli', env)));
    return 0;
  }
  process.stderr.write('usage: node src/node-registry.js register <id> [--address <ip>] [--cores <n>] [--ram-gb <n>] [--gpu <text>] [--providers a,b] [--cap <n>] [--rotate] | list | skills-sha <sha> [--by <who>]\n');
  return 2;
}

if (require.main === module) {
  try {
    mainAsync(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { process.stderr.write(`${e.message}\n`); process.exitCode = 1; });
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { publishedSha, behindTooLong, markBehindNotified, recordSkillsSha, readSkillsSha, nodesDir, staleMinutes, isValidNodeId, loadNodes, loadTokens, readNodeRecord, registerNode, verifyToken, recordHeartbeat, statusOf, pauseHoldsNodeWork, listNodes, sweepStale, normalizeCapabilities, reviewCapableMode, parseCapabilitiesFlag, main, mainAsync, probeNode, registerNodeProbed, subscribeHeartbeat, unsubscribeHeartbeat };
