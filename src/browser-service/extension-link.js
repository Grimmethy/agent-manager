'use strict';

const net = require('node:net');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const LOOPBACK = '127.0.0.1';

// Newline-delimited JSON link to one browser extension, served on 127.0.0.1 only.
// Events: 'connected', 'disconnected', 'rejected-connection', 'protocol-error',
// 'unmatched-reply', 'socket-error', 'server-error'.
// No heartbeat, no reconnect, no timers: a command with no reply stays pending
// until the socket closes.
function createExtensionLink({ host, port } = {}) {
  if (host !== LOOPBACK) {
    throw new Error(`extension-link: host must be ${LOOPBACK}, got ${String(host)}`);
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('extension-link: port must be an integer 0-65535');
  }

  const emitter = new EventEmitter();
  const pending = new Map(); // commandId -> { resolve, reject }
  let server = null;
  let socket = null;
  let buffer = '';

  function rejectAll(reason) {
    for (const entry of pending.values()) {
      entry.reject(new Error(reason));
    }
    pending.clear();
  }

  function handleLine(sock, line) {
    if (line.trim() === '') return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      emitter.emit('protocol-error', { line, error: err });
      sock.destroy();
      return;
    }
    const id = msg && typeof msg === 'object' ? msg.commandId : undefined;
    const entry = typeof id === 'string' ? pending.get(id) : undefined;
    if (!entry) {
      emitter.emit('unmatched-reply', msg);
      return;
    }
    pending.delete(id);
    entry.resolve(msg);
  }

  function onConnection(sock) {
    if (socket) {
      // Only one extension at a time; the active session is left untouched.
      emitter.emit('rejected-connection', { remoteAddress: sock.remoteAddress });
      sock.destroy();
      return;
    }
    socket = sock;
    buffer = '';
    sock.setEncoding('utf8');

    sock.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (sock !== socket || sock.destroyed) break;
        handleLine(sock, line);
      }
    });

    // 'error' is always followed by 'close', which does the cleanup. Re-emit under
    // a different name so an unhandled 'error' cannot crash the process.
    sock.on('error', (err) => {
      emitter.emit('socket-error', err);
    });

    sock.on('close', () => {
      if (sock !== socket) return;
      socket = null;
      buffer = '';
      rejectAll('extension disconnected');
      emitter.emit('disconnected');
    });

    emitter.emit('connected');
  }

  function listen() {
    if (server) {
      return Promise.reject(new Error('extension-link: already listening'));
    }
    server = net.createServer(onConnection);
    server.on('error', (err) => {
      emitter.emit('server-error', err);
    });
    return new Promise((resolve, reject) => {
      const onFail = (err) => {
        server.removeListener('error', onFail);
        server.close();
        server = null;
        reject(err);
      };
      server.once('error', onFail);
      server.listen(port, LOOPBACK, () => {
        server.removeListener('error', onFail);
        resolve(server.address());
      });
    });
  }

  function send(command) {
    if (!socket) {
      return Promise.reject(new Error('no extension connected'));
    }
    return new Promise((resolve, reject) => {
      const commandId = crypto.randomUUID();
      const payload = JSON.stringify({ ...command, commandId }) + '\n';
      pending.set(commandId, { resolve, reject });
      socket.write(payload, (err) => {
        if (err) {
          pending.delete(commandId);
          reject(err);
        }
      });
    });
  }

  function close() {
    if (socket) socket.destroy();
    if (server) {
      server.close();
      server = null;
    }
  }

  return Object.assign(emitter, {
    listen,
    send,
    close,
    isConnected: () => socket !== null,
  });
}

module.exports = { createExtensionLink, LOOPBACK };
