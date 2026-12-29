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

// --- HTTP 429 policy: 1 request + MAX_RATE_LIMIT_RETRIES (3) retries = exactly 4 requests; rate-limit vs plan-limit classification ---
const fs429 = require('node:fs');
const os429 = require('node:os');
const path429 = require('node:path');
const { readPipelineHistory } = require('./pipeline-history.js');

function serve429(body) {
  return (req, res) => {
    req.on('data', () => {});
    req.on('end', () => { res.writeHead(429, { 'Content-Type': 'application/json' }); res.end(body); });
  };
}

test('429 rate-limit: exactly 4 requests (1 + 3 retries), then rethrows classed rate-limit', async () => {
  let hits = 0;
  await withServer((req, res) => { hits += 1; serve429('{"error":"too many requests"}')(req, res); }, async (base) => {
    await assert.rejects(
      postJson(`${base}/api/generate`, { a: 1 }, 5000),
      (e) => e.statusCode === 429 && e.rateLimitClass === 'rate-limit',
    );
    assert.equal(hits, 4, 'exactly 4 requests: the first plus MAX_RATE_LIMIT_RETRIES = 3 retries');
  });
});

test('429 plan-limit: exactly 1 request, then rethrown classed plan-limit (the caller defers it)', async () => {
  let hits = 0;
  await withServer((req, res) => { hits += 1; serve429('{"error":"You have reached your plan limit"}')(req, res); }, async (base) => {
    await assert.rejects(
      postJson(`${base}/api/generate`, { a: 1 }, 5000),
      (e) => e.statusCode === 429 && e.rateLimitClass === 'plan-limit',
    );
    assert.equal(hits, 1, 'a plan-limit 429 is never retried: exactly one request');
  });
});

test('429 outcomes are logged to pipeline history (type ollama-429) once per outcome; the error body is never logged', async () => {
  const dir = fs429.mkdtempSync(path429.join(os429.tmpdir(), 'ollama-429-'));
  const saved = process.env.AGENT_MANAGER_PIPELINE_DIR;
  process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
  try {
    await withServer(serve429('{"error":"You have reached your plan limit"}'), async (base) => {
      await assert.rejects(postJson(`${base}/api/generate`, { a: 1 }, 5000), (e) => e.rateLimitClass === 'plan-limit');
    });
    const outcomes = readPipelineHistory(dir, { type: 'ollama-429' }).map((e) => e.outcome);
    assert.deepEqual(outcomes, ['plan-limit-deferred']);
    const raw = fs429.readFileSync(path429.join(dir, 'instances', 'pipeline-history.log'), 'utf8');
    assert.ok(!raw.includes('plan limit'), 'the 429 body (account or plan details) is never written to the log');
  } finally {
    if (saved === undefined) delete process.env.AGENT_MANAGER_PIPELINE_DIR; else process.env.AGENT_MANAGER_PIPELINE_DIR = saved;
    fs429.rmSync(dir, { recursive: true, force: true });
  }
});

test('rate-limit path logs one ollama-429 entry per retry and one exhausted entry at the cap; the body is never logged', async () => {
  const dir = fs429.mkdtempSync(path429.join(os429.tmpdir(), 'ollama-429-rl-'));
  const saved = process.env.AGENT_MANAGER_PIPELINE_DIR;
  process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
  try {
    await withServer(serve429('{"error":"slow down please"}'), async (base) => {
      await assert.rejects(postJson(`${base}/api/generate`, { a: 1 }, 5000), (e) => e.rateLimitClass === 'rate-limit');
    });
    const outcomes = readPipelineHistory(dir, { type: 'ollama-429' }).map((e) => e.outcome);
    assert.deepEqual(outcomes, ['rate-limit-retry', 'rate-limit-retry', 'rate-limit-retry', 'rate-limit-exhausted']);
    const raw = fs429.readFileSync(path429.join(dir, 'instances', 'pipeline-history.log'), 'utf8');
    assert.ok(!raw.includes('slow down please'), 'the 429 body is never written to the log');
  } finally {
    if (saved === undefined) delete process.env.AGENT_MANAGER_PIPELINE_DIR; else process.env.AGENT_MANAGER_PIPELINE_DIR = saved;
    fs429.rmSync(dir, { recursive: true, force: true });
  }
});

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

// X-Arbiter-Ticket / X-Arbiter-Class: sent only when BOTH ticketId and cls are given, merged AFTER extraHeaders.
test('postJson sends X-Arbiter-Ticket and X-Arbiter-Class when both ticketId and cls are given', async () => {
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
      await postJson(`${base}/api/generate`, { a: 1 }, 5000, undefined, undefined, 'ticket-123', 'review');
      assert.equal(receivedHeaders['x-arbiter-ticket'], 'ticket-123');
      assert.equal(receivedHeaders['x-arbiter-class'], 'review');
    }
  );
});

test('postJson sends neither arbiter header when only one of ticketId / cls is given', async () => {
  const seen = [];
  await withServer(
    (req, res) => {
      seen.push(req.headers);
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    },
    async (base) => {
      await postJson(`${base}/api/generate`, { a: 1 }, 5000, undefined, undefined, 'ticket-only');
      await postJson(`${base}/api/generate`, { a: 2 }, 5000, undefined, undefined, undefined, 'review');
      assert.equal(seen.length, 2);
      for (const h of seen) {
        assert.equal(h['x-arbiter-ticket'], undefined);
        assert.equal(h['x-arbiter-class'], undefined);
      }
    }
  );
});

