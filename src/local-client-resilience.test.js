'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Focused tests for call()'s and majorityVote()'s resilience to a hard call failure
// (network error / non-200 / timeout -- anything that makes postJson() reject), added
// alongside the 2026-08-23 fix (Grimmethy: "Why are 17 tasks sitting in review instead of
// being processed fully?"): review-runner's majorityVote() was aborting its ENTIRE 3-vote
// call the instant the FIRST vote's callOnce() rejected, discarding whatever votes might
// otherwise have succeeded -- confirmed live: 59 of the last 62 real review attempts
// failed this exact way. Uses a real local HTTP stub server (same pattern as
// ollama-http.test.js) rather than a real Ollama instance -- a non-200 response is enough
// to make postJson() reject the same way a real network failure does, without needing to
// wait out a real timeout.
//
// local-client.js reads OLLAMA_URL/LOCAL_MODEL into module-level consts at require time,
// so every test here sets the env vars THEN clears the require cache and re-requires
// fresh -- same convention local-draft.test.js's withFixtureRepo already establishes for
// the same reason.
//
// Run: node --test src/local-client-resilience.test.js  (or `npm test`)

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function withServer(handler, fn) {
  return new Promise((resolve, reject) => {
    // GET /api/ps is routed away from `handler` as a harmless no-op in case anything
    // ever probes it again -- local-client.js no longer makes this call itself (removed
    // 2026-08-23 alongside the num_ctx pin: see gpu-capacity.js's PINNED_NUM_CTX and
    // local-client.js's own comment on why a per-call live VRAM read was actively
    // harmful), kept here only so a future caller of it doesn't silently perturb a
    // test's own POST /api/generate request-count expectations.
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/ps') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // 2026-11-06: local-client.js DOES ask /api/ps again, through the residency gate (src/model-resident.js). Report the model resident so the
        // gate sends no warm-up POST and these tests' request-count expectations keep measuring only the real calls.
        res.end(JSON.stringify({ models: [{ name: process.env.LOCAL_MODEL }] }));
        return;
      }
      handler(req, res);
    });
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

function freshLocalClient(baseUrl) {
  process.env.OLLAMA_URL = baseUrl;
  process.env.LOCAL_MODEL = 'test-model';
  process.env.ORNITH_TIMEOUT_MS = '5000'; // keep any real-timeout path fast, not the point of these tests
  process.env.AGENT_MANAGER_REPO_ROOT = ''; // resolveInstancesDir() returns null -- no real lock file needed
  delete require.cache[require.resolve('./local-client.js')];
  return require('./local-client.js');
}

// Ollama's real /api/generate response shape, trimmed to what callOnce() actually reads.
function generateResponse(text) {
  return JSON.stringify({ response: text, done: true, eval_count: 10, eval_duration: 1e9 });
}

test('call() retries a hard failure (non-200) within its own budget and succeeds on a later attempt', async () => {
  let requestCount = 0;
  await withServer(
    (req, res) => {
      requestCount += 1;
      req.on('data', () => {});
      req.on('end', () => {
        if (requestCount === 1) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end('{"error":"simulated failure"}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(generateResponse('a real, fine response'));
      });
    },
    async (base) => {
      const { call } = freshLocalClient(base);
      const result = await call({ prompt: 'x', think: false }, 2);
      assert.equal(result.degenerate, null);
      assert.equal(result.response, 'a real, fine response');
      assert.equal(requestCount, 2, 'the first hard failure must have been retried, not thrown immediately');
    }
  );
});

test('call() throws the real error when EVERY attempt hard-fails (no response ever landed)', async () => {
  await withServer(
    (req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end('{"error":"always down"}');
      });
    },
    async (base) => {
      const { call } = freshLocalClient(base);
      await assert.rejects(() => call({ prompt: 'x', think: false }, 1), /503/);
    }
  );
});

