'use strict';

// Gateway reachability check (feature cloud-agent-pool, step 1 of 3).
//
// checkGateway({ollamaUrl, connect, timeoutMs = 1000}) makes ONE TCP connect to the host and port of ollamaUrl through the injected connect
// (default: node:net) and resolves {reachable: true} or {reachable: false, host, port, reason} where reason is 'refused' | 'timeout' | 'error'.
// A malformed URL resolves as 'error'. It never throws. It has no timers of its own, no retries, no file writes and no lane registry access.
//
// connect({host, port, timeoutMs}) resolves one of 'open' | 'refused' | 'timeout'. Anything else, or a rejection, is reported as 'error'.

const net = require('node:net');

function defaultConnect({ host, port, timeoutMs }) {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host, port, timeout: timeoutMs });
    const done = (outcome) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch (e) { /* already closed */ }
      resolve(outcome);
    };
    socket.once('connect', () => done('open'));
    socket.once('timeout', () => done('timeout'));
    socket.once('error', (err) => done(err && err.code === 'ECONNREFUSED' ? 'refused' : 'error'));
  });
}

// Parses ollamaUrl into {host, port}. Returns null when the URL is malformed or has no usable host or port.
function parseTarget(ollamaUrl) {
  let u;
  try {
    u = new URL(String(ollamaUrl));
  } catch (e) {
    return null;
  }
  if (!u.hostname) return null;
  let port;
  if (u.port) port = Number(u.port);
  else if (u.protocol === 'http:') port = 80;
  else if (u.protocol === 'https:') port = 443;
  else return null;
  return { host: u.hostname, port };
}

async function checkGateway({ ollamaUrl, connect = defaultConnect, timeoutMs = 1000 } = {}) {
  try {
    const target = parseTarget(ollamaUrl);
    if (!target) return { reachable: false, host: null, port: null, reason: 'error' };
    const { host, port } = target;
    let outcome;
    try {
      outcome = await connect({ host, port, timeoutMs });
    } catch (e) {
      return { reachable: false, host, port, reason: 'error' };
    }
    if (outcome === 'open') return { reachable: true };
    const reason = outcome === 'refused' || outcome === 'timeout' ? outcome : 'error';
    return { reachable: false, host, port, reason };
  } catch (e) {
    return { reachable: false, host: null, port: null, reason: 'error' };
  }
}

module.exports = { checkGateway };