test('postJsonStream sends X-Arbiter-Ticket and X-Arbiter-Class when both ticketId and cls are given', async () => {
  const { postJsonStream: streamPost } = require('./ollama-http.js');
  let receivedHeaders = null;
  await withServer(
    (req, res) => {
      receivedHeaders = req.headers;
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.end('{"done":true}\n');
      });
    },
    async (base) => {
      await streamPost(`${base}/api/generate`, { a: 1 }, 5000, undefined, () => {}, undefined, 'ticket-s', 'draft');
      assert.equal(receivedHeaders['x-arbiter-ticket'], 'ticket-s');
      assert.equal(receivedHeaders['x-arbiter-class'], 'draft');
    }
  );
});

test('a ticket header overrides a same-named key in extraHeaders (added after extraHeaders)', async () => {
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
      await postJson(`${base}/api/generate`, { a: 1 }, 5000, { 'X-Arbiter-Class': 'from-extra' }, undefined, 'ticket-o', 'review');
      assert.equal(receivedHeaders['x-arbiter-class'], 'review');
      assert.equal(receivedHeaders['x-arbiter-ticket'], 'ticket-o');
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

// --- premature close, silent socket, trickle, deadline and lease (step 1 of 4) ---
const DEADLINE_TEST_MS = 200;
// Deadline for tests that expect STREAM_ERROR or a normal answer. A short deadline there races the server's action under CPU load and can turn a right answer into TIMEOUT.
const LONG_DEADLINE_MS = 5000;

test('postJson: headers and part of a body, then close -> STREAM_ERROR', async () => {
  await withServer(
    (req, res) => {
      res.on('error', () => {});
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 1000 });
        res.write('{"partial":');
        setTimeout(() => res.socket && res.socket.destroy(), 20);
      });
    },
    async (base) => {
      await assert.rejects(
        postJson(`${base}/api/generate`, { a: 1 }, 5000, undefined, { deadlineMs: LONG_DEADLINE_MS }),
        (e) => e.code === OLLAMA_ERROR_CODES.STREAM_ERROR,
      );
    }
  );
});

test('postJson: a connection dropped after 400 ms still gets STREAM_ERROR under the long deadline (not raced by TIMEOUT)', async () => {
  await withServer(
    (req, res) => {
      res.on('error', () => {});
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 1000 });
        res.write('{"partial":');
        setTimeout(() => res.socket && res.socket.destroy(), 400);
      });
    },
    async (base) => {
      await assert.rejects(
        postJson(`${base}/api/generate`, { a: 1 }, 5000, undefined, { deadlineMs: LONG_DEADLINE_MS }),
        (e) => e.code === OLLAMA_ERROR_CODES.STREAM_ERROR,
      );
    }
  );
});

test('postJson: accepts and sends nothing -> TIMEOUT at the deadline', async () => {
  await withServer(() => {}, async (base) => {
    await assert.rejects(
      postJson(`${base}/api/generate`, { a: 1 }, 5000, undefined, { deadlineMs: DEADLINE_TEST_MS }),
      (e) => e.code === OLLAMA_ERROR_CODES.TIMEOUT && e.timeoutMs === DEADLINE_TEST_MS,
    );
  });
});

test('postJson: trickles one byte at a time past the deadline -> TIMEOUT', async () => {
  await withServer(
    (req, res) => {
      res.on('error', () => {});
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 100000 });
        const trickle = (n) => {
          if (res.destroyed || n > 100) return;
          res.write(' ');
          setTimeout(() => trickle(n + 1), 10);
        };
        trickle(0);
      });
    },
    async (base) => {
      await assert.rejects(
        postJson(`${base}/api/generate`, { a: 1 }, 5000, undefined, { deadlineMs: DEADLINE_TEST_MS }),
        (e) => e.code === OLLAMA_ERROR_CODES.TIMEOUT,
      );
    }
  );
});

test('a failed call releases the GPU lease (withGpu releases on the failure path)', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { withGpu, liveTickets } = require('./gpu-arbiter.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-test-'));
  try {
    await withServer(() => {}, async (base) => {
      await assert.rejects(
        withGpu(dir, { cls: 'direct', model: 'lease-test-model', taskId: null, phase: null }, () =>
          postJson(`${base}/api/generate`, { a: 1 }, 5000, undefined, { deadlineMs: DEADLINE_TEST_MS })),
        (e) => e.code === OLLAMA_ERROR_CODES.TIMEOUT,
      );
      assert.equal([...liveTickets(dir, 'lease-test-model')].length, 0, 'the lease ticket is released after the failed call');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('strictDeadline with no deadlineMs fails at once, naming the deadlineMs key', async () => {
  await assert.rejects(
    postJson('http://127.0.0.1:9/api/generate', { a: 1 }, 5000, undefined, { strictDeadline: true }),
    (e) => e.code === OLLAMA_ERROR_CODES.DEADLINE_MISSING && /deadlineMs/.test(e.message),
  );
});
