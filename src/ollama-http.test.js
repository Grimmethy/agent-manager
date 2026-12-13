'use strict';

// Unit tests for postJson()'s extraHeaders param -- the mechanism local-client.js uses
// to send a stable X-TokenFold-Session header (see its own comment for why: without one,
// TokenFold hashes each call's own prompt into a fresh session and can never amortize its
// dictionary bootstrap cost, confirmed live 2026-08-21 at 0.27% real savings).
//
// Run: node --test src/ollama-http.test.js  (or `npm test`)

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { postJson, OLLAMA_ERROR_CODES } = require('./ollama-http.js');

function withServer(handler, fn) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', async () => {
      const { port } = server.address();
      try {
        await fn(`http://127.0.0.1:${port}`);
        resolve();
      } catch (e) {
        reject(e);
      } finally {
        server.close();
      }
    });
  });
}

test('postJson sends extraHeaders alongside the standard ones', async () => {
  let receivedHeaders = null;
  await withServer(
    (req, res) => {
      receivedHeaders = req.headers;
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    },
    async (base) => {
      const result = await postJson(`${base}/api/generate`, { a: 1 }, 5000, {
        'X-TokenFold-Session': 'agent-manager-worker-1',
      });
      assert.deepEqual(result, { ok: true });
      assert.equal(receivedHeaders['x-tokenfold-session'], 'agent-manager-worker-1');
      assert.equal(receivedHeaders['content-type'], 'application/json');
    }
  );
});

// Regression, 2026-08-22: Node's http.globalAgent defaults to keepAlive:true, pooling
// connections across calls made from the same process -- local-draft.js's draftTask()
// makes several sequential Ollama calls (plan, critique, revision) with the single-flight
// lock released in between each, so a pooled connection can sit idle for however long
// another worker's real generation call takes (often 1-3+ minutes) before being reused.
// Confirmed live as the root cause of a recurring "write EPIPE" pattern across multiple
// task sources: a stale pooled socket dies server-side during that gap, and the next
// write reuses it before Node's own pruning catches it. postJson now passes agent:false
// to force a fresh connection every call, eliminating this race by construction.
test('postJson opens a FRESH connection every call, never reusing a pooled keep-alive socket', async () => {
  const remotePorts = new Set();
  await withServer(
    (req, res) => {
      remotePorts.add(req.socket.remotePort);
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    },
    async (base) => {
      await postJson(`${base}/api/generate`, { a: 1 }, 5000);
      await postJson(`${base}/api/generate`, { a: 2 }, 5000);
      await postJson(`${base}/api/generate`, { a: 3 }, 5000);
      assert.equal(remotePorts.size, 3, 'each call must use a distinct client-side port -- a reused keep-alive connection would show the same port for all three');
    }
  );
});

// Regression, 2026-08-23: 159 blocked tasks all sharing the identical, content-free
// reason "draft call failed 5 times in a row (most recent: )" -- draft_result was truly
// empty on every attempt (not a caught error with a blank message), meaning local-draft.js's
// node process was dying outright before ever reaching its own process.stdout.write. Root
// cause: `res` (the response stream) had no 'error' listener -- only `req` did -- so a
// connection reset arriving after headers but mid-body threw as an uncaught exception
// instead of rejecting the postJson() promise. Doubly bad: an empty message never matches
// local-worker.sh's INFRA_FAILURE_PATTERN regex, so every one of these permanently blocked
// instead of qualifying for the bounded infra-requeue path a real "ECONNRESET"-bearing
// Error would have gotten.
test('postJson rejects (rather than crashing the process) when the response stream errors mid-body', async () => {
  await withServer(
    (req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"partial":'); // headers sent, body started, then abort before it's valid JSON
        res.destroy(new Error('simulated ECONNRESET mid-body'));
      });
    },
    async (base) => {
      await assert.rejects(() => postJson(`${base}/api/generate`, { a: 1 }, 5000));
    }
  );
});

// 2026-09-08, Second Brain [[dspy]] research applied: this session diagnosed 3 completely
// different root causes that all surfaced as the identical generic "Ollama request timed
// out" message, each needing a fresh multi-hour live investigation to tell apart. These
// tests confirm every real failure path now carries a distinguishing `code`, so a future
// occurrence is a `grep` away from knowing which known class it is.
test('postJson tags a non-200 response with OLLAMA_HTTP_ERROR and the real statusCode', async () => {
  await withServer(
    (req, res) => {
      req.on('data', () => {});
      req.on('end', () => { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end('{"error":"down"}'); });
    },
    async (base) => {
      try {
        await postJson(`${base}/api/generate`, { a: 1 }, 5000);
        assert.fail('must reject');
      } catch (e) {
        assert.equal(e.code, OLLAMA_ERROR_CODES.HTTP_ERROR);
        assert.equal(e.statusCode, 503);
      }
    }
  );
});

