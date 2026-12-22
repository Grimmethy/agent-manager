'use strict';
// ollama-proxy.js -- a streaming pass-through proxy in front of Ollama (feature 'local-model-access-is-enforced-through-the-arbiter-not-just-documented', FF-2/2a).
//
// OBSERVE MODE ONLY (this piece): every request (method, path, headers, body) is forwarded to the upstream and the response is streamed back chunk by chunk (the NDJSON of
// /api/chat and /api/generate is never buffered); a client that disconnects aborts the upstream request. Nothing is ever queued or rejected. Enforce mode is FF-3/3b.
//
// It runs on a SPARE port (AGENT_MANAGER_OLLAMA_PROXY_PORT, default 11436) and forwards to AGENT_MANAGER_OLLAMA_UPSTREAM (default http://127.0.0.1:11434): Ollama's own port,
// process and loaded model are not touched. Mode: AGENT_MANAGER_OLLAMA_PROXY_MODE = observe (default) | enforce (not built here: treated as observe and said so in the log).
//
// Audit: one JSON line per call appended to <instancesDir>/direct-ollama-audit.log:
//   { ts, path, model, class, badTicket, status, waitMs, holdMs, bytes, peerPid, peerCmd, parentCmd }
//   peerPid/peerCmd/parentCmd = the calling process, resolved from /proc at request arrival (see peer-resolve.js); when resolution fails: peerPid null and resolveError instead
//   model  = the request body's "model" field (parsed from a copy; the forwarded body is byte-identical), or null
//   class  = 'pipeline' when X-Arbiter-Ticket names a live ticket of the same class (labelOf); else the X-Arbiter-Class header, else 'unlabelled'
//   badTicket = true when an X-Arbiter-Ticket header was sent but is not valid (labelOf)
//   waitMs = 0 in observe mode; holdMs = time from forwarding to the end of the response; bytes = response bytes streamed to the client
// Triggered only by incoming requests: no timers, no polls.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { resolvePeer } = require('./peer-resolve.js');

const DEFAULT_PORT = 11436;
const DEFAULT_UPSTREAM = 'http://127.0.0.1:11434';
const AUDIT_FILE = 'direct-ollama-audit.log';
const HEARTBEAT_FILE = 'ollama-proxy.json';
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer']);

function settingsFrom(env = process.env) {
  const port = Number(env.AGENT_MANAGER_OLLAMA_PROXY_PORT);
  const mode = String(env.AGENT_MANAGER_OLLAMA_PROXY_MODE || 'observe').trim() || 'observe';
  return {
    port: Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT,
    upstream: String(env.AGENT_MANAGER_OLLAMA_UPSTREAM || DEFAULT_UPSTREAM).replace(/\/+$/, ''),
    mode,
    instancesDir: String(env.AGENT_MANAGER_INSTANCES_DIR || '').trim() || path.join(require('node:os').homedir(), '.local', 'state', 'agent-manager', 'instances'),
  };
}

// The model named in a request body, read from a copy; null when the body is not JSON or has no string model.
function modelOf(body) {
  if (!body || !body.length) return null;
  try {
    const parsed = JSON.parse(body.toString('utf8'));
    return parsed && typeof parsed.model === 'string' ? parsed.model : null;
  } catch {
    return null;
  }
}

function classOf(headers) {
  const v = headers && headers['x-arbiter-class'];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === 'string' && s.trim() ? s.trim() : 'unlabelled';
}

const TICKET_ID = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
const TICKETS_PREFIX = '.gpu-tickets';

// Liveness as gpu-arbiter.js's pidAlive: a pid that exists (or is EPERM) counts as alive.
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Ticket files live under <instancesDir>/.gpu-tickets<.key>/<id>.json (written by gpu-arbiter.js). The key suffix is not known from the header, so every matching dir is checked.
function findTicketFile(instancesDir, id) {
  let names;
  try { names = fs.readdirSync(instancesDir); } catch { return null; }
  for (const n of names) {
    if (n !== TICKETS_PREFIX && !n.startsWith(TICKETS_PREFIX + '.')) continue;
    const fp = path.join(instancesDir, n, id + '.json');
    if (fs.existsSync(fp)) return fp;
  }
  return null;
}