test('call() does NOT throw when an earlier attempt hard-failed but a later attempt returned a real (even degenerate) response', async () => {
  let requestCount = 0;
  await withServer(
    (req, res) => {
      requestCount += 1;
      req.on('data', () => {});
      req.on('end', () => {
        if (requestCount === 1) {
          res.writeHead(500);
          res.end('{}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(generateResponse('')); // a real response, but degenerate (empty)
      });
    },
    async (base) => {
      const { call } = freshLocalClient(base);
      const result = await call({ prompt: 'x', think: false }, 1);
      assert.equal(result.degenerate, 'empty');
      assert.equal(result.response, '');
    }
  );
});

// --- done_reason:"length" truncation detection (2026-09-05) -------------------------
// Root-caused a real blocked-task cluster (pipeline_forensics_fix AC-4/6/8/20): a plan
// pass came back non-empty, real-looking text that just stopped mid-sentence (Ollama
// reached num_predict before a natural stop, likely think:true reasoning eating the
// budget) -- detectDegenerate never looked at done_reason at all, so this sailed through
// as a valid, complete plan and fed implement nothing coherent to work from.

test('call() treats a done_reason:"length" response as degenerate ("truncated") and retries, succeeding on a later attempt', async () => {
  let requestCount = 0;
  await withServer(
    (req, res) => {
      requestCount += 1;
      req.on('data', () => {});
      req.on('end', () => {
        if (requestCount === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ response: '**Scope:** `src/x.js` only. No other', done: true, done_reason: 'length', eval_count: 1200 }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(generateResponse('a real, complete response that reached its own natural stop.'));
      });
    },
    async (base) => {
      const { call } = freshLocalClient(base);
      const result = await call({ prompt: 'x', think: false }, 2);
      assert.equal(result.degenerate, null);
      assert.equal(result.response, 'a real, complete response that reached its own natural stop.');
      assert.equal(requestCount, 2, 'the truncated first attempt must have been retried, not accepted as final');
    }
  );
});

test('call() returns degenerate:"truncated" (not a false "fine" verdict) when every retry also hits done_reason:"length"', async () => {
  await withServer(
    (req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ response: 'a plausible-looking sentence that never finishes because', done: true, done_reason: 'length', eval_count: 1200 }));
      });
    },
    async (base) => {
      const { call } = freshLocalClient(base);
      const result = await call({ prompt: 'x', think: false }, 1);
      assert.equal(result.degenerate, 'truncated');
    }
  );
});

// 2026-09-06: logDegenerateAudit's first real production data showed the gap this fixes
// -- two brain-dump-spawned adhoc plan passes each hit done_reason:"length" on ALL 3
// attempts with eval_count === numPredict every time, identically, because the retry
// loop above called with the exact same numPredict each attempt: a fixed ceiling on the
// same prompt reproduces the same cutoff deterministically, so an identical retry has
// zero chance of a different outcome. Proves the retry loop actually escalates
// numPredict after a truncated attempt, not just that it eventually gives up correctly.
test('call() escalates numPredict on a retry after a "truncated" (done_reason:"length") attempt, not just repeating the same ceiling', async () => {
  const capturedNumPredicts = [];
  await withServer(
    (req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw);
        capturedNumPredicts.push(body.options.num_predict);
        if (capturedNumPredicts.length < 3) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ response: 'still reasoning, never finishes because', done: true, done_reason: 'length', eval_count: body.options.num_predict }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(generateResponse('a real, complete response that finally finished.'));
      });
    },
    async (base) => {
      const { call } = freshLocalClient(base);
      const result = await call({ prompt: 'x', think: false, numPredict: 1000 }, 2);
      assert.equal(result.degenerate, null);
      assert.deepEqual(capturedNumPredicts, [1000, 2000, 4000], 'each truncated retry must double the prior numPredict, not repeat it');
    }
  );
});

test('call() caps the escalated numPredict at the ceiling rather than growing unbounded', async () => {
  const capturedNumPredicts = [];
  await withServer(
    (req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw);
        capturedNumPredicts.push(body.options.num_predict);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ response: 'still truncating', done: true, done_reason: 'length', eval_count: body.options.num_predict }));
      });
    },
    async (base) => {
      const { call } = freshLocalClient(base);
      const result = await call({ prompt: 'x', think: false, numPredict: 6000 }, 2);
      assert.equal(result.degenerate, 'truncated');
      assert.deepEqual(capturedNumPredicts, [6000, 8000, 8000], 'must clamp at the ceiling (8000), never exceed it');
    }
  );
});

// 2026-09-14, root-caused against a real blocked backlog (21 tasks, every one truncated
// with ZERO visible characters): escalating numPredict alone doesn't reliably recover a
// truncated response when <think> reasoning ate the WHOLE budget before any visible
// answer -- observability-fix-ac-37's own real history shows numPredict already escalated
// 1400 -> 2800 -> 5600 across 3 attempts and STILL came back truncated at 0 chars, because
// a runaway reasoning chain just keeps consuming whatever budget it's given. Mirrors the
// already-proven implNoThink pattern (computeImplementBudget: think disabled outright for
// sources where reasoning was found not to help), scoped to the confirmed failure
// signature (truncated AND zero real content) instead of a blanket per-source list.
test('call() also drops think on a retry after a "truncated" attempt with ZERO real content (reasoning ate the whole budget)', async () => {
  const capturedThinks = [];
  await withServer(
    (req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw);
        capturedThinks.push(body.think);
        if (capturedThinks.length < 2) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ response: '', done: true, done_reason: 'length', eval_count: body.options.num_predict }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(generateResponse('a real, complete response, landed once think was off.'));
      });
    },
    async (base) => {
      const { call } = freshLocalClient(base);
      const result = await call({ prompt: 'x', think: true, numPredict: 1400 }, 2);
      assert.equal(result.degenerate, null);
      assert.deepEqual(capturedThinks, [true, false], 'think must flip false on the retry after a zero-content truncation, not stay true forever');
    }
  );
});

