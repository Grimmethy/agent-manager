'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const net = require('node:net');
const { ChromeBridge } = require('./chrome-bridge');

const WS_URL = 'ws://127.0.0.1:9222/devtools/page/1';

// Server-to-client text frame: unmasked, as servers send them.
function textFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj));
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

// The client's outgoing frames are short in these tests: 2-byte header, then JSON.
function sentId(sock) {
  const last = sock.written[sock.written.length - 1];
  return JSON.parse(last.subarray(2).toString()).id;
}

async function waitUntil(pred) {
  for (let i = 0; i < 1000 && !pred(); i++) {
    await new Promise((r) => setImmediate(r));
  }
  assert.ok(pred(), 'condition was not reached');
}

function installStubs() {
  const sock = new EventEmitter();
  sock.written = [];
  sock.ended = false;
  sock.write = (buf, cb) => {
    sock.written.push(Buffer.from(buf));
    if (cb) cb(null);
    return true;
  };
  sock.end = () => {
    sock.ended = true;
  };

  const origConnect = net.connect;
  const origGet = http.get;
  net.connect = (port, host, onConnect) => {
    process.nextTick(onConnect);
    return sock;
  };
  http.get = (url, cb) => {
    process.nextTick(() => {
      const res = new EventEmitter();
      cb(res);
      res.emit(
        'data',
        JSON.stringify([{ type: 'page', url: 'https://example.test/', webSocketDebuggerUrl: WS_URL }]),
      );
      res.emit('end');
    });
    return { on() { return this; } };
  };

  return {
    sock,
    restore() {
      net.connect = origConnect;
      http.get = origGet;
    },
  };
}

// Connects a ChromeBridge over the fake socket. `afterUpgrade` is delivered in the
// same data chunk as the 101 response.
async function openBridge(afterUpgrade = Buffer.alloc(0)) {
  const stubs = installStubs();
  const bridge = new ChromeBridge();
  const connecting = bridge.connect();
  await waitUntil(() => stubs.sock.written.length === 1);
  stubs.sock.emit(
    'data',
    Buffer.concat([
      Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n'),
      afterUpgrade,
    ]),
  );
  await connecting;
  return { bridge, sock: stubs.sock, restore: stubs.restore };
}

test('send() resolves with the result of an unmasked reply whose id matches', { timeout: 2000 }, async () => {
  const { bridge, sock, restore } = await openBridge();
  try {
    const p = bridge._client.send('Test.echo', { a: 1 });
    const id = sentId(sock);
    sock.emit('data', textFrame({ id, result: { ok: true } }));
    assert.deepStrictEqual(await p, { ok: true });
  } finally {
    bridge.disconnect();
    restore();
  }
});

test('two out-of-order replies each resolve their own send() promise', { timeout: 2000 }, async () => {
  const { bridge, sock, restore } = await openBridge();
  try {
    const client = bridge._client;
    const p1 = client.send('Test.one', {});
    const id1 = sentId(sock);
    const p2 = client.send('Test.two', {});
    const id2 = sentId(sock);
    assert.notStrictEqual(id1, id2);
    sock.emit('data', textFrame({ id: id2, result: { n: 2 } }));
    sock.emit('data', textFrame({ id: id1, result: { n: 1 } }));
    assert.deepStrictEqual(await p1, { n: 1 });
    assert.deepStrictEqual(await p2, { n: 2 });
  } finally {
    bridge.disconnect();
    restore();
  }
});

// A reply cannot share a chunk with the 101 response, because no send() can be
// pending before the upgrade completes. This test checks the adjacent case: a frame
// in the 101 chunk must be parsed as a frame, not read as HTTP header bytes. Header
// text starts with 'H' (opcode 0x8, close), so the unfixed code closes the socket.
test('a frame in the same chunk as the 101 response is not read as header bytes', { timeout: 2000 }, async () => {
  const { bridge, sock, restore } = await openBridge(
    textFrame({ method: 'Page.loadEventFired', params: {} }),
  );
  try {
    assert.strictEqual(sock.ended, false, 'header bytes were parsed as a close frame');
    const p = bridge._client.send('Test.echo', {});
    sock.emit('data', textFrame({ id: sentId(sock), result: { ok: 1 } }));
    assert.deepStrictEqual(await p, { ok: 1 });
  } finally {
    bridge.disconnect();
    restore();
  }
});
