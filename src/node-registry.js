'use strict';

// Node registry: which machines are part of this Agent Manager, whether they are alive, and who to tell when one goes quiet (multi-node plan, piece 2c).
//
// Two small files in the nodes directory (AGENT_MANAGER_NODES_DIR, default $HOME/.local/state/agent-manager/nodes), both outside any repository:
//   nodes.json         a map id -> record {id, address, cores, ramGb, gpu, allowedProviders, concurrencyCap, pauseRules, lastSeen, lastAddress, state, load,
//                      freeRamGb, paused}; written atomically.
//   nodes-tokens.json  a map id -> token string, mode 600. A token is created when a node is registered and printed ONCE; it is never part of a node record.
//
// behindSince (node code sync, piece 5a): the heartbeat time at which a node's codeSha first differed from the sha wok published for agent-manager
// (latest.json in AGENT_MANAGER_CODE_PUBLISH_DIR, default <AGENT_MANAGER_PIPELINE_DIR>/code-publish). Set on the first mismatch, kept while it lasts,
// deleted when the shas match, left alone when either sha is unknown. Stored with the record, so a registry restart keeps the clock.
//
// behindTooLong / markBehindNotified (node code sync, piece 5b): a heartbeat whose behindSince is older than AGENT_MANAGER_NODE_BEHIND_MIN minutes (default 30)
// earns ONE summary notice per episode (src/node-registry-server.js); behindNotified on the record holds the stamp already noticed, so the same episode is not
// announced again, and it is what a later recovery notice checks. Neither runs on a timer: the heartbeat is the trigger.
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
// CLI (the dashboard's GET /api/nodes shells out to `list`):
//   node src/node-registry.js register <id> [--address <ip>] [--cores <n>] [--ram-gb <n>] [--gpu <text>] [--providers <a,b>] [--cap <n>] [--rotate]
//   node src/node-registry.js list

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { writeJsonAtomicSync } = require('./atomic-write.js');
const { notify } = require('./notify.js');
const { readPublished } = require('./node-code-publish.js');

const NODE_ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const HEARTBEAT_STATES = ['up', 'off'];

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

const loadNodes = (env = process.env) => readMap(path.join(nodesDir(env), 'nodes.json'));
const loadTokens = (env = process.env) => readMap(path.join(nodesDir(env), 'nodes-tokens.json'));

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

