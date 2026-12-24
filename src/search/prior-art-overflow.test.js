'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for design D4 (src/search/prior-art-overflow.js): the prior-art search's model calls overflow to Haiku only when the local GPU
// was busy. Every live dependency is stubbed: no gateway, no model, no GPU arbiter.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { gatewayCandidates, pickGatewayUrl, makeOverflowCall, withOverflow, postGateway, OVERFLOW_MODEL } = require('./prior-art-overflow');
const { checkLaneEndpoints } = require('../lane-endpoint-health');
const fsearch = require('./feature-search');

// The busy errors exactly as live searches logged them on 2026-12-06 (src/gpu-arbiter.js waitForSlot; src/single-flight-lock.js).
const ARBITER_BUSY = "gpu-arbiter: 'audit' ticket for 'ollama-localhost-11434' timed out waiting to reach the head of the queue";
const LOCK_BUSY = "single-flight lock acquisition timed out after 600s waiting for lock 'ollama-localhost-11434': held by another lane for the full wait (Command failed: flock -w 27 3)";
const isBusy = (e) => /timed out waiting to reach the head of the queue|single-flight lock acquisition timed out/.test(String(e && e.message));

test('busy local GPU -> the overflow call answers and onOverflow is told', async () => {
  const seen = [];
  let told = 0;
  const run = withOverflow(async () => { throw new Error(ARBITER_BUSY); }, async (o) => { seen.push(o); return { response: 'from haiku' }; }, { isBusy, onOverflow: () => { told += 1; } });
  const res = await run({ prompt: 'p' });
  assert.equal(res.response, 'from haiku');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].prompt, 'p');
  assert.equal(told, 1);
});

test('a real local error is thrown unchanged and the overflow is never called', async () => {
  let called = 0;
  const run = withOverflow(async () => { throw new Error('HTTP 500 from ollama'); }, async () => { called += 1; return { response: 'x' }; }, { isBusy });
  await assert.rejects(run({ prompt: 'p' }), /HTTP 500 from ollama/);
  assert.equal(called, 0);
});

test('the local model answers -> no overflow call', async () => {
  let called = 0;
  const run = withOverflow(async () => ({ response: 'local' }), async () => { called += 1; return { response: 'x' }; }, { isBusy });
  assert.equal((await run({ prompt: 'p' })).response, 'local');
  assert.equal(called, 0);
});

test('the overflow failing too -> the original busy error is thrown, with the overflow error attached', async () => {
  const run = withOverflow(async () => { throw new Error(LOCK_BUSY); }, async () => { throw new Error('gateway down'); }, { isBusy });
  await assert.rejects(run({ prompt: 'p' }), (e) => /single-flight lock acquisition timed out/.test(e.message) && /gateway down/.test(e.overflowError.message));
});

const CLOUD_LANES = [
  { id: 'worker-3090', env: { OLLAMA_URL: 'http://localhost:11434' } },
  { id: 'worker-cloud', cloud: true, env: { OLLAMA_URL: 'http://127.0.0.1:7450' } },
  { id: 'worker-cloud2', cloud: true, env: { OLLAMA_URL: 'http://127.0.0.1:7480/' } },
  { id: 'worker-cloud3', cloud: true, env: { OLLAMA_URL: 'http://127.0.0.1:7481' } },
];
const allUp = async (urls) => urls.map((endpoint) => ({ endpoint, reachable: true }));
const upOnly = (...up) => async (urls) => urls.map((endpoint) => ({ endpoint, reachable: up.includes(endpoint) }));
const noneOff = () => false;

test('pickGatewayUrl: PRIOR_ART_OVERFLOW_URL wins and nothing is probed; no cloud lane -> null and nothing is probed', async () => {
  let probes = 0;
  const probe = async () => { probes += 1; return []; };
  assert.equal(await pickGatewayUrl({ env: { PRIOR_ART_OVERFLOW_URL: 'http://127.0.0.1:7999/' }, getLanes: () => CLOUD_LANES, isOff: noneOff, probe }), 'http://127.0.0.1:7999');
  assert.equal(await pickGatewayUrl({ env: {}, getLanes: () => [CLOUD_LANES[0]], isOff: noneOff, probe }), null);
  assert.equal(await pickGatewayUrl({ env: {}, getLanes: () => { throw new Error('no registry'); }, isOff: noneOff, probe }), null);
  assert.equal(probes, 0);
});