test('call() does NOT drop think on a "truncated" retry that had SOME real content -- only the zero-content signature triggers it', async () => {
  const capturedThinks = [];
  await withServer(
    (req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw);
        capturedThinks.push(body.think);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ response: 'a real partial answer that got cut off mid', done: true, done_reason: 'length', eval_count: body.options.num_predict }));
      });
    },
    async (base) => {
      const { call } = freshLocalClient(base);
      const result = await call({ prompt: 'x', think: true, numPredict: 1400 }, 2);
      assert.equal(result.degenerate, 'truncated');
      assert.deepEqual(capturedThinks, [true, true, true], 'a genuine partial-content truncation must never force think off');
    }
  );
});

test('call() does NOT escalate numPredict on a non-truncation degenerate (e.g. empty) -- only "truncated" gets the ceiling bump', async () => {
  const capturedNumPredicts = [];
  await withServer(
    (req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw);
        capturedNumPredicts.push(body.options.num_predict);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(generateResponse(''));
      });
    },
    async (base) => {
      const { call } = freshLocalClient(base);
      const result = await call({ prompt: 'x', think: false, numPredict: 1000 }, 1);
      assert.equal(result.degenerate, 'empty');
      assert.deepEqual(capturedNumPredicts, [1000, 1000], 'an empty-response retry has no ceiling to escalate away from');
    }
  );
});

test('call() does NOT flag a genuinely complete response (done_reason:"stop") as truncated', async () => {
  await withServer(
    (req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ response: 'a real, complete response.', done: true, done_reason: 'stop', eval_count: 10 }));
      });
    },
    async (base) => {
      const { call } = freshLocalClient(base);
      const result = await call({ prompt: 'x', think: false }, 0);
      assert.equal(result.degenerate, null);
      assert.equal(result.response, 'a real, complete response.');
    }
  );
});

test('majorityVote() does not abort the whole vote when one vote hard-fails -- the other votes still count', async () => {
  let requestCount = 0;
  await withServer(
    (req, res) => {
      requestCount += 1;
      req.on('data', () => {});
      req.on('end', () => {
        // Vote 1 hard-fails outright (both of call()'s own maxRetries=1 attempts fail);
        // votes 2 and 3 succeed with a real, classifiable response.
        if (requestCount <= 2) {
          res.writeHead(500);
          res.end('{}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(generateResponse('APPROVE'));
      });
    },
    async (base) => {
      const { majorityVote } = freshLocalClient(base);
      const classify = (text) => (text.includes('APPROVE') ? 'approve' : null);
      const result = await majorityVote({ prompt: 'x', classify, n: 3, minAgreeing: 2 });
      assert.equal(result.realVoteCount, 2, 'the 2 surviving votes must both count');
      assert.equal(result.voteErrors.length, 1, 'the hard-failed vote is recorded, not silently dropped');
      assert.equal(result.verdict, 'approve');
      assert.equal(result.confident, true);
    }
  );
});

test('majorityVote() throws (does not return a false "inconclusive" verdict) when EVERY vote hard-fails', async () => {
  await withServer(
    (req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(503);
        res.end('{}');
      });
    },
    async (base) => {
      const { majorityVote } = freshLocalClient(base);
      const classify = (text) => (text.includes('APPROVE') ? 'approve' : null);
      await assert.rejects(() => majorityVote({ prompt: 'x', classify, n: 3, minAgreeing: 2 }), /503/);
    }
  );
});

test('majorityVote() reaches a real "no consensus" verdict (not a throw) when all votes succeed but genuinely disagree', async () => {
  const responses = ['APPROVE', 'REJECT', 'APPROVE'];
  let requestCount = 0;
  await withServer(
    (req, res) => {
      const text = responses[requestCount] || 'APPROVE';
      requestCount += 1;
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(generateResponse(text));
      });
    },
    async (base) => {
      const { majorityVote } = freshLocalClient(base);
      const classify = (text) => (text.includes('APPROVE') ? 'approve' : text.includes('REJECT') ? 'reject' : null);
      const result = await majorityVote({ prompt: 'x', classify, n: 3, minAgreeing: 2 });
      assert.equal(result.realVoteCount, 3);
      assert.equal(result.voteErrors.length, 0);
      assert.equal(result.verdict, 'approve'); // 2 APPROVE vs 1 REJECT -- still a real majority
      assert.equal(result.confident, true);
    }
  );
});

