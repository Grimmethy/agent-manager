'use strict';

// Site traffic monitor for grimm (multi-node plan, piece 2e): pauses this machine's Agent Manager workers while the Property Forager site is in use, so the
// people using it get the machine, and lets the work resume when they are gone.
//
// The signal: sockets in state ESTABLISHED or TIME-WAIT whose LOCAL port is 8080 (the pf-web front door), 3002 (the public backend it proxies to) or 3010 (the
// admin port), read with `ss -tanH`. There is no request log to read: pf-web is a plain node server that logs nothing, and 0 such sockets is the measured idle
// baseline (2026-11-11). TIME-WAIT keeps a request visible for about a minute after its connection closes, so short requests are not missed between passes.
// A TIME-WAIT socket whose PEER is this machine itself (127.x or ::1) is not counted: the host's own once-a-minute health sampler (pf-health-sample.timer,
// 127.0.0.1:8080) left one every minute, which kept the node paused for ever (6 h "stuck" alert, 2026-11-11). Loopback ESTABLISHED sockets still count, so a
// request being served right now is seen wherever it comes from; only the minute-long afterglow of a loopback-only request is dropped.
//
// A known probe can announce itself: touching the marker file (AGENT_MANAGER_SITE_PROBE_MARKER, default ~/.local/state/agent-manager/site-probe-marker) makes the
// monitor ignore ESTABLISHED sockets whose peer is this machine for AGENT_MANAGER_SITE_PROBE_TTL_S seconds (default 12) after the file's modification time. The
// owner's uptime probe reaches the site through the cloudflared tunnel, which connects from 127.0.0.1 every 2 minutes, and kept the node paused for ever.
// Only loopback ESTABLISHED sockets are ignored in that window; a visitor from the LAN or the tailnet still counts, and a marker nobody refreshes stops
// mattering after the 12 seconds, so a dead probe cannot blind the monitor.
//
// Each pass (default every 10 seconds):
//   traffic       at least AGENT_MANAGER_SITE_PAUSE_MIN_SOCKETS site sockets (default 1: any one; grimm runs with 3): setPause('node', {source: "site-traffic", reason: "site in use",
//                 ttlMin: 10}), refreshing the 10 minute expiry. A pause someone else set here (any other source, for example the operator's) is left exactly as it is.
//                 Fewer sockets than that count as no traffic.
//   no traffic    after AGENT_MANAGER_SITE_IDLE_MIN minutes (default 5) without any, the node pause is cleared, but ONLY when its source is site-traffic.
//   backstop      load average above AGENT_MANAGER_SITE_MAX_LOAD (default 3.0) or free RAM below AGENT_MANAGER_SITE_MIN_FREE_GB (default 3, MemAvailable) pauses with
//                 source site-backstop and clears when both are back under the limits, so the live site is protected even before anyone has opened it.
//   ss fails      nothing is changed: a failed read is not "idle". The 10 minute expiry on every pause this monitor sets is what makes it fail-open: a dead monitor
//                 can never leave the machine paused for long, and a graceful stop clears its own pause at once.
//   stuck         a node pause (any source) seen continuously for more than AGENT_MANAGER_SITE_STUCK_HOURS (default 6) raises ONE urgent notification through
//                 src/notify.js, key pause-stuck:<hostname>. The clock is in memory, so a restart of the monitor restarts it.
// Logging: one line per state change (paused, resumed, backstop on/off, ss failing or recovered, stuck), never one per pass.
//
// Run: node src/site-traffic-monitor.js          (the loop; SIGTERM or SIGINT stop it and clear its own pause)
//      node src/site-traffic-monitor.js --once   (one pass, prints the result as JSON, for tests and cron)

const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { EventEmitter } = require('events');
const net = require('net');
const { setPause, clearPause, readPause } = require('./worker-switch.js');
const { notify } = require('./notify.js');

