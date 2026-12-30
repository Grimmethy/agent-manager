'use strict';

const http = require('http');
const net = require('net');
const crypto = require('crypto');

// Chrome DevTools Protocol bridge for the price-refresh agent loop.
//
// Drives the owner's local Chrome instance (with the price-refresh extension
// loaded) via the CDP debugging port. Exposes two async methods:
//
//   await bridge.navigate(url)  -> { title, hasChallenge }
//   await bridge.readPage()     -> { title, prices: string[] }
//
// Failure modes (all synchronous throws for clarity at the call site):
//   - not_connected : Chrome is not running or the debugging port is unreachable
//   - extension_missing : CDP connects but the extension is not loaded
//   - challenge_detected : the page is a CAPTCHA / challenge page
//
// This module never retries. The caller decides what to do with each outcome.

const CDP_HOST = '127.0.0.1';
const CDP_PORT = 9222;
const CDP_JSON_URL = `http://${CDP_HOST}:${CDP_PORT}/json`;

const CHALLENGE_SIGNALS = [
  /verify you are human/i,
  /captcha/i,
  /just a moment/i,
  /checking your browser/i,
  /access denied/i,
  /too many requests/i,
  /bot detection/i,
];

class ChromeBridgeNotConnected extends Error {
  constructor() {
    super(
      'ChromeBridgeNotConnected: cannot reach Chrome at ' +
        `${CDP_HOST}:${CDP_PORT} — is Chrome running with --remote-debugging-port=${CDP_PORT}?`,
    );
    this.code = 'NOT_CONNECTED';
  }
}

class ChromeBridgeExtensionMissing extends Error {
  constructor() {
    super(
      'ChromeBridgeExtensionMissing: CDP connection succeeded but the price-refresh extension is not loaded',
    );
    this.code = 'EXTENSION_MISSING';
  }
}

class ChromeBridgeChallengeDetected extends Error {
  constructor() {
    super('ChromeBridgeChallengeDetected: page is a CAPTCHA or challenge page');
    this.code = 'CHALLENGE_DETECTED';
  }
}

function httpRequest(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (err) {
          reject(new Error(`ChromeBridge: invalid JSON from ${url}: ${err.message}`));
        }
      });
    }).on('error', reject);
  });
}

function findTab(tabs) {
  // Prefer the first page-type tab (not the about:blank or chrome:// ones).
  return tabs.find((t) => t.type === 'page' && !t.url.startsWith('chrome://'));
}

async function connectToChrome() {
  let tabs;
  try {
    tabs = await httpRequest(CDP_JSON_URL);
  } catch (err) {
    throw new ChromeBridgeNotConnected();
  }

  if (!Array.isArray(tabs) || tabs.length === 0) {
    throw new ChromeBridgeNotConnected();
  }

  const tab = findTab(tabs);
  if (!tab) {
    throw new ChromeBridgeNotConnected();
  }

  return { tab };
}