test('gatewayCandidates: cloud lanes only, switched-on before switched-off, registry order inside each', () => {
  const isOff = (id) => id === 'worker-cloud';
  assert.deepEqual(gatewayCandidates({ env: {}, getLanes: () => CLOUD_LANES, isOff }), ['http://127.0.0.1:7480', 'http://127.0.0.1:7481', 'http://127.0.0.1:7450']);
});

test('the first gateway is down and a later one is up -> the call goes to the later one', async () => {
  const posts = [];
  const call = makeOverflowCall({ env: {}, getLanes: () => CLOUD_LANES, isOff: noneOff, probe: upOnly('http://127.0.0.1:7481'), post: async (url) => { posts.push(url); return { response: 'ok' }; } });
  assert.equal((await call({ prompt: 'p' })).response, 'ok');
  assert.deepEqual(posts, ['http://127.0.0.1:7481/api/generate']);
});

test('a switched-on lane is taken before an earlier switched-off one; a switched-off one only when no switched-on gateway answers', async () => {
  const isOff = (id) => id !== 'worker-cloud3';
  const base = { env: {}, getLanes: () => CLOUD_LANES, isOff };
  assert.equal(await pickGatewayUrl({ ...base, probe: allUp }), 'http://127.0.0.1:7481');
  assert.equal(await pickGatewayUrl({ ...base, probe: upOnly('http://127.0.0.1:7480') }), 'http://127.0.0.1:7480');
});

test('the lane switches are read from the switch directory and left as they were', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-switch-'));
  fs.writeFileSync(path.join(dir, 'worker-cloud'), '{}\n');
  fs.writeFileSync(path.join(dir, 'worker-cloud2.until'), JSON.stringify({ until: '2000-01-01T00:00:00Z' }));
  const before = fs.readdirSync(dir).sort();
  assert.equal(await pickGatewayUrl({ env: { AGENT_MANAGER_DISABLED_WORKERS_DIR: dir }, getLanes: () => CLOUD_LANES, probe: allUp }), 'http://127.0.0.1:7481');
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
});

