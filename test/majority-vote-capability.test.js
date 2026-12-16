'use strict';

// Tri-state capability flags for vote trust: majorityVote excludes votes that don't
// declare both determinism and contextIsolation as true.
//
// Uses a local Ollama stub server; the capability flags are passed through the
// majorityVote options and attached to each vote record.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

function withServer(handler, fn) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/ps') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"models":[]}');
        return;
      }
      handler(req, res);
    });
    server.listen(0, '127.0.0.1', async () => {
      try {
        await fn(`http://127.0.0.1:${server.address().port}`);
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
  process.env.ORNITH_TIMEOUT_MS = '5000';
  process.env.AGENT_MANAGER_REPO_ROOT = '';
  delete require.cache[require.resolve('../src/local-client.js')];
  return require('../src/local-client.js');
}

function okServer(text = 'APPROVE') {
  return (req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        response: text,
        done: true,
        prompt_eval_count: 120,
        eval_count: 10,
        eval_duration: 1e9,
      }));
    });
  };
}

test('majorityVote: all flags true → unchanged tally', async () => {
  await withServer(okServer('APPROVE'), async (base) => {
    const { majorityVote } = freshLocalClient(base);
    const classify = (t) => (/APPROVE/.test(t) ? 'APPROVE' : null);
    const out = await majorityVote({
      prompt: 'p',
      classify,
      n: 3,
      minAgreeing: 2,
      determinism: true,
      contextIsolation: true,
    });
    assert.equal(out.verdict, 'APPROVE');
    // With n=3 and minAgreeing=2, early-exit after 2 agreeing votes
    assert.equal(out.realVoteCount, 2);
    assert.equal(out.votes.length, 2);
    assert.equal(out.excludedVotes.length, 0);
    // Each vote should have the capability flags
    for (const vote of out.votes) {
      assert.equal(vote.determinism, true);
      assert.equal(vote.contextIsolation, true);
    }
  });
});

test('majorityVote: contextIsolation null → all votes excluded', async () => {
  await withServer(okServer('APPROVE'), async (base) => {
    const { majorityVote } = freshLocalClient(base);
    const classify = (t) => (/APPROVE/.test(t) ? 'APPROVE' : null);
    const out = await majorityVote({
      prompt: 'p',
      classify,
      n: 3,
      minAgreeing: 2,
      determinism: true,
      contextIsolation: null, // Missing context isolation
    });
    assert.equal(out.verdict, null);
    assert.equal(out.realVoteCount, 0);
    assert.equal(out.votes.length, 0);
    assert.equal(out.excludedVotes.length, 3);
    // Each excluded vote should have the capability flags
    for (const excluded of out.excludedVotes) {
      assert.equal(excluded.vote.determinism, true);
      assert.equal(excluded.vote.contextIsolation, null);
    }
  });
});

test('majorityVote: determinism false → all votes excluded', async () => {
  await withServer(okServer('APPROVE'), async (base) => {
    const { majorityVote } = freshLocalClient(base);
    const classify = (t) => (/APPROVE/.test(t) ? 'APPROVE' : null);
    const out = await majorityVote({
      prompt: 'p',
      classify,
      n: 3,
      minAgreeing: 2,
      determinism: false, // Declared non-deterministic
      contextIsolation: true,
    });
    assert.equal(out.verdict, null);
    assert.equal(out.realVoteCount, 0);
    assert.equal(out.votes.length, 0);
    assert.equal(out.excludedVotes.length, 3);
    // Each excluded vote should have the capability flags
    for (const excluded of out.excludedVotes) {
      assert.equal(excluded.vote.determinism, false);
      assert.equal(excluded.vote.contextIsolation, true);
    }
  });
});

test('majorityVote: below minAgreeing after exclusion → unconfident result, no throw', async () => {
  // Three votes: APPROVE, REJECT, APPROVE - no consensus reached
  let callCount = 0;
  const splitServer = (req, res) => {
    if (req.method === 'GET' && req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"models":[]}');
      return;
    }
    callCount++;
    const text = callCount % 2 === 1 ? 'APPROVE' : 'REJECT';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      response: text,
      done: true,
      prompt_eval_count: 120,
      eval_count: 10,
      eval_duration: 1e9,
    }));
  };

  await withServer(splitServer, async (base) => {
    const { majorityVote } = freshLocalClient(base);
    const classify = (t) => t; // Return the text as the verdict
    const out = await majorityVote({
      prompt: 'p',
      classify,
      n: 3,
      minAgreeing: 3, // All 3 must agree
      determinism: true,
      contextIsolation: true,
    });
    assert.equal(out.verdict, null); // No consensus (2 APPROVE, 1 REJECT)
    assert.equal(out.confident, false);
    assert.equal(out.realVoteCount, 3);
    assert.equal(out.votes.length, 3);
    assert.equal(out.excludedVotes.length, 0);
  });
});

test('majorityVote: default flags (omitted) → the local path counts its votes (2026-12-07: null defaults excluded every vote)', async () => {
  await withServer(okServer('APPROVE'), async (base) => {
    const { majorityVote } = freshLocalClient(base);
    const classify = (t) => (/APPROVE/.test(t) ? 'APPROVE' : null);
    const out = await majorityVote({
      prompt: 'p',
      classify,
      n: 3,
      minAgreeing: 2,
      // No determinism or contextIsolation passed: the local path declares both
    });
    assert.equal(out.verdict, 'APPROVE');
    assert.equal(out.realVoteCount, 2);
    assert.equal(out.excludedVotes.length, 0);
    for (const vote of out.votes) {
      assert.equal(vote.determinism, true);
      assert.equal(vote.contextIsolation, true);
    }
  });
});