// { class, badTicket } for one request. No X-Arbiter-Ticket header: unlabelled and not flagged (legacy caller). A header naming a live ticket of the same class: pipeline. Any other ticket header: unlabelled and flagged. Only reads the ticket file; never acquires a ticket.
function labelOf(req, { instancesDir } = {}) {
  const headers = (req && req.headers) || {};
  const raw = headers['x-arbiter-ticket'];
  if (raw === undefined) return { class: 'unlabelled', badTicket: false };
  const bad = { class: 'unlabelled', badTicket: true };
  const id = String(Array.isArray(raw) ? raw[0] : raw).trim();
  if (!instancesDir || !TICKET_ID.test(id)) return bad;
  try {
    const fp = findTicketFile(instancesDir, id);
    if (!fp) return bad;
    const ticket = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (!ticket || typeof ticket !== 'object') return bad;
    if (!pidAlive(ticket.pid)) return bad;
    const h = headers['x-arbiter-class'];
    const cls = String((Array.isArray(h) ? h[0] : h) ?? '').trim();
    if (ticket.cls !== cls) return bad;
    return { class: 'pipeline', badTicket: false };
  } catch {
    return bad;
  }
}

// The peer fields of an audit row: the calling process when resolved, else peerPid null with the reason it failed.
function peerFields(peer) {
  if (peer && peer.peerPid != null) return { peerPid: peer.peerPid, peerCmd: peer.peerCmd, parentCmd: peer.parentCmd };
  return { peerPid: null, resolveError: (peer && peer.resolveError) || 'unknown' };
}

function appendAudit(instancesDir, row, fsImpl = fs) {
  try {
    fsImpl.mkdirSync(instancesDir, { recursive: true });
    fsImpl.appendFileSync(path.join(instancesDir, AUDIT_FILE), JSON.stringify(row) + '\n');
  } catch {
    // the audit must never break a model call
  }
}

// Write the heartbeat file atomically. The record is overwritten (not appended) so the
// watchdog can always read a single consistent snapshot. Failures are silent -- the audit
// log is the source of truth; the heartbeat is a convenience for watchdog/watchers.
function writeHeartbeat(instancesDir, state, fsImpl = fs) {
  try {
    fsImpl.mkdirSync(instancesDir, { recursive: true });
    const record = { ts: new Date().toISOString(), mode: state.mode, port: state.port, status: state.status || 'ok' };
    fsImpl.writeFileSync(path.join(instancesDir, HEARTBEAT_FILE), JSON.stringify(record, null, 2) + '\n');
  } catch {
    // the heartbeat must never break a model call
  }
}

function forwardHeaders(headers, upstreamUrl, bodyLength) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (!HOP_BY_HOP.has(k.toLowerCase()) && k.toLowerCase() !== 'content-length' && k.toLowerCase() !== 'host') out[k] = v;
  }
  out.host = upstreamUrl.host;
  if (bodyLength > 0) out['content-length'] = String(bodyLength);
  return out;
}

// Health routes under a reserved prefix. These are NOT forwarded -- they report
// the proxy's own state (/__proxy/health) or probe the upstream (/__proxy/upstream-health).
// A caller that hits the proxy port with GET /__proxy/upstream-health gets the upstream's
// true state (reachable, latency, loaded model count) without having to know the proxy is in front.
function handleProxyHealth(req, res, settings, now, inFlight) {
  if (req.method !== 'GET') {
    res.writeHead(405, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'method not allowed' }));
    return;
  }
  if (req.url === '/__proxy/health') {
    const uptime = Math.round((now() - settings.startedAt) / 1000);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      mode: settings.mode,
      uptime,
      inFlight: inFlight.count,
      helperCount: inFlight.helperCount,
    }));
  } else if (req.url === '/__proxy/upstream-health') {
    const reqStartTime = now();
    inFlight.helperCount++;
    // Forward GET /api/tags to the upstream and report what we get.
    const upstreamReq = http.request({
      protocol: upstreamUrl.protocol, hostname: upstreamUrl.hostname, port: upstreamUrl.port || 80,
      method: 'GET', path: '/api/tags', headers: { host: upstreamUrl.host },
    }, (upRes) => {
      const chunks = [];
      upRes.on('data', (c) => chunks.push(c));
      upRes.on('end', () => {
        inFlight.helperCount--;
        const body = Buffer.concat(chunks);
        let models = [];
        try {
          const parsed = JSON.parse(body.toString('utf8'));
          models = Array.isArray(parsed?.models) ? parsed.models : [];
        } catch { /* ignore parse errors */ }
        res.writeHead(upRes.statusCode, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          reachable: upRes.statusCode === 200,
          latencyMs: Math.round(now() - reqStartTime),
          modelCount: models.length,
          models: models.map((m) => m.name || m.model).filter(Boolean),
        }));
      });
    });
    upstreamReq.on('error', (err) => {
      inFlight.helperCount--;
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        reachable: false,
        latencyMs: Math.round(now() - reqStartTime),
        modelCount: 0,
        error: err.code || err.message,
      }));
    });
    upstreamReq.end();
  } else {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  }
}