test('real probe and post against local stand-in servers: a closed first gateway is passed over', async () => {
  const seen = [];
  const server = http.createServer((req, res) => { seen.push(`${req.method} ${req.url}`); res.end(req.method === 'GET' ? '{"models":[]}' : '{"response":"stand-in"}'); });
  const closed = http.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  await new Promise((r) => closed.listen(0, '127.0.0.1', r));
  const urlOf = (s) => `http://127.0.0.1:${s.address().port}`;
  const lanes = [{ id: 'worker-cloud', cloud: true, env: { OLLAMA_URL: urlOf(closed) } }, { id: 'worker-cloud2', cloud: true, env: { OLLAMA_URL: urlOf(server) } }];
  await new Promise((r) => closed.close(r));
  try {
    const call = makeOverflowCall({ env: {}, getLanes: () => lanes, isOff: noneOff, probe: checkLaneEndpoints, post: postGateway });
    assert.equal((await call({ prompt: 'p' })).response, 'stand-in');
    assert.deepEqual(seen, ['GET /api/tags', 'POST /api/generate']);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('no gateway answers -> the call throws naming them and nothing is posted', async () => {
  let posted = 0;
  const call = makeOverflowCall({ env: {}, getLanes: () => CLOUD_LANES, isOff: noneOff, probe: upOnly(), post: async () => { posted += 1; return {}; } });
  await assert.rejects(call({ prompt: 'p' }), /no cloud lane gateway answered for the overflow: http:\/\/127\.0\.0\.1:7450, /);
  assert.equal(posted, 0);
});

test('under node --test the live probe and the live post refuse', async () => {
  const nowhere = () => [{ id: 'worker-cloud', cloud: true, env: { OLLAMA_URL: 'http://127.0.0.1:1' } }]; // no gateway there, even if a refusal is lost
  const noProbe = makeOverflowCall({ env: {}, getLanes: nowhere, isOff: noneOff, post: async () => ({}) });
  await assert.rejects(noProbe({ prompt: 'p' }), /live gateway probe is not available/);
  const noPost = makeOverflowCall({ env: {}, getLanes: nowhere, isOff: noneOff, probe: allUp });
  await assert.rejects(noPost({ prompt: 'p' }), /live gateway post is not available/);
});

test('makeOverflowCall posts the prompt to <gateway>/api/generate with the Haiku model', async () => {
  const posts = [];
  const call = makeOverflowCall({ env: {}, getLanes: () => [CLOUD_LANES[2]], isOff: noneOff, probe: allUp, post: async (url, body, ms) => { posts.push({ url, body, ms }); return { response: '{"queries":[]}' }; } });
  const res = await call({ prompt: 'write queries' });
  assert.deepEqual(res, { response: '{"queries":[]}', thinking: '' });
  assert.equal(posts[0].url, 'http://127.0.0.1:7480/api/generate');
  assert.deepEqual(posts[0].body, { model: OVERFLOW_MODEL, prompt: 'write queries', stream: false });
  assert.equal(OVERFLOW_MODEL, 'claude-haiku-5-5');
});

test('makeOverflowCall with no cloud lane throws (and the busy error then stands)', async () => {
  const call = makeOverflowCall({ env: {}, getLanes: () => [] });
  await assert.rejects(call({ prompt: 'p' }), /no cloud lane gateway/);
});

// ---- end to end through runFeatureSearch with defaultCallModel({ call, overflow }) ----

function makeFeatureDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-overflow-'));
  const dir = path.join(root, 'features', 'demo');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'request.md'), '# Demo\n\nrepo: agent-manager\n');
  fs.writeFileSync(path.join(dir, 'plan.md'), 'plan\n');
  fs.writeFileSync(path.join(dir, 'checklist.md'), '# Checklist\n\n- [ ] FF-1 a piece\n');
  const repos = path.join(root, 'repos');
  fs.mkdirSync(repos);
  const leads = path.join(root, 'INDEX.md');
  fs.writeFileSync(leads, '# Index\n\n| Project | Source | Description | Relevant to | Status |\n|---|---|---|---|---|\n');
  return { featuresRoot: path.join(root, 'features'), file: path.join(dir, 'prior-art.md'), repos, leads };
}

const gh = async (args) => {
  if (args[0] === 'api' && args[1] === 'user') return 'owner-x\n';
  if (args[0] === 'api' && /\/readme$/.test(args[1])) return 'README';
  if (args[0] === 'search' && args[1] === 'repos') {
    return JSON.stringify([{ name: 'queue', fullName: 'acme/queue', url: 'https://github.com/acme/queue', description: 'a repo', license: { spdxId: 'MIT' }, size: 1, stargazersCount: 3, updatedAt: '2026-11-01T00:00:00Z', pushedAt: '2026-10-30T00:00:00Z' }]);
  }
  return '[]';
};

function runOpts(f, callModel) {
  let t = Date.parse('2026-12-06T22:00:00Z');
  return { featuresRoot: f.featuresRoot, slug: 'demo', reposRoot: f.repos, leadsPath: f.leads, gh, fetch: async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => '' }), now: () => t, sleep: async (ms) => { t += ms; }, callModel };
}

test('end to end: a busy local GPU for both steps -> done, rows labelled by Haiku, prior-art.md says haiku (overflow)', async () => {
  const f = makeFeatureDir();
  const overflowPrompts = [];
  const callModel = fsearch.defaultCallModel({
    call: async () => { throw new Error(ARBITER_BUSY); },
    overflow: async (o) => { overflowPrompts.push(o.prompt); return overflowPrompts.length === 1 ? { response: '{"queries":[{"source":"github-repos","text":"job queue"}]}' } : { response: '{"labels":[{"i":0,"name":"acme/queue","label":"learn","reason":"close match"}]}' }; },
  });
  const r = await fsearch.runFeatureSearch(runOpts(f, callModel));
  assert.equal(r.status, 'done');
  assert.equal(overflowPrompts.length, 2);
  const text = fs.readFileSync(f.file, 'utf8');
  assert.match(text, /^searched: 2026-12-06 status: done/);
  assert.match(text, /- model: haiku \(overflow\) for query writing, labelling: the local GPU was busy/);
  assert.match(text, /acme\/queue .*label: learn/);
  assert.deepEqual(callModel.overflowed, ['query writing', 'labelling']);
});