// Regression, 2026-08-23: Grimmethy: "Are there opportunities to make the actual review
// more efficient?" -- majorityVote() always ran all n votes even once 2 of 3 already
// agreed, paying for a 3rd real generation call whose result could never change the
// outcome (2 already meets minAgreeing -- a 3rd vote can at best add to the winner, at
// worst start a losing count that still can't overtake it). This proves the 3rd call is
// now skipped entirely, not just that its result is ignored.
test('majorityVote() stops calling once 2 of 3 votes already agree -- the 3rd call never happens', async () => {
  let requestCount = 0;
  await withServer(
    (req, res) => {
      requestCount += 1;
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(generateResponse('APPROVE'));
      });
    },
    async (base) => {
      const { majorityVote } = freshLocalClient(base);
      const classify = (text) => (text.includes('APPROVE') ? 'approve' : null);
      const result = await majorityVote({ prompt: 'x', classify, n: 3, minAgreeing: 2 });
      assert.equal(requestCount, 2, 'only 2 calls should have happened -- the 3rd is provably unnecessary once 2 agree');
      assert.equal(result.realVoteCount, 2);
      assert.equal(result.requestedVotes, 3);
      assert.equal(result.verdict, 'approve');
      assert.equal(result.confident, true);
    }
  );
});

// Regression, 2026-08-24: model/numCtx/numPredict were silently dropped by majorityVote()
// -- a model-profile-registry.js profile naming a specific model/context/output-length had
// no way to actually reach a vote, since majorityVote is the only caller of call() review
// uses. Proves the override actually reaches the real HTTP request body, not just that the
// param is accepted without erroring.
test('majorityVote() forwards model/numPredict overrides into the real request body but never a numCtx other than the pinned one (a different context restarts the runner)', async () => {
  let capturedBody = null;
  await withServer(
    (req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        capturedBody = JSON.parse(raw);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(generateResponse('APPROVE'));
      });
    },
    async (base) => {
      const { majorityVote } = freshLocalClient(base);
      const classify = (text) => (text.includes('APPROVE') ? 'approve' : null);
      await majorityVote({
        prompt: 'x', classify, n: 3, minAgreeing: 2,
        model: 'qwen2.5:3b', numCtx: 8192, numPredict: 400,
      });
      assert.equal(capturedBody.model, 'qwen2.5:3b', 'must override the module-level LOCAL_MODEL default');
      assert.equal(capturedBody.options.num_ctx, require('./gpu-capacity.js').PINNED_NUM_CTX, 'a caller numCtx is replaced by PINNED_NUM_CTX (owner rule 2026-11-07: never swap the model)');
      assert.equal(capturedBody.options.num_predict, 400);
    }
  );
});

test('majorityVote() falls back to the module default model when no override is given', async () => {
  let capturedBody = null;
  await withServer(
    (req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        capturedBody = JSON.parse(raw);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(generateResponse('APPROVE'));
      });
    },
    async (base) => {
      const { majorityVote } = freshLocalClient(base);
      const classify = (text) => (text.includes('APPROVE') ? 'approve' : null);
      await majorityVote({ prompt: 'x', classify, n: 3, minAgreeing: 2 }); // no model/numCtx/numPredict passed
      assert.equal(capturedBody.model, 'test-model', 'must fall back to LOCAL_MODEL when no profile override is given');
      assert.equal(capturedBody.options.num_ctx, require('./gpu-capacity.js').PINNED_NUM_CTX, 'must fall back to PINNED_NUM_CTX when no profile override is given');
    }
  );
});

test('majorityVote() does NOT early-exit when only 1 vote has landed so far', async () => {
  let requestCount = 0;
  await withServer(
    (req, res) => {
      requestCount += 1;
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(generateResponse(requestCount === 1 ? 'APPROVE' : 'REJECT'));
      });
    },
    async (base) => {
      const { majorityVote } = freshLocalClient(base);
      const classify = (text) => (text.includes('APPROVE') ? 'approve' : text.includes('REJECT') ? 'reject' : null);
      const result = await majorityVote({ prompt: 'x', classify, n: 3, minAgreeing: 2 });
      assert.equal(requestCount, 3, 'a single vote (count=1) must not trigger the early-exit -- all 3 calls still happen since nothing reached minAgreeing until the 3rd');
      assert.equal(result.verdict, 'reject'); // 2 REJECT vs 1 APPROVE
      assert.equal(result.confident, true);
    }
  );
});