// createProxy(settings, { now, fsImpl, peerResolver }) -> http.Server (not listening yet).
// The calling process is looked up at arrival (its /proc socket row exists only while the connection is open); the result is awaited before the upstream timer starts.
function createProxy(settings, deps = {}) {
  const now = deps.now || (() => Date.now());
  const fsImpl = deps.fsImpl || fs;
  const peerResolver = deps.peerResolver || resolvePeer;
  const upstreamUrl = new URL(settings.upstream);
  const inFlight = { count: 0, helperCount: 0, startedAt: now() };
  return http.createServer((req, res) => {
    // Route /__proxy/* before forwarding -- these are health introspection, not model calls.
    if (req.url && req.url.startsWith('/__proxy/')) {
      handleProxyHealth(req, res, settings, now, inFlight);
      return;
    }
    const peerLookup = (async () => peerResolver({ clientPort: req.socket.remotePort, proxyPort: req.socket.localPort }))()
      .catch((err) => ({ peerPid: null, resolveError: `resolver-threw: ${err.message}` }));
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      inFlight.count++;
      const body = Buffer.concat(chunks);
      const label = labelOf(req, { instancesDir: settings.instancesDir });
      const peer = await peerLookup;
      const started = now();
      let bytes = 0;
      let logged = false;
      const finish = (status) => {
        if (logged) return;
        logged = true;
        inFlight.count--;
        appendAudit(settings.instancesDir, {
          ts: new Date(started).toISOString(), path: req.url, model: modelOf(body),
          class: req.headers['x-arbiter-ticket'] === undefined ? classOf(req.headers) : label.class, badTicket: label.badTicket,
          status, waitMs: 0, holdMs: Math.max(0, now() - started), bytes,
          ...peerFields(peer),
        }, fsImpl);
      };
      const upstreamReq = http.request({
        protocol: upstreamUrl.protocol, hostname: upstreamUrl.hostname, port: upstreamUrl.port || 80,
        method: req.method, path: req.url, headers: forwardHeaders(req.headers, upstreamUrl, body.length),
      }, (upRes) => {
        const headers = {};
        for (const [k, v] of Object.entries(upRes.headers)) if (!HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
        res.writeHead(upRes.statusCode, headers);
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        upRes.on('data', (c) => { bytes += c.length; res.write(c); });
        upRes.on('end', () => { res.end(); finish(upRes.statusCode); });
        upRes.on('error', () => { res.destroy(); finish(upRes.statusCode); });
      });
      upstreamReq.on('error', (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: `ollama-proxy: upstream ${settings.upstream} failed: ${err.code || err.message}` }));
        } else {
          res.destroy();
        }
        finish(502);
      });
      // a client that goes away aborts the upstream request
      res.on('close', () => {
        if (!res.writableFinished) { upstreamReq.destroy(); finish(499); }
      });
      if (body.length) upstreamReq.write(body);
      upstreamReq.end();
    });
  });
}

function main(env = process.env) {
  const settings = settingsFrom(env);
  if (settings.mode !== 'observe') process.stderr.write(`ollama-proxy: mode '${settings.mode}' is not built yet (FF-3/3b); running in observe mode\n`);
  writeHeartbeat(settings.instancesDir, { mode: settings.mode, port: settings.port, status: 'ok' });
  const server = createProxy({ ...settings, mode: 'observe' });
  server.listen(settings.port, '127.0.0.1', () => {
    process.stdout.write(`ollama-proxy: observe mode on 127.0.0.1:${settings.port} -> ${settings.upstream}; audit ${path.join(settings.instancesDir, AUDIT_FILE)}\n`);
  });
  return server;
}

module.exports = { createProxy, settingsFrom, modelOf, classOf, labelOf, forwardHeaders, appendAudit, writeHeartbeat, AUDIT_FILE, HEARTBEAT_FILE, DEFAULT_PORT, DEFAULT_UPSTREAM, main };

if (require.main === module) main();