test('postJson tags an unparseable 200 response with OLLAMA_BAD_JSON', async () => {
  await withServer(
    (req, res) => {
      req.on('data', () => {});
      req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('not json'); });
    },
    async (base) => {
      try {
        await postJson(`${base}/api/generate`, { a: 1 }, 5000);
        assert.fail('must reject');
      } catch (e) {
        assert.equal(e.code, OLLAMA_ERROR_CODES.BAD_JSON);
      }
    }
  );
});

test('postJson tags a mid-body disconnect with a distinguishing code (STREAM_ERROR or CONNECTION_ERROR -- Node routes a server-destroyed socket through either depending on timing, never left untagged)', async () => {
  await withServer(
    (req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"partial":');
        res.destroy(new Error('simulated ECONNRESET mid-body'));
      });
    },
    async (base) => {
      try {
        await postJson(`${base}/api/generate`, { a: 1 }, 5000);
        assert.fail('must reject');
      } catch (e) {
        assert.ok(
          [OLLAMA_ERROR_CODES.STREAM_ERROR, OLLAMA_ERROR_CODES.CONNECTION_ERROR].includes(e.code),
          `expected a mid-transfer disconnect code, got ${e.code}`,
        );
      }
    }
  );
});

test('postJson tags a socket timeout with OLLAMA_TIMEOUT and the real timeoutMs', async () => {
  await withServer(
    (req, res) => {
      // never respond -- forces the client-side socket timeout
    },
    async (base) => {
      try {
        await postJson(`${base}/api/generate`, { a: 1 }, 200);
        assert.fail('must reject');
      } catch (e) {
        assert.equal(e.code, OLLAMA_ERROR_CODES.TIMEOUT);
        assert.equal(e.timeoutMs, 200);
      }
    }
  );
});

test('postJson tags a request-level connection error (nothing listening) with OLLAMA_CONNECTION_ERROR', async () => {
  try {
    await postJson('http://127.0.0.1:1/api/generate', { a: 1 }, 5000); // port 1 -- guaranteed nothing listens
    assert.fail('must reject');
  } catch (e) {
    assert.equal(e.code, OLLAMA_ERROR_CODES.CONNECTION_ERROR);
    assert.ok(e.nodeCode, 'the underlying Node error code (e.g. ECONNREFUSED) is preserved');
  }
});

test('postJson works with no extraHeaders (backward compatible)', async () => {
  let receivedHeaders = null;
  await withServer(
    (req, res) => {
      receivedHeaders = req.headers;
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    },
    async (base) => {
      const result = await postJson(`${base}/api/generate`, { a: 1 }, 5000);
      assert.deepEqual(result, { ok: true });
      assert.equal(receivedHeaders['x-tokenfold-session'], undefined);
    }
  );
});

// --- a switched-off CLOUD lane makes no further cloud call (2026-12-01) ---
const { postJsonStream, cloudLaneOffError, guardDeps } = require('./ollama-http.js');
const GATEWAY = 'http://127.0.0.1:7480';
const depsFor = ({ cloud = [GATEWAY], off = ['worker-cloud2'] } = {}) => ({ isCloudEndpoint: (origin) => cloud.includes(origin), isSwitchedOff: (id) => off.includes(id) });

test('cloudLaneOffError: only a lane process, only a cloud gateway, only when that lane is switched off', () => {
  const lane = { AGENT_MANAGER_INSTANCE_ID: 'worker-cloud2' };
  const err = cloudLaneOffError(`${GATEWAY}/api/chat`, lane, depsFor());
  assert.equal(err.code, OLLAMA_ERROR_CODES.CONNECTION_ERROR);
  assert.equal(err.laneSwitchedOff, true);
  assert.match(err.message, /cloud lane worker-cloud2 is switched off: no cloud call was made/);
  assert.equal(cloudLaneOffError(`${GATEWAY}/api/chat`, lane, depsFor({ off: [] })), null, 'the lane is on');
  assert.equal(cloudLaneOffError('http://127.0.0.1:11434/api/chat', lane, depsFor()), null, 'a local model endpoint');
  assert.equal(cloudLaneOffError(`${GATEWAY}/api/chat`, { AGENT_MANAGER_INSTANCE_ID: 'worker-3090' }, depsFor()), null, 'another lane, which is on');
  assert.equal(cloudLaneOffError(`${GATEWAY}/api/chat`, {}, { isCloudEndpoint: () => true, isSwitchedOff: () => true }), null, 'not a lane process (dashboard, chat)');
  assert.equal(cloudLaneOffError(`${GATEWAY}/api/chat`, { ...lane, AGENT_MANAGER_CLOUD_OFF_STOPS_CALLS: 'false' }, depsFor()), null, 'the kill switch');
  assert.equal(cloudLaneOffError('not a url', lane, depsFor()), null);
  const broken = { isCloudEndpoint: () => { throw new Error('registry unreadable'); }, isSwitchedOff: () => true };
  assert.equal(cloudLaneOffError(`${GATEWAY}/api/chat`, lane, broken), null, 'a failing check never breaks a call');
});

