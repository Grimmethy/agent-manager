'use strict';

// Tests for electStreamHolder with injected fakes only: fake navigator.locks, fake
// BroadcastChannel, and a fake global EventSource. Nothing reaches a dashboard or a service.
//
// Mutation checks (run against a scratch copy, see the run log):
//   1. Remove the `locks.request(...)` call in src/dashboard-stream-holder.js -> tests 1 and 2 fail.
//   2. Invert the `if (holder)` forwarding guard -> the forwarding test fails.

const { test } = require('node:test');
const assert = require('node:assert');
const { electStreamHolder } = require('./dashboard-stream-holder.js');

const tick = () => new Promise((resolve) => setImmediate(resolve));

// Fake navigator.locks: exclusive per name, ifAvailable is treated as queue-or-grant.
// A granted callback holds the lock until release(name) is called.
function makeFakeLocks() {
  const entries = new Map();

  function grantNext(name) {
    const state = entries.get(name);
    const next = state.queue.shift();
    if (!next) {
      state.held = false;
      return;
    }
    state.held = true;
    Promise.resolve().then(() => {
      const releasePromise = new Promise((resolve) => {
        state.release = resolve;
      });
      Promise.race([Promise.resolve(next.cb({ name })), releasePromise]).then(() => grantNext(name));
    });
  }

  return {
    request(name, options, cb) {
      if (!entries.has(name)) entries.set(name, { held: false, queue: [], release: null });
      const state = entries.get(name);
      state.queue.push({ cb });
      if (!state.held) grantNext(name);
    },
    release(name) {
      entries.get(name).release();
    },
  };
}

function makeFakeChannel() {
  return {
    posted: [],
    onmessage: null,
    postMessage(data) {
      this.posted.push(data);
    },
  };
}

function installFakeEventSource(t) {
  const previous = globalThis.EventSource;
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.onmessage = null;
      FakeEventSource.instances.push(this);
    }
    emit(data) {
      this.onmessage({ data });
    }
  }
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource;
  t.after(() => {
    globalThis.EventSource = previous;
  });
  return FakeEventSource;
}

test('first caller in an origin becomes the holder and opens one stream', async (t) => {
  const FakeEventSource = installFakeEventSource(t);
  const locks = makeFakeLocks();
  const channel = makeFakeChannel();
  let holderCalls = 0;

  const r = electStreamHolder({
    locks,
    channel,
    origin: 'http://127.0.0.1:4000',
    onHolder: () => {
      holderCalls += 1;
    },
  });
  assert.strictEqual(r.holder, false);

  await tick();
  assert.strictEqual(r.holder, true);
  assert.strictEqual(holderCalls, 1);
  assert.strictEqual(FakeEventSource.instances.length, 1);
  assert.strictEqual(FakeEventSource.instances[0].url, 'http://127.0.0.1:4000/stream');
});

test('second caller in the same origin waits until the first releases, then holds', async (t) => {
  const FakeEventSource = installFakeEventSource(t);
  const locks = makeFakeLocks();
  const origin = 'http://127.0.0.1:4000';

  const first = electStreamHolder({ locks, channel: makeFakeChannel(), origin });
  await tick();
  assert.strictEqual(first.holder, true);

  const second = electStreamHolder({ locks, channel: makeFakeChannel(), origin });
  await tick();
  assert.strictEqual(second.holder, false);
  assert.strictEqual(FakeEventSource.instances.length, 1);

  locks.release('dashboard-stream:' + origin);
  await tick();
  assert.strictEqual(second.holder, true);
  assert.strictEqual(FakeEventSource.instances.length, 2);
});

test('missing locks returns no-locks and constructs no EventSource', (t) => {
  const FakeEventSource = installFakeEventSource(t);

  const r = electStreamHolder({
    locks: undefined,
    channel: makeFakeChannel(),
    origin: 'http://127.0.0.1:4000',
  });

  assert.deepStrictEqual(r, { holder: false, reason: 'no-locks' });
  assert.strictEqual(FakeEventSource.instances.length, 0);
});

test('holder forwards stream events on its channel; a non-holder posts nothing', async (t) => {
  const FakeEventSource = installFakeEventSource(t);
  const locks = makeFakeLocks();
  const origin = 'http://127.0.0.1:4000';
  const holderChannel = makeFakeChannel();
  const otherChannel = makeFakeChannel();

  const holder = electStreamHolder({ locks, channel: holderChannel, origin });
  await tick();
  assert.strictEqual(holder.holder, true);
  const stream = FakeEventSource.instances[0];

  stream.emit('a');
  stream.emit('b');
  assert.deepStrictEqual(holderChannel.posted, ['a', 'b']);

  const other = electStreamHolder({ locks, channel: otherChannel, origin });
  await tick();
  assert.strictEqual(other.holder, false);
  assert.strictEqual(FakeEventSource.instances.length, 1);

  stream.emit('c');
  assert.deepStrictEqual(holderChannel.posted, ['a', 'b', 'c']);
  assert.deepStrictEqual(otherChannel.posted, []);
});