// 2026-09-08, Second Brain [[dspy]] research applied: end-to-end confirmation that a real
// hard call failure gets tagged and logged with a distinguishing code, not just re-thrown
// silently. Uses its own real AGENT_MANAGER_REPO_ROOT (unlike freshLocalClient above,
// which deliberately sets '' to skip the in-flight lock) so instances/pipeline-history.log
// actually has somewhere to write. That log is the unified, type-discriminated stream
// (pipeline-history.js) every audit log in this codebase now writes into.
test('call() logs a tagged hard-failure entry to the unified pipeline-history.log on every failed attempt', async () => {
  await withServer(
    (req, res) => {
      req.on('data', () => {});
      req.on('end', () => { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end('{"error":"always down"}'); });
    },
    async (base) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-client-hard-failure-test-'));
      process.env.OLLAMA_URL = base;
      process.env.LOCAL_MODEL = 'test-model';
      process.env.ORNITH_TIMEOUT_MS = '5000';
      process.env.AGENT_MANAGER_REPO_ROOT = dir;
      process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
      delete require.cache[require.resolve('./local-client.js')];
      const { call } = require('./local-client.js');

      await assert.rejects(() => call({ prompt: 'x', think: false, source: 'pipeline_debrief', taskId: 't1', stage: 'implement' }, 1));

      const logPath = path.join(dir, 'instances', 'pipeline-history.log');
      assert.ok(fs.existsSync(logPath), 'the unified pipeline history log must exist after every attempt fails');
      const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      assert.equal(lines.length, 2, 'one line per attempt (maxRetries=1 means 2 attempts total)');
      for (const line of lines) {
        assert.equal(line.type, 'hard-failure');
        assert.equal(line.code, 'OLLAMA_HTTP_ERROR');
        assert.equal(line.statusCode, 503);
        assert.equal(line.source, 'pipeline_debrief');
        assert.equal(line.stage, 'implement');
      }
    }
  );
});

// 2026-09-09: a majorityVote() is a binary classifier (CONFIRM/DENY, APPROVE/REJECT),
// never an exploratory pass -- the SIDE-FINDING: channel is pure noise there. The
// needs_clarification_triage brain-dump family proved it live: serial 644 "Different
// Scope" dedup-counted to 406, all taskId:null, several promoted to dud tasks against
// already-resolved work. allowSideFindings:false suppresses it entirely (prompt injection
// AND response extraction); the verdict still classifies fine. taskId/stage stay threaded
// for call()'s hard-failure-audit log.
test('majorityVote() does NOT file a SIDE-FINDING even when a vote response carries the marker', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-vote-sf-'));
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true });
  await withServer(
    (req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(generateResponse('DENY\n\nSIDE-FINDING: something unrelated the model noticed\nA one line body for it.'));
      });
    },
    async (base) => {
      process.env.OLLAMA_URL = base;
      process.env.LOCAL_MODEL = 'test-model';
      process.env.ORNITH_TIMEOUT_MS = '5000';
      process.env.AGENT_MANAGER_REPO_ROOT = dir;
      process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
      delete require.cache[require.resolve('./local-client.js')];
      const { majorityVote } = require('./local-client.js');

      const classify = (t) => (t.includes('DENY') ? 'deny' : null);
      const result = await majorityVote({
        prompt: 'x', classify, n: 1, minAgreeing: 1,
        source: 'needs_clarification_triage', taskId: 'nc-task-42', stage: 'nc-triage-premise-vote',
      });
      assert.equal(result.verdict, 'deny', 'the binary classification still works');

      const inbox = path.join(dir, 'queue', 'side-findings-inbox');
      assert.ok(!fs.existsSync(inbox) || fs.readdirSync(inbox).length === 0,
        'a vote must not file a SIDE-FINDING (allowSideFindings:false)');
    }
  );
});

// 2026-10-16: a hard failure (timeout / HTTP 5xx / connection refused) used to consume one of call()'s attempts. A plan call on the P40 hit an HTTP 500,
// then a 427 s timeout, and its first real response (truncated at numPredict 1400) came on attempt 3 -- the loop was over, so the truncation escalation
// (numPredict x2, think off) never ran and the task was recorded as 'Plan pass degenerate: truncated'. Hard failures now have their own allowance.
function truncatedEmpty(body) {
  return JSON.stringify({ response: '', done: true, done_reason: 'length', eval_count: body.options.num_predict });
}