test('postJson and postJsonStream: a switched-off cloud lane sends nothing; switched on again the call goes out', async () => {
  let hits = 0;
  const saved = { id: process.env.AGENT_MANAGER_INSTANCE_ID, cloud: guardDeps.isCloudEndpoint, off: guardDeps.isSwitchedOff };
  let isOff = true;
  await withServer((req, res) => { hits += 1; req.resume(); req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}\n'); }); }, async (base) => {
    process.env.AGENT_MANAGER_INSTANCE_ID = 'worker-cloud2';
    guardDeps.isCloudEndpoint = (origin) => origin === base;
    guardDeps.isSwitchedOff = () => isOff;
    try {
      await assert.rejects(postJson(`${base}/api/chat`, { a: 1 }, 2000), (e) => e.laneSwitchedOff === true && e.code === OLLAMA_ERROR_CODES.CONNECTION_ERROR);
      await assert.rejects(postJsonStream(`${base}/api/chat`, { a: 1 }, 2000, null, () => {}), (e) => e.laneSwitchedOff === true);
      assert.equal(hits, 0, 'no request reached the gateway');
      isOff = false;
      assert.deepEqual(await postJson(`${base}/api/chat`, { a: 1 }, 2000), { ok: true });
      assert.equal(hits, 1);
    } finally {
      if (saved.id === undefined) delete process.env.AGENT_MANAGER_INSTANCE_ID; else process.env.AGENT_MANAGER_INSTANCE_ID = saved.id;
      guardDeps.isCloudEndpoint = saved.cloud; guardDeps.isSwitchedOff = saved.off;
    }
  });
});

// --- HTTP 429: rate-limit vs plan-limit, bounded retry (no real waits: sleep is injected) ---
const { retryOn429, MAX_RATE_LIMIT_RETRIES, RATE_LIMIT_WAIT_MS, PLAN_LIMIT_PATTERN } = require('./ollama-http.js');

function http429(limitKind) {
  const e = new Error('Ollama HTTP 429');
  e.statusCode = 429;
  e.limitKind = limitKind;
  return e;
}

test('retryOn429: generic 429 makes 3 attempts with 2000ms waits, then rejects as rate-limit', async () => {
  let calls = 0;
  const waits = [];
  await assert.rejects(
    retryOn429(async () => { calls += 1; throw http429('rate-limit'); }, { sleep: async (ms) => { waits.push(ms); } }),
    (e) => e.statusCode === 429 && e.limitKind === 'rate-limit',
  );
  assert.equal(MAX_RATE_LIMIT_RETRIES, 3);
  assert.equal(RATE_LIMIT_WAIT_MS, 2000);
  assert.equal(calls, 3);
  assert.deepEqual(waits, [2000, 2000]);
});

test('retryOn429: plan-limit 429 is bounded and rejects with limitKind plan-limit', async () => {
  let calls = 0;
  const waits = [];
  await assert.rejects(
    retryOn429(async () => { calls += 1; throw http429('plan-limit'); }, { sleep: async (ms) => { waits.push(ms); } }),
    (e) => e.statusCode === 429 && e.limitKind === 'plan-limit',
  );
  assert.equal(calls, 3);
  assert.deepEqual(waits, [2000, 2000]);
});

test('retryOn429: a 429 followed by success resolves with the success', async () => {
  let calls = 0;
  const waits = [];
  const v = await retryOn429(async () => {
    calls += 1;
    if (calls === 1) throw http429('rate-limit');
    return { ok: true };
  }, { sleep: async (ms) => { waits.push(ms); } });
  assert.deepEqual(v, { ok: true });
  assert.equal(calls, 2);
  assert.deepEqual(waits, [2000]);
});

test('retryOn429: a non-429 error is rethrown immediately with no retry', async () => {
  let calls = 0;
  const waits = [];
  const boom = Object.assign(new Error('bad'), { statusCode: 503 });
  await assert.rejects(
    retryOn429(async () => { calls += 1; throw boom; }, { sleep: async (ms) => { waits.push(ms); } }),
    (e) => e === boom,
  );
  assert.equal(calls, 1);
  assert.deepEqual(waits, []);
});

test('PLAN_LIMIT_PATTERN separates a plan-limit body from a generic throttle body', () => {
  assert.ok(PLAN_LIMIT_PATTERN.test('{"error":"You have reached your plan limit for this period"}'));
  assert.ok(!PLAN_LIMIT_PATTERN.test('{"error":"too many requests, slow down"}'));
});