// Minimal WebSocket client for CDP using only Node built-ins.
function createCDPClient(webSocketUrl) {
  return new Promise((resolve, reject) => {
    const url = new URL(webSocketUrl);
    const host = url.hostname;
    const port = url.port || 80;
    const path = url.pathname + url.search;

    let messageHandlers = [];
    const pending = new Map();
    let messageId = 1;
    let closed = false;
    let socket = null;
    let headersReceived = false;
    let buffer = Buffer.alloc(0);

    socket = net.connect(port, host, () => {
      // Send HTTP upgrade request
      const key = crypto.randomBytes(16).toString('base64');
      const upgradeRequest = [
        `GET ${path} HTTP/1.1`,
        `Host: ${host}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n');

      socket.write(upgradeRequest);
    });

    socket.on('data', (chunk) => {
      let incoming = chunk;
      if (!headersReceived) {
        const str = chunk.toString();
        if (str.includes('101 Switching Protocols')) {
          headersReceived = true;
          // Keep only the bytes after the HTTP header terminator; the rest is frames.
          const headerEnd = chunk.indexOf('\r\n\r\n');
          incoming = headerEnd >= 0 ? chunk.slice(headerEnd + 4) : Buffer.alloc(0);
          // Resolve with the client API once upgrade succeeds
          resolve({
            send(method, params = {}) {
              if (closed) {
                return Promise.reject(new Error('WebSocket is closed'));
              }
              return new Promise((res, rej) => {
                const id = messageId++;
                pending.set(id, { resolve: res, reject: rej });
                const frame = Buffer.from(
                  JSON.stringify({ id, method, params }),
                );
                const header = Buffer.from([0x81, frame.length]);
                const sendBuffer = Buffer.concat([header, frame]);
                socket.write(sendBuffer, (err) => {
                  if (err) {
                    pending.delete(id);
                    rej(err);
                  }
                });
              });
            },
            onMessage(handler) {
              messageHandlers.push(handler);
            },
            close() {
              if (!closed) {
                closed = true;
                const closeFrame = Buffer.from([0x88, 0x00]);
                socket.write(closeFrame);
                socket.end();
              }
            },
          });
          // Continue processing any data that came with the response
        } else {
          // Not a valid upgrade response
          reject(new Error('ChromeBridge: invalid WebSocket upgrade response'));
          socket.end();
          return;
        }
      }

      buffer = Buffer.concat([buffer, incoming]);

      // Process complete WebSocket frames
      while (buffer.length > 0) {
        if (buffer.length < 2) break;

        const firstByte = buffer[0];
        const secondByte = buffer[1];
        const opcode = firstByte & 0x0f;
        const masked = (secondByte & 0x80) !== 0;
        let payloadLength = secondByte & 0x7f;
        let offset = 2;

        if (payloadLength === 126) {
          if (buffer.length < 4) break;
          payloadLength = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLength === 127) {
          if (buffer.length < 10) break;
          payloadLength = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }

        if (masked) {
          if (buffer.length < offset + 4) break;
          offset += 4;
        }

        if (buffer.length < offset + payloadLength) break;

        const payload = buffer.slice(offset, offset + payloadLength);
        const maskKey = masked ? buffer.slice(offset - 4, offset) : null;
        buffer = buffer.slice(offset + payloadLength);

        if (opcode === 0x08) {
          // Close frame
          socket.end();
          break;
        } else if (opcode === 0x09) {
          // Ping - send pong
          const pong = Buffer.from([0x88, payloadLength]);
          socket.write(pong);
        } else if (opcode === 0x01) {
          // Text frame. Server frames are unmasked; unmask only when the mask bit is set.
          let data = payload;
          if (masked) {
            data = Buffer.alloc(payloadLength);
            for (let i = 0; i < payloadLength; i++) {
              data[i] = payload[i] ^ maskKey[i % 4];
            }
          }

          try {
            const msg = JSON.parse(data.toString());
            if (typeof msg.id === 'number' && pending.has(msg.id)) {
              const entry = pending.get(msg.id);
              pending.delete(msg.id);
              if (msg.error) {
                entry.reject(
                  new Error(`ChromeBridge: CDP error: ${msg.error.message || JSON.stringify(msg.error)}`),
                );
              } else {
                entry.resolve(msg.result || {});
              }
            } else if (msg.method) {
              for (const handler of messageHandlers) {
                handler(msg.method, msg.params || {});
              }
            }
          } catch {
            // ignore malformed messages
          }
        }
      }
    });

    socket.on('error', reject);
    socket.on('close', () => {
      for (const entry of pending.values()) {
        entry.resolve(null);
      }
      pending.clear();
      closed = true;
    });
  });
}

function isChallengePage(title, body) {
  const text = `${title || ''} ${body || ''}`.toLowerCase();
  return CHALLENGE_SIGNALS.some((re) => re.test(text));
}

async function readPageContent(client) {
  const result = await client.send('Runtime.evaluate', {
    expression: `
      (function() {
        const title = document.title;
        const priceElements = Array.from(
          document.querySelectorAll('[data-testid="hero-product-card-price"]')
        ).map(el => el.textContent.trim()).filter(Boolean);
        const body = document.body ? document.body.innerText.substring(0, 1000) : '';
        return JSON.stringify({ title, prices: priceElements, body });
      })()
    `,
    returnByValue: true,
  });

  if (!result || result.result.type === 'undefined') {
    return { title: '', prices: [], body: '' };
  }

  try {
    return JSON.parse(result.result.value);
  } catch {
    return { title: '', prices: [], body: '' };
  }
}

class ChromeBridge {
  constructor() {
    this._client = null;
    this._connected = false;
  }

  async connect() {
    if (this._connected) return;

    const { tab } = await connectToChrome();

    this._client = await createCDPClient(tab.webSocketDebuggerUrl);
    this._connected = true;
  }

  async navigate(url) {
    if (!this._connected) {
      await this.connect();
    }

    const result = await this._client.send('Page.navigate', { url });

    if (result.error) {
      throw new Error(`ChromeBridge: navigation failed: ${result.error}`);
    }

    // Wait for load event
    await new Promise((resolve) => {
      this._client.onMessage((method) => {
        if (method === 'Page.loadEventFired') {
          resolve();
        }
      });
    });

    const { title, body } = await readPageContent(this._client);

    // Check for challenge
    if (isChallengePage(title, body)) {
      throw new ChromeBridgeChallengeDetected();
    }

    return { title, hasChallenge: false };
  }

  async readPage() {
    if (!this._connected) {
      await this.connect();
    }

    const { title, prices, body } = await readPageContent(this._client);

    // Check for challenge
    if (isChallengePage(title, body)) {
      throw new ChromeBridgeChallengeDetected();
    }

    return { title, prices, hasChallenge: false };
  }

  disconnect() {
    if (this._client) {
      this._client.close();
      this._client = null;
      this._connected = false;
    }
  }
}

module.exports = {
  ChromeBridge,
  ChromeBridgeNotConnected,
  ChromeBridgeExtensionMissing,
  ChromeBridgeChallengeDetected,
};