test('hardFailureAllowance(maxRetries) equals the attempts a call that never gets a response has always made', () => {
  const { hardFailureAllowance } = freshLocalClient('http://127.0.0.1:1');
  assert.equal(hardFailureAllowance(2), 3);
  assert.equal(hardFailureAllowance(1), 2);
  assert.equal(hardFailureAllowance(0), 1);
});

test('call() still escalates numPredict and drops think when the first REAL response (a zero-content truncation) arrives after two hard failures', async () => {
  const seen = [];
  await withServer(
    (req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw);
        seen.push({ numPredict: body.options.num_predict, think: body.think });
        if (seen.length <= 2) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"error":"runner stopped"}'); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(seen.length === 3 ? truncatedEmpty(body) : generateResponse('a real plan, landed after the outage and the escalation.'));
      });
    },
    async (base) => {
      const { call } = freshLocalClient(base);
      const result = await call({ prompt: 'x', think: true, numPredict: 1400 }, 2);
      assert.equal(result.degenerate, null, 'the call must recover, not end as "truncated" with a retry never taken');
      assert.deepEqual(seen, [
        { numPredict: 1400, think: true }, { numPredict: 1400, think: true }, { numPredict: 1400, think: true },
        { numPredict: 2800, think: false },
      ]);
      assert.equal(result.attempts, 4, 'attempts counts every call made, hard failures included');
    }
  );
});

test('call() that only ever hard-fails still re-throws after exactly maxRetries + 1 attempts', async () => {
  let requests = 0;
  await withServer(
    (req, res) => { requests += 1; req.on('data', () => {}); req.on('end', () => { res.writeHead(503); res.end('{}'); }); },
    async (base) => {
      const { call } = freshLocalClient(base);
      await assert.rejects(() => call({ prompt: 'x', think: false }, 2), /503/);
      assert.equal(requests, 3);
    }
  );
});

test('call() whose every response is truncated still stops after maxRetries + 1 responses (the response budget is unchanged)', async () => {
  let requests = 0;
  await withServer(
    (req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => { requests += 1; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(truncatedEmpty(JSON.parse(raw))); });
    },
    async (base) => {
      const { call } = freshLocalClient(base);
      const result = await call({ prompt: 'x', think: true, numPredict: 1400 }, 2);
      assert.equal(result.degenerate, 'truncated');
      assert.equal(requests, 3);
    }
  );
});

test('the degenerate and hard-failure audit entries record whether think was on for that attempt', async () => {
  let n = 0;
  await withServer(
    (req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw);
        n += 1;
        if (n === 1) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end('{}'); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(n <= 3 ? truncatedEmpty(body) : generateResponse('a real, complete response.'));
      });
    },
    async (base) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-client-think-audit-test-'));
      process.env.OLLAMA_URL = base;
      process.env.LOCAL_MODEL = 'test-model';
      process.env.ORNITH_TIMEOUT_MS = '5000';
      process.env.AGENT_MANAGER_REPO_ROOT = dir;
      process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
      delete require.cache[require.resolve('./local-client.js')];
      const { call } = require('./local-client.js');
      const result = await call({ prompt: 'x', think: true, numPredict: 1400, source: 'manual', taskId: 't-think', stage: 'plan' }, 2);
      assert.equal(result.degenerate, null);
      const lines = fs.readFileSync(path.join(dir, 'instances', 'pipeline-history.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const hard = lines.filter((l) => l.type === 'hard-failure');
      const degenerate = lines.filter((l) => l.type === 'degenerate');
      assert.deepEqual(hard.map((l) => l.think), [true]);
      assert.deepEqual(degenerate.map((l) => l.think), [true, false], 'the first truncation asked for reasoning; the retry after a zero-content truncation did not');
    }
  );
});

// 2026-10-24 (rx580 lane): the escalation ladder asked for a numPredict that cannot finish inside the per-call ceiling at the lane's measured rate
// (5600 tokens ~350 s at 16 tok/s vs the 300 s ceiling), so attempts 3-5 were OLLAMA_TIMEOUT and a doomed plan held the lane ~20 min. These pin the
// clamp: only against a RECORDED rate, never shrinking the unmeasured ladder the two tests above pin.
async function withMeasuredRate(base, tokensPerSecond, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-clamp-'));
  const saved = { root: process.env.AGENT_MANAGER_REPO_ROOT, inst: process.env.AGENT_MANAGER_INSTANCES_DIR };
  process.env.AGENT_MANAGER_REPO_ROOT = dir;
  process.env.AGENT_MANAGER_INSTANCES_DIR = path.join(dir, 'instances');
  fs.mkdirSync(process.env.AGENT_MANAGER_INSTANCES_DIR, { recursive: true });
  try {
    require('./local-throughput.js').recordSample(process.env.AGENT_MANAGER_INSTANCES_DIR, { evalCount: tokensPerSecond * 10, evalDurationNs: 10e9, endpoint: base, model: 'test-model' });
    return await fn();
  } finally {
    if (saved.root === undefined) delete process.env.AGENT_MANAGER_REPO_ROOT; else process.env.AGENT_MANAGER_REPO_ROOT = saved.root;
    if (saved.inst === undefined) delete process.env.AGENT_MANAGER_INSTANCES_DIR; else process.env.AGENT_MANAGER_INSTANCES_DIR = saved.inst;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function alwaysTruncatedServer(capturedNumPredicts) {
  return (req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      capturedNumPredicts.push(body.options.num_predict);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ response: 'a plan that never ends because', done: true, done_reason: 'length', eval_count: body.options.num_predict, prompt_eval_count: 1000 }));
    });
  };
}