test('end to end: a real local error does not overflow and the search is failed', async () => {
  const f = makeFeatureDir();
  let overflowCalls = 0;
  const callModel = fsearch.defaultCallModel({ call: async () => { throw new Error('HTTP 500 from ollama'); }, overflow: async () => { overflowCalls += 1; return { response: '{}' }; } });
  const r = await fsearch.runFeatureSearch(runOpts(f, callModel));
  assert.equal(r.status, 'failed');
  assert.equal(overflowCalls, 0);
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /overflow/);
});

test('end to end: the local model answers -> no overflow and no overflow line', async () => {
  const f = makeFeatureDir();
  let overflowCalls = 0;
  let n = 0;
  const callModel = fsearch.defaultCallModel({
    call: async () => { n += 1; return n === 1 ? { response: '{"queries":[{"source":"github-repos","text":"job queue"}]}' } : { response: '{"labels":[{"i":0,"name":"acme/queue","label":"learn","reason":"ok"}]}' }; },
    overflow: async () => { overflowCalls += 1; return { response: '{}' }; },
  });
  const r = await fsearch.runFeatureSearch(runOpts(f, callModel));
  assert.equal(r.status, 'done');
  assert.equal(overflowCalls, 0);
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /overflow/);
});

test('end to end: busy and the overflow fails -> the old busy handling (failed, retried by the overseer)', async () => {
  const f = makeFeatureDir();
  const callModel = fsearch.defaultCallModel({ call: async () => { throw new Error(LOCK_BUSY); }, overflow: async () => { throw new Error('gateway down'); } });
  const r = await fsearch.runFeatureSearch(runOpts(f, callModel));
  assert.equal(r.status, 'failed');
  const text = fs.readFileSync(f.file, 'utf8');
  assert.match(text, /GPU busy, the model did not run/);
  assert.match(text, /- model: haiku overflow failed for query writing: gateway down/);
  const logs = path.join(path.dirname(f.file), '.prior-art');
  assert.match(fs.readdirSync(logs).map((n) => fs.readFileSync(path.join(logs, n), 'utf8')).join(''), /haiku overflow failed: gateway down/);
});

test('end to end: busy while labelling and the overflow fails -> still done, labels pending, and the reason is in prior-art.md', async () => {
  const f = makeFeatureDir();
  let n = 0;
  const callModel = fsearch.defaultCallModel({
    call: async () => { n += 1; if (n === 1) return { response: '{"queries":[{"source":"github-repos","text":"job queue"}]}' }; throw new Error(ARBITER_BUSY); },
    overflow: async () => { throw new Error('no cloud lane gateway answered for the overflow: http://127.0.0.1:7450'); },
  });
  const r = await fsearch.runFeatureSearch(runOpts(f, callModel));
  assert.equal(r.status, 'done');
  const text = fs.readFileSync(f.file, 'utf8');
  assert.match(text, /labels: pending \(GPU busy\), 1 of 1/);
  assert.match(text, /- model: haiku overflow failed for labelling: no cloud lane gateway answered/);
  assert.doesNotMatch(text, /haiku \(overflow\)/);
});

test('overflowFor: the live local call gets the live Haiku overflow; an injected call gets none unless one is passed', () => {
  const live = async () => ({ response: 'h' });
  assert.equal(fsearch.overflowFor({ callInjected: false, overflow: undefined, make: () => live }), live);
  assert.equal(fsearch.overflowFor({ callInjected: true, overflow: undefined, make: () => live }), null);
  const passed = async () => ({ response: 'p' });
  assert.equal(fsearch.overflowFor({ callInjected: true, overflow: passed, make: () => live }), passed);
  assert.equal(fsearch.overflowFor({ callInjected: false, overflow: null, make: () => live }), null);
});