const SITE_PORTS = [8080, 3002, 3010, 3001];
const COUNTED_STATES = ['ESTAB', 'TIME-WAIT'];
const PAUSE_TTL_MIN = 10;
const OWN_SOURCES = ['site-traffic', 'site-backstop'];

function numberFrom(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Grimm (the host that serves the Property Forager site) defaults to a 10 minute idle window; every other machine keeps the global 5.
function isGrimm(hostname) {
  return String(hostname || '').split('.')[0] === 'grimm';
}

// AGENT_MANAGER_SITE_PORTS is a comma-separated list of local ports; unset, empty or with no valid port it falls back to SITE_PORTS.
function sitePortsFrom(raw) {
  const ports = String(raw || '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0 && n <= 65535);
  return ports.length ? ports : SITE_PORTS;
}

function config(env = process.env, hostname = os.hostname()) {
  return {
    sitePorts: sitePortsFrom(env.AGENT_MANAGER_SITE_PORTS),
    idleMin: numberFrom(env.AGENT_MANAGER_SITE_IDLE_MIN, isGrimm(hostname) ? 10 : 5),
    maxLoad: numberFrom(env.AGENT_MANAGER_SITE_MAX_LOAD, 3.0),
    minFreeGb: numberFrom(env.AGENT_MANAGER_SITE_MIN_FREE_GB, 3),
    pollS: numberFrom(env.AGENT_MANAGER_SITE_POLL_S, 10),
    stuckHours: numberFrom(env.AGENT_MANAGER_SITE_STUCK_HOURS, 6),
    probeMarker: env.AGENT_MANAGER_SITE_PROBE_MARKER || path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager', 'site-probe-marker'),
    probeTtlS: numberFrom(env.AGENT_MANAGER_SITE_PROBE_TTL_S, 12),
    // How many site sockets count as 'site in use' (default 1: any one). Fewer than this is treated as no traffic: it starts no pause, does not refresh one, and lets one lapse.
    minSockets: Math.max(1, Math.floor(numberFrom(env.AGENT_MANAGER_SITE_PAUSE_MIN_SOCKETS, 1))),
  };
}

// True for an `ss` address (127.0.0.1:44000, [::1]:44000, [::ffff:127.0.0.1]:44000) whose host part is the loopback interface.
function isLoopbackAddress(addr) {
  const host = String(addr || '').slice(0, String(addr || '').lastIndexOf(':')).replace(/^\[|\]$/g, '').toLowerCase();
  return host === '::1' || /^127\./.test(host) || /^::ffff:127\./.test(host);
}

// Counts the ESTABLISHED sockets, and the TIME-WAIT sockets whose peer is not this machine, whose local port is a site port in the output of `ss -tanH`
// (columns: state, recv-q, send-q, local, peer).
// The sockets the count is made of, from the output of `ss -tanH` (columns: state, recv-q, send-q, local, peer): every ESTABLISHED socket, and every TIME-WAIT
// socket whose peer is not this machine, on a site local port. Returns [{peer, local, class}], class being classifyPeer of the peer address.
function countedSockets(ssOutput, { ignoreLoopbackEstab = false, ports = SITE_PORTS } = {}) {
  const sockets = [];
  for (const line of String(ssOutput || '').split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5 || !COUNTED_STATES.includes(cols[0])) continue;
    const local = Number(cols[3].slice(cols[3].lastIndexOf(':') + 1));
    if (!ports.includes(local)) continue;
    if (cols[0] === 'TIME-WAIT' && isLoopbackAddress(cols[4])) continue;
    if (ignoreLoopbackEstab && isLoopbackAddress(cols[4])) continue; // only ESTAB is left here: loopback TIME-WAIT was skipped above
    const peer = cols[4];
    sockets.push({ peer, local, class: classifyPeer(peer.slice(0, peer.lastIndexOf(':'))) });
  }
  return sockets;
}

function countSiteSockets(ssOutput, opts) {
  return countedSockets(ssOutput, opts).length;
}

// The pause line: 'paused: site in use (N sockets: peer->local class, ...)', one entry per counted socket.
function formatPauseLine(sockets) {
  return `paused: site in use (${sockets.length} sockets: ${sockets.map((s) => `${s.peer}->${s.local} ${s.class}`).join(', ')})`;
}

// Classifies a peer address (as ss prints it, without the port) for the recent-pauses list: 'loopback' (127/8, ::1), 'tailnet' (100.64.0.0/10), 'lan' (RFC 1918,
// IPv6 unique-local fc00::/7 and link-local fe80::/10) or 'other'. Unparsable input is 'other'.
function classifyPeer(ip) {
  let host = String(ip || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  const zone = host.indexOf('%');
  if (zone >= 0) host = host.slice(0, zone);
  if (host.startsWith('::ffff:') && net.isIPv4(host.slice(7))) host = host.slice(7);
  if (net.isIPv4(host)) {
    const [a, b] = host.split('.').map(Number);
    if (a === 127) return 'loopback';
    if (a === 100 && b >= 64 && b <= 127) return 'tailnet';
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'lan';
    return 'other';
  }
  if (net.isIPv6(host)) {
    const groups = host.split(':');
    // ::1 in any spelling: every group before the last is zero (or empty, from '::'), and the last is 1.
    if (groups.slice(0, -1).every((g) => /^0*$/.test(g)) && /^0*1$/.test(groups[groups.length - 1])) return 'loopback';
    const first = parseInt(groups[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80) return 'lan';
    return 'other';
  }
  return 'other';
}

// Parses the ESTABLISHED rows of `ss -tanH` output into [{peer, local, class}]: peer is the remote address:port as ss prints it, local is the local port,
// class is classifyPeer of the remote address. Rows in other states and malformed rows are skipped. Pure: no logging, no I/O.
function parseEstabSockets(ssOutput) {
  const sockets = [];
  for (const line of String(ssOutput || '').split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5 || cols[0] !== 'ESTAB') continue;
    const local = Number(cols[3].slice(cols[3].lastIndexOf(':') + 1));
    const peerIdx = cols[4].lastIndexOf(':');
    if (peerIdx < 0 || !Number.isInteger(local) || local <= 0) continue;
    sockets.push({ peer: cols[4], local, class: classifyPeer(cols[4].slice(0, peerIdx)) });
  }
  return sockets;
}

// Available memory in GB (MemAvailable counts reclaimable cache; os.freemem() does not), rounded to two places.
function freeRamGb(readMeminfo = () => fs.readFileSync('/proc/meminfo', 'utf8'), freemem = os.freemem) {
  let bytes = freemem();
  try {
    const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(readMeminfo());
    if (m) bytes = Number(m[1]) * 1024;
  } catch (e) { /* no /proc/meminfo: keep os.freemem */ }
  return Math.round((bytes / (1024 * 1024 * 1024)) * 100) / 100;
}

// The activity file pf-backend writes: one line per signed-in use, '<time> <account id>', the time as epoch milliseconds or an ISO date. Lines that do not parse
// are skipped; a file with no valid line is 'no valid lines'. Returns {entries: [{at, account}]} or {error}. Account ids stay in memory and are never logged.
function parseActivity(raw) {
  const entries = [];
  for (const line of String(raw || '').split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const at = /^\d+$/.test(parts[0]) ? Number(parts[0]) : Date.parse(parts[0]);
    if (!Number.isFinite(at)) continue;
    entries.push({ at, account: parts[1] });
  }
  return entries.length ? { entries } : { error: 'no valid lines' };
}

function readActivityFile(file) {
  try {
    return parseActivity(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return { error: 'unreadable' };
  }
}

// The distinct accounts whose time is inside the idle window before `at`, and the newest of those times. Future times beyond 2 s are not trusted.
function activeAccounts(entries, at, windowMs) {
  const accounts = new Set();
  let newest = null;
  for (const e of entries) {
    if (e.at > at + 2000 || at - e.at >= windowMs) continue;
    accounts.add(e.account);
    if (newest === null || e.at > newest) newest = e.at;
  }
  return { count: accounts.size, newest };
}

// The recent site-traffic pauses: a JSON array of {start, end, durationMs, peers: [{peer, local, class}]} in the monitor's state directory, newest last. Only the
// last RECENT_PAUSES_KEEP are kept (the bound is for the owner to confirm). Written on a resume or a stop, never per pass.
const RECENT_PAUSES_KEEP = 20;
const RECENT_PEERS_KEEP = 20;

function recentPausesPath(env = process.env) {
  return path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager', 'site-traffic-recent-pauses.json');
}

// {pauses} on success, {error} when the file exists but cannot be used. A missing file is an empty list.
function readRecentPauses(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return e.code === 'ENOENT' ? { pauses: [] } : { error: String((e && e.message) || e).slice(0, 80) };
  }
  try {
    const pauses = JSON.parse(raw);
    return Array.isArray(pauses) ? { pauses } : { error: 'not a JSON array' };
  } catch (e) {
    return { error: 'not valid JSON' };
  }
}

// Writes a temp file and renames it into place, so a crash cannot leave a half-written list.
function writeRecentPauses(file, pauses) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(pauses, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

// Appends one finished site-traffic pause. An unusable file is replaced by a fresh list (logged). A write failure is logged; the pause itself still stands.
function appendRecentPause(file, episode, end, log) {
  const { pauses, error } = readRecentPauses(file);
  if (error) log(`recent pauses unreadable (${error}), starting empty`);
  const list = error ? [] : pauses;
  list.push({ start: new Date(episode.start).toISOString(), end: new Date(end).toISOString(), durationMs: end - episode.start, peers: episode.peers });
  try {
    writeRecentPauses(file, list.slice(-RECENT_PAUSES_KEEP));
  } catch (e) {
    log(`recent pauses not saved (${String((e && e.message) || e).slice(0, 80)})`);
  }
}

// Remembers each distinct peer and local port seen during one pause, up to RECENT_PEERS_KEEP.
function addPeers(list, sockets) {
  for (const s of sockets) {
    if (list.length >= RECENT_PEERS_KEEP) return;
    if (!list.some((p) => p.peer === s.peer && p.local === s.local)) list.push({ peer: s.peer, local: s.local, class: s.class });
  }
}

// --recent: prints the recent site-traffic pauses, oldest first. Returns the exit code.
function printRecent(file, out, err) {
  const { pauses, error } = readRecentPauses(file);
  if (error) {
    err(`recent pauses unreadable (${error}): ${file}`);
    return 1;
  }
  if (pauses.length === 0) {
    out('no recent pauses');
    return 0;
  }
  for (const p of pauses) {
    const peers = (p.peers || []).map((x) => `${x.peer}->${x.local} ${x.class}`).join(', ') || 'none';
    out(`${p.start} -> ${p.end}  ${p.durationMs} ms  peers: ${peers}`);
  }
  return 0;
}

function runSsDefault() {
  return new Promise((resolve, reject) => {
    execFile('ss', ['-tanH'], { timeout: 5000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

function markerMtimeDefault(file) {
  try { return fs.statSync(file).mtimeMs; } catch (e) { return null; }
}

function createMonitor({ env = process.env, recentFile = recentPausesPath(env), markerMtime = markerMtimeDefault, now = () => Date.now(), runSs = runSsDefault, loadavg = os.loadavg, readMeminfo, freemem, send = notify, log = () => {}, hostname = os.hostname() } = {}) {
  const cfg = config(env, hostname);
  const events = new EventEmitter();
  let episode = null; // the open site-traffic pause, from its first pass to its resume: {start (ms), peers}
  // Finishes the open site-traffic pause at `end` and appends it to the recent-pauses file. Called on a resume or a stop, never per pass.
  function closeEpisode(end) {
    if (!episode) return;
    appendRecentPause(recentFile, episode, end, log);
    episode = null;
  }
  const state = { lastTrafficAt: null, pausedSince: null, stuckAlerted: false, ssFailing: false, backstopOn: false, paused: false, activityMode: null };
  // The activity file cache: re-read only when its mtime or size changes (one stat per pass).
  const activityCache = { key: null, result: null };
  function readActivityCached(file) {
    let st;
    try {
      st = fs.statSync(file);
    } catch (e) {
      activityCache.key = null;
      return { error: e.code === 'ENOENT' ? 'missing' : 'unreadable' };
    }
    const key = `${st.mtimeMs}:${st.size}`;
    if (key !== activityCache.key) {
      activityCache.key = key;
      activityCache.result = readActivityFile(file);
    }
    return activityCache.result;
  }
  // The activity from the pf-backend file: {entries} when the file is usable, null when connections decide. Logs on each change of mode, never per pass.
  function activityFor() {
    const file = env.AGENT_MANAGER_SITE_ACTIVITY_FILE || '';
    const result = file ? readActivityCached(file) : { error: 'unset' };
    const mode = result.error || 'usable';
    if (mode !== state.activityMode) {
      state.activityMode = mode;
      if (mode === 'usable') log('reading the activity file');
      else if (mode === 'unset') log('no activity file set, counting connections');
      else log(`activity file ${mode}, counting connections`);
    }
    return result.error ? null : result;
  }
  const pauseOpts = (source, reason) => ({ reason, source, ttlMin: PAUSE_TTL_MIN });

  async function pass() {
    const at = now();
    let out;
    try {
      out = await runSs();
    } catch (e) {
      if (!state.ssFailing) log(`ss failed (${String((e && e.message) || e).slice(0, 80)}); leaving the pause as it is`);
      state.ssFailing = true;
      return { action: 'ss-failed' };
    }
    if (state.ssFailing) log('ss works again');
    state.ssFailing = false;

    const mtime = markerMtime(cfg.probeMarker);
    const markerAge = typeof mtime === 'number' ? at - mtime : Infinity;
    const probeWindow = markerAge <= cfg.probeTtlS * 1000 && markerAge >= -2000;
    const counted = countedSockets(out, { ignoreLoopbackEstab: probeWindow, ports: cfg.sitePorts });
    const sockets = counted.length;
    const load = Math.round(loadavg()[0] * 100) / 100;
    const freeGb = freeRamGb(readMeminfo, freemem);
    const overLimits = load > cfg.maxLoad || freeGb < cfg.minFreeGb;
    // A lane-scoped marker (non-empty lanes list) does not pause the whole node, so the monitor reads it as no pause.
    const wholeNode = (m) => (m && !(Array.isArray(m.lanes) && m.lanes.length) ? m : null);
    let current = wholeNode(readPause('node', env, at));
    let action = 'none';
    const foreign = () => current && !OWN_SOURCES.includes(current.source);

    // With an activity file, a signed-in account decides (no connection starts a pause); otherwise the connection count does, as before.
    const activity = activityFor();
    const recent = activity ? activeAccounts(activity.entries, at, cfg.idleMin * 60 * 1000) : null;
    const active = activity ? recent.count > 0 : sockets >= cfg.minSockets;
    if (active) {
      state.lastTrafficAt = activity ? Math.min(recent.newest, at) : at;
      if (!foreign()) {
        const newlyPaused = !current || current.source !== 'site-traffic';
        const reason = activity ? `signed-in account active (${recent.count} ${recent.count === 1 ? 'account' : 'accounts'})` : 'site in use';
        setPause('node', pauseOpts('site-traffic', reason), env, at);
        if (newlyPaused) {
          log(activity ? `paused: ${reason}` : formatPauseLine(counted));
          events.emit('node-pause', { source: 'site-traffic', paused: true });
        }
        if (newlyPaused || !episode) episode = { start: at, peers: [] };
        if (!activity) addPeers(episode.peers, counted);
        action = 'paused';
      }
    } else if (current && current.source === 'site-traffic') {
      if (state.lastTrafficAt === null) state.lastTrafficAt = at; // after a restart, count the idle time from now
      if (at - state.lastTrafficAt >= cfg.idleMin * 60 * 1000) {
        clearPause('node', env);
        log(`resumed: no site traffic for ${cfg.idleMin} minutes`);
        closeEpisode(at);
        action = 'resumed';
      }
    }

    current = wholeNode(readPause('node', env, at));
    if (overLimits) {
      if (!current || current.source === 'site-backstop') {
        setPause('node', pauseOpts('site-backstop', load > cfg.maxLoad ? `load ${load}` : `free RAM ${freeGb} GB`), env, at);
        if (!state.backstopOn) log(`paused: backstop (load ${load}, free RAM ${freeGb} GB)`);
        state.backstopOn = true;
        action = 'backstop';
      }
    } else {
      if (current && current.source === 'site-backstop') {
        clearPause('node', env);
        log('resumed: load and free RAM are back under the limits');
        action = 'backstop-cleared';
      }
      state.backstopOn = false;
    }

    current = wholeNode(readPause('node', env, at));
    state.paused = current !== null;
    if (current === null) {
      state.pausedSince = null;
      state.stuckAlerted = false;
    } else {
      if (state.pausedSince === null) state.pausedSince = at;
      if (!state.stuckAlerted && at - state.pausedSince > cfg.stuckHours * 60 * 60 * 1000) {
        state.stuckAlerted = true;
        log(`stuck: this machine has been paused for more than ${cfg.stuckHours} hours`);
        await send({ level: 'urgent', key: `pause-stuck:${hostname}`, title: `${hostname} has been paused for more than ${cfg.stuckHours} hours`, text: `The node pause on ${hostname} (source ${current.source}) has not ended.` }, { env, now: () => at });
      }
    }
    return { action, sockets, load, freeGb, paused: state.paused, probeWindow };
  }

  // A graceful stop clears the pause this monitor set, so a restart does not leave the machine paused until the expiry.
  function shutdown() {
    const current = readPause('node', env, now());
    if (current && OWN_SOURCES.includes(current.source)) {
      clearPause('node', env);
      log('stopped: cleared my pause');
      if (current.source === 'site-traffic') closeEpisode(now());
    }
  }

  return { pass, shutdown, state, cfg, events };
}

// Logs go to stderr (the journal captures both streams), so `--once` leaves stdout as exactly one JSON line even when the pass logs a state change.
async function main(argv = process.argv.slice(2), env = process.env, io = {}) {
  const out = io.out || ((s) => process.stdout.write(`${s}\n`));
  const err = io.err || ((s) => process.stderr.write(`${s}\n`));
  const log = (line) => err(`[site-traffic] ${new Date().toISOString()} ${line}`);
  const recentFile = io.recentFile || recentPausesPath(env);
  if (argv.includes('--recent')) return printRecent(recentFile, out, err);
  const monitor = createMonitor({ env, log, runSs: io.runSs, recentFile });
  if (argv.includes('--once')) {
    out(JSON.stringify(await monitor.pass()));
    return 0;
  }
  let stopping = false;
  const stop = () => { stopping = true; };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  log(`started (poll ${monitor.cfg.pollS}s, idle ${monitor.cfg.idleMin} min, load limit ${monitor.cfg.maxLoad}, free RAM limit ${monitor.cfg.minFreeGb} GB)`);
  while (!stopping) {
    try { await monitor.pass(); } catch (e) { log(`pass error: ${String((e && e.message) || e).slice(0, 100)}`); }
    await new Promise((r) => setTimeout(r, monitor.cfg.pollS * 1000));
  }
  monitor.shutdown();
  return 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}

module.exports = { config, countSiteSockets, countedSockets, classifyPeer, parseEstabSockets, formatPauseLine, recentPausesPath, freeRamGb, createMonitor, main, SITE_PORTS, PAUSE_TTL_MIN, RECENT_PAUSES_KEEP };