test('call() clamps a truncated retry to what fits the per-call ceiling at the measured rate, then stops instead of re-issuing a call that cannot finish', async () => {
  const capturedNumPredicts = [];
  await withServer(alwaysTruncatedServer(capturedNumPredicts), async (base) => {
    const { call } = freshLocalClient(base); // first: it clears AGENT_MANAGER_REPO_ROOT, which withMeasuredRate then sets for the call
    await withMeasuredRate(base, 16, async () => {
      const result = await call({ prompt: 'x', think: false, numPredict: 1400 }, 4);
      assert.equal(result.degenerate, 'truncated');
      // fit = floor((300 * 0.9 - 1000 / 150) * 16) = 4213: the 5600 the plain ladder asked for is never requested, and nothing is re-issued after the clamp stops growing
      assert.deepEqual(capturedNumPredicts, [1400, 2800, 4213]);
    });
  });
});

test('maxNumPredictThatFits: 90% of the ceiling less prefill at 150 tok/s, times the measured rate', () => {
  const { maxNumPredictThatFits } = freshLocalClient('http://127.0.0.1:1');
  assert.equal(maxNumPredictThatFits({ promptTokens: 1000, tokensPerSecond: 16, ceilingMs: 300_000 }), 4213);
  assert.equal(maxNumPredictThatFits({ promptTokens: 0, tokensPerSecond: 11, ceilingMs: 300_000 }), 2970);
  assert.ok(maxNumPredictThatFits({ promptTokens: 1000, tokensPerSecond: 16, ceilingMs: 900_000 }) > 8000, 'the slow-endpoint ceiling leaves the 8000 cap in charge');
  assert.equal(maxNumPredictThatFits({ promptTokens: 60_000, tokensPerSecond: 16, ceilingMs: 300_000 }), 0, 'a prompt whose prefill alone spends the budget fits nothing');
});

// 2026-10-24 (rx580, change_review): the retry clamp above limits only ESCALATED budgets; a >10000-char change_review diff asks for a 6000-token plan
// on the FIRST call, ~375 s at 16 tok/s against the 300 s ceiling, so it timed out every time (one task: 8 cycles, ~2 h). callOnce now caps the
// num_predict it sends. With the cap in place a truncation of that first call leaves the retry clamp nothing bigger than the fit to escalate to, so
// the ladder stops after one call. freshLocalClient always sets ORNITH_TIMEOUT_MS (a deliberate timeout, which skips the cap), so these build a
// client with both timeout overrides removed BEFORE require, as an operator-default environment would be.
function freshLocalClientDefaultTimeout(baseUrl, env = {}) {
  process.env.OLLAMA_URL = baseUrl;
  process.env.LOCAL_MODEL = 'test-model';
  delete process.env.ORNITH_TIMEOUT_MS;
  delete process.env.LOCAL_TIMEOUT_MS;
  Object.assign(process.env, env);
  process.env.AGENT_MANAGER_REPO_ROOT = '';
  delete require.cache[require.resolve('./local-client.js')];
  try { return require('./local-client.js'); } finally { delete process.env.LOCAL_TIMEOUT_MS; }
}

function recordingServer(sent) {
  return (req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      sent.push(JSON.parse(raw).options.num_predict);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(generateResponse('a complete plan.'));
    });
  };
}