// Creates or updates a node and returns {record, token}. The token is returned only when a new one was made (a new node, or rotate true); updating an
// existing node's details keeps its token and returns token null.
function registerNode(spec = {}, env = process.env, { rotate = false } = {}) {
  if (!isValidNodeId(spec.id)) throw new Error(`invalid node id ${JSON.stringify(spec.id)} (lowercase letters, digits and dashes, at most 31 characters)`);
  const nodes = loadNodes(env);
  const tokens = loadTokens(env);
  const previous = nodes[spec.id] || {};
  const providers = Array.isArray(spec.allowedProviders) ? spec.allowedProviders.map(String) : [];
  const record = {
    ...previous,
    id: spec.id,
    address: String(spec.address || ''),
    cores: positiveNumber(spec.cores, 'cores'),
    ramGb: positiveNumber(spec.ramGb, 'ramGb'),
    gpu: String(spec.gpu || ''),
    allowedProviders: providers,
    concurrencyCap: positiveNumber(spec.concurrencyCap, 'concurrencyCap'),
    lanes: Array.isArray(spec.lanes) ? spec.lanes : (Array.isArray(previous.lanes) ? previous.lanes : []),
    hourlyPrice: spec.hourlyPrice === undefined || spec.hourlyPrice === null || spec.hourlyPrice === '' ? (previous.hourlyPrice ?? null) : positiveNumber(spec.hourlyPrice, 'hourlyPrice'),
    startTimeoutSec: spec.startTimeoutSec === undefined || spec.startTimeoutSec === null || spec.startTimeoutSec === '' ? (previous.startTimeoutSec ?? null) : positiveNumber(spec.startTimeoutSec, 'startTimeoutSec'),
    pauseRules: spec.pauseRules && typeof spec.pauseRules === 'object' ? spec.pauseRules : (previous.pauseRules || {}),
    lastSeen: previous.lastSeen || null,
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

// The sha wok published for agent-manager, or null when nothing usable is published (never throws).
function publishedSha(env) {
  const dir = String(env.AGENT_MANAGER_CODE_PUBLISH_DIR || '').trim()
    || (String(env.AGENT_MANAGER_PIPELINE_DIR || '').trim() ? path.join(String(env.AGENT_MANAGER_PIPELINE_DIR).trim(), 'code-publish') : '');
  if (!dir) return null;
  const entry = readPublished(dir, 'agent-manager');
  return entry && typeof entry.sha === 'string' ? codeShaOrNull(entry.sha) : null;
}

// Records a heartbeat for a registered node and returns its record plus previousBehindSince (the stamp before this heartbeat, or null; not stored). Throws on an unknown node, an unusable state or a non-boolean paused.
function recordHeartbeat(payload = {}, env = process.env, now = Date.now()) {
  const nodes = loadNodes(env);
  const record = nodes[payload.id];
  if (!isValidNodeId(payload.id) || !record) throw new Error(`unknown node ${JSON.stringify(payload.id)}`);
  const state = payload.state === undefined ? 'up' : payload.state;
  if (!HEARTBEAT_STATES.includes(state)) throw new Error(`state must be one of ${HEARTBEAT_STATES.join(', ')}`);
  if (payload.paused !== undefined && typeof payload.paused !== 'boolean') throw new Error('paused must be true or false');
  const updated = {
    ...record,
    lastSeen: new Date(now).toISOString(),
    lastAddress: typeof payload.address === 'string' ? payload.address.slice(0, 64) : (record.lastAddress || ''),
    state,
    load: numberOrNull(payload.load),
    freeRamGb: numberOrNull(payload.freeRamGb),
    paused: payload.paused === true,
    codeSha: codeShaOrNull(payload.codeSha),
  };
  const wokSha = publishedSha(env);
  if (wokSha && updated.codeSha) {
    if (updated.codeSha === wokSha) delete updated.behindSince;
    else if (!updated.behindSince) updated.behindSince = updated.lastSeen;
  }
  nodes[payload.id] = updated;
  saveNodes(nodes, env);
  return { ...updated, previousBehindSince: record.behindSince || null };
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
function markBehindNotified(id, stamp, env = process.env) {
  const nodes = loadNodes(env);
  if (!nodes[id]) return false;
  if (stamp === null) delete nodes[id].behindNotified;
  else nodes[id].behindNotified = stamp;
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

// Resolves with the node's record once its lastSeen is at or after sinceIso; rejects after timeoutSec. Event-driven: fs.watch on the nodes directory (the
// heartbeat rewrites nodes.json) plus ONE setTimeout deadline. No polling and no interval.
function awaitFirstHeartbeat(id, sinceIso, timeoutSec, env = process.env) {
  const since = Date.parse(sinceIso);
  const timeoutMs = Number(timeoutSec) > 0 ? Number(timeoutSec) * 1000 : 0;
  if (!Number.isFinite(since) || !timeoutMs) return Promise.reject(new Error('await-heartbeat needs --since <ISO time> and a positive --timeout <seconds>'));
  return new Promise((resolve, reject) => {
    let watcher = null;
    let timer = null;
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (watcher) watcher.close();
      clearTimeout(timer);
      fn(value);
    };
    const check = () => {
      const rec = loadNodes(env)[id];
      if (rec && Date.parse(rec.lastSeen) >= since) settle(resolve, rec);
    };
    timer = setTimeout(() => settle(reject, new Error(`node ${id} sent no first heartbeat within ${timeoutSec} s (its start timeout); check that the node is running and can reach wok`)), timeoutMs);
    try {
      watcher = fs.watch(nodesDir(env), check);
    } catch (e) {
      settle(reject, e);
      return;
    }
    check();
  });
}

function awaitHeartbeatCli(argv, env = process.env) {
  const f = flags(argv.slice(1));
  return awaitFirstHeartbeat(argv[0], String(f.since || ''), Number(f.timeout), env).then(() => 0);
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

function main(argv, env = process.env, log = (s) => process.stdout.write(`${s}\n`)) {
  const [cmd, id, ...rest] = argv;
  if (cmd === 'list') { log(JSON.stringify(listNodes(env))); return 0; }
  if (cmd === 'register') {
    const f = flags(rest);
    const providers = typeof f.providers === 'string' ? f.providers.split(',').map((s) => s.trim()).filter(Boolean) : [];
    const { record, token } = registerNode({ id, address: f.address, cores: f.cores, ramGb: f['ram-gb'], gpu: f.gpu, allowedProviders: providers, concurrencyCap: f.cap }, env, { rotate: f.rotate === true });
    log(JSON.stringify({ record, token }));
    return 0;
  }
  process.stderr.write('usage: node src/node-registry.js register <id> [--address <ip>] [--cores <n>] [--ram-gb <n>] [--gpu <text>] [--providers a,b] [--cap <n>] [--rotate] | list\n');
  return 2;
}

if (require.main === module) {
  try {
    const argv = process.argv.slice(2);
    if (argv[0] === 'await-heartbeat') {
      awaitHeartbeatCli(argv.slice(1)).then((code) => { process.exitCode = code; }, (e) => { process.stderr.write(`${e.message}\n`); process.exitCode = 1; });
    } else {
      process.exitCode = main(argv);
    }
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { awaitFirstHeartbeat, awaitHeartbeatCli, publishedSha, behindTooLong, markBehindNotified, nodesDir, staleMinutes, isValidNodeId, loadNodes, loadTokens, registerNode, verifyToken, recordHeartbeat, statusOf, listNodes, sweepStale, main };