test('callOnce caps the num_predict it sends to what fits the per-call ceiling at the recorded rate', async () => {
  const sent = [];
  await withServer(recordingServer(sent), async (base) => {
    const client = freshLocalClientDefaultTimeout(base);
    await withMeasuredRate(base, 16, () => client.callOnce({ prompt: 'x', think: false, numPredict: 6000 }));
    assert.equal(sent.length, 1);
    assert.ok(sent[0] < 6000 && sent[0] > 4000, `expected a cap near 4300 for 16 tok/s and a 300 s ceiling, got ${sent[0]}`);
    // the sent value is exactly the helper's fit for some small prompt-token estimate (the dated line, the injected side-finding instruction and the prompt)
    const matches = Array.from({ length: 2000 }, (_, p) => client.maxNumPredictThatFits({ promptTokens: p, tokensPerSecond: 16, ceilingMs: 300_000 }));
    assert.ok(matches.includes(sent[0]), 'the cap must be the maxNumPredictThatFits value, not an unrelated number');
  });
});

test('callOnce sends the requested num_predict unchanged when no rate has been recorded', async () => {
  const sent = [];
  await withServer(recordingServer(sent), async (base) => {
    const client = freshLocalClientDefaultTimeout(base);
    await client.callOnce({ prompt: 'x', think: false, numPredict: 6000 });
    assert.deepEqual(sent, [6000]);
  });
});

test('callOnce leaves num_predict alone when the caller passed an explicit timeoutMs', async () => {
  const sent = [];
  await withServer(recordingServer(sent), async (base) => {
    const client = freshLocalClientDefaultTimeout(base);
    await withMeasuredRate(base, 16, () => client.callOnce({ prompt: 'x', think: false, numPredict: 6000, timeoutMs: 20_000 }));
    assert.deepEqual(sent, [6000]);
  });
});

test('callOnce leaves num_predict alone when an operator LOCAL_TIMEOUT_MS override is set', async () => {
  const sent = [];
  await withServer(recordingServer(sent), async (base) => {
    const client = freshLocalClientDefaultTimeout(base, { LOCAL_TIMEOUT_MS: '20000' });
    await withMeasuredRate(base, 16, () => client.callOnce({ prompt: 'x', think: false, numPredict: 6000 }));
    assert.deepEqual(sent, [6000]);
  });
});

test('capNumPredictToFit: unchanged when it fits, capped when it does not, unchanged below the 1024 floor', () => {
  const { capNumPredictToFit } = freshLocalClient('http://127.0.0.1:1');
  assert.equal(capNumPredictToFit({ numPredict: 1400, promptTokens: 1000, tokensPerSecond: 16, ceilingMs: 300_000 }), 1400);
  assert.equal(capNumPredictToFit({ numPredict: 6000, promptTokens: 1000, tokensPerSecond: 16, ceilingMs: 300_000 }), 4213);
  // a prompt whose prefill leaves under 1024 tokens of budget at 16 tok/s: capping would give a uselessly short output, so the request stands
  assert.equal(capNumPredictToFit({ numPredict: 6000, promptTokens: 38_000, tokensPerSecond: 16, ceilingMs: 300_000 }), 6000);
});

test('call(): a truncation of the capped first call ends the ladder after that one call, not three timeouts', async () => {
  const sent = [];
  await withServer(alwaysTruncatedServer(sent), async (base) => {
    const client = freshLocalClientDefaultTimeout(base);
    const result = await withMeasuredRate(base, 16, () => client.call({ prompt: 'x', think: false, numPredict: 6000 }, 2));
    assert.equal(result.degenerate, 'truncated');
    assert.equal(sent.length, 1, 'nothing bigger than the fit exists to escalate to');
    assert.ok(sent[0] < 6000, 'and that one call carried the capped budget');
  });
});

test('residency gate: callOnce warms a non-resident model first, and a slow load never counts against the work request timeout', async () => {
  const order = [];
  let resident = false;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: resident ? [{ name: 'test-model' }] : [] }));
      return;
    }
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const isWarm = body.prompt === 'hi' && body.options && body.options.num_predict === 1;
      order.push(isWarm ? 'warm' : 'work');
      if (isWarm) {
        // a load slower than the 1000 ms work timeout configured below
        setTimeout(() => { resident = true; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(generateResponse('')); }, 1500);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(generateResponse('done'));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-client-resident-gate-test-'));
  try {
    process.env.OLLAMA_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.LOCAL_MODEL = 'test-model';
    process.env.ORNITH_TIMEOUT_MS = '1000';
    process.env.AGENT_MANAGER_REPO_ROOT = dir;
    process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
    delete require.cache[require.resolve('./local-client.js')];
    delete require.cache[require.resolve('./model-resident.js')];
    const { callOnce } = require('./local-client.js');
    const out = await callOnce({ prompt: 'x', think: false });
    assert.equal(out.response, 'done');
    assert.deepEqual(order, ['warm', 'work'], 'the warm-up goes first, then exactly one work request');
  } finally {
    server.close();
  }
});
