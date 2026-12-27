'use strict';

// FF-3 supervisor tests. No real process is spawned (fake spawn; llamaServerBin points at a non-existent path) and the only network use is a fake
// llama-server and the supervisor endpoint, both on 127.0.0.1.

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createSupervisor } = require('../src/llama-supervisor.js');
const { createServer } = require('../src/llama-supervisor-server.js');
const { validateConfig } = require('../src/llama-supervisor-config.js');

const READY = 'main: server is listening on http://127.0.0.1:1 - starting the main loop\n';

function config(upstreamPort = 1) {
  return {
    listen: { host: '127.0.0.1', port: 0 },
    upstreamPort,
    llamaServerBin: '/nonexistent/llama-server-bin',
    keepAlive: '8760h',
    models: {
      'alpha:tag': { blobPath: '/nonexistent/alpha.gguf', ctxSize: 12288, gpuLayers: 77, mmap: false, cacheTypeK: 'q8_0', cacheTypeV: 'q4_0', extraArgs: ['--flash-attn'] },
      'beta:tag': { blobPath: '/nonexistent/beta.gguf', ctxSize: 4096, gpuLayers: 10, mmap: true, cacheTypeK: 'f16', cacheTypeV: 'f16' },
    },
  };
}

function fakeSpawn() {
  const calls = [];
  const fn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = 1000 + calls.length;
    child.killed = [];
    child.kill = (sig) => { child.killed.push(sig); setImmediate(() => child.emit('exit', null, sig)); return true; };
    calls.push({ cmd, args, opts, child });
    return child;
  };
  fn.calls = calls;
  return fn;
}

const tick = () => new Promise((r) => setImmediate(r));

async function loaded(sup, spawn, name = 'alpha:tag') {
  const p = sup.load(name);
  spawn.calls[spawn.calls.length - 1].child.stderr.write(READY);
  await p;
}

// ---- state machine ---------------------------------------------------------------------------------------------------------------------------------

test('argv carries every configured flag and the binary from the config', () => {
  const spawn = fakeSpawn();
  const sup = createSupervisor({ config: config(4567), spawn });
  sup.load('alpha:tag').catch(() => {});
  const { cmd, args } = spawn.calls[0];
  assert.strictEqual(cmd, '/nonexistent/llama-server-bin');
  const after = (flag) => args[args.indexOf(flag) + 1];
  assert.strictEqual(after('-m'), '/nonexistent/alpha.gguf');
  assert.strictEqual(after('--port'), '4567');
  assert.strictEqual(after('--host'), '127.0.0.1');
  assert.strictEqual(after('--ctx-size'), '12288');
  assert.strictEqual(after('--n-gpu-layers'), '77');
  assert.strictEqual(after('--cache-type-k'), 'q8_0');
  assert.strictEqual(after('--cache-type-v'), 'q4_0');
  assert.ok(args.includes('--no-mmap'));
  assert.ok(args.includes('--flash-attn'));
  const beta = createSupervisor({ config: config(), spawn }).modelSpec('beta:tag');
  assert.ok(!beta.args.includes('--no-mmap'), 'mmap:true means no --no-mmap');
});

test('loaded only after the readiness line; nothing is loaded at start', async () => {
  const spawn = fakeSpawn();
  const sup = createSupervisor({ config: config(), spawn });
  assert.strictEqual(sup.status().state, 'idle');
  assert.strictEqual(spawn.calls.length, 0);
  let done = false;
  const p = sup.load('alpha:tag').then(() => { done = true; });
  const { child } = spawn.calls[0];
  child.stdout.write('HTTP server is listening, hostname 127.0.0.1\nloading model\n');
  await tick();
  assert.strictEqual(sup.status().state, 'loading');
  assert.strictEqual(done, false);
  child.stderr.write(READY);
  await p;
  assert.strictEqual(sup.status().state, 'loaded');
  assert.strictEqual(sup.status().model, 'alpha:tag');
  assert.strictEqual(sup.status().keepAlive, '8760h');
});

test('exit while loading -> failed with a reason, pending load rejected, no respawn', async () => {
  const spawn = fakeSpawn();
  const sup = createSupervisor({ config: config(), spawn });
  const p = sup.load('alpha:tag');
  const { child } = spawn.calls[0];
  child.stderr.write('error: failed to load model\n');
  child.emit('exit', 1, null);
  await assert.rejects(p, (e) => e.code === 'failed' && /exit 1/.test(e.message));
  const s = sup.status();
  assert.strictEqual(s.state, 'failed');
  assert.match(s.reason, /failed to load model/);
  await tick();
  assert.strictEqual(spawn.calls.length, 1);
});

test('exit while loaded -> failed, never restarted', async () => {
  const spawn = fakeSpawn();
  const sup = createSupervisor({ config: config(), spawn });
  await loaded(sup, spawn);
  spawn.calls[0].child.emit('exit', null, 'SIGKILL');
  await tick();
  assert.strictEqual(sup.status().state, 'failed');
  assert.match(sup.status().reason, /SIGKILL/);
  assert.strictEqual(spawn.calls.length, 1);
});

test('same-model load does not spawn twice (loading or loaded)', async () => {
  const spawn = fakeSpawn();
  const sup = createSupervisor({ config: config(), spawn });
  const a = sup.load('alpha:tag');
  const b = sup.load('alpha:tag');
  spawn.calls[0].child.stderr.write(READY);
  await Promise.all([a, b]);
  await sup.load('alpha:tag');
  assert.strictEqual(spawn.calls.length, 1);
});

test('a different model is refused with conflict and the running child is not touched', async () => {
  const spawn = fakeSpawn();
  const sup = createSupervisor({ config: config(), spawn });
  await loaded(sup, spawn);
  await assert.rejects(sup.load('beta:tag'), (e) => e.code === 'conflict');
  assert.deepStrictEqual(spawn.calls[0].child.killed, []);
  assert.strictEqual(sup.status().model, 'alpha:tag');
  assert.strictEqual(spawn.calls.length, 1);
  await assert.rejects(sup.load('nope'), (e) => e.code === 'unknown_model');
});

test('unload sends SIGTERM and resolves on exit; unload from idle is a no-op', async () => {
  const spawn = fakeSpawn();
  const sup = createSupervisor({ config: config(), spawn });
  const idle = await sup.unload();
  assert.strictEqual(idle.state, 'idle');
  await loaded(sup, spawn);
  const s = await sup.unload();
  assert.deepStrictEqual(spawn.calls[0].child.killed, ['SIGTERM']);
  assert.strictEqual(s.state, 'idle');
  await loaded(sup, spawn, 'beta:tag');
  assert.strictEqual(sup.status().model, 'beta:tag');
});

test('config validation names the missing field', () => {
  assert.doesNotThrow(() => validateConfig(config(5)));
  const c = config(5);
  delete c.models['alpha:tag'].ctxSize;
  assert.throws(() => validateConfig(c), /models\.alpha:tag\.ctxSize/);
  const d = config(5);
  delete d.llamaServerBin;
  assert.throws(() => validateConfig(d), /llamaServerBin/);
  const example = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'lean-local-model-server', 'supervisor-config.example.json'), 'utf8'));
  assert.doesNotThrow(() => validateConfig(example));
});

// ---- HTTP endpoint ---------------------------------------------------------------------------------------------------------------------------------

function listen(server) {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
}

// A fake llama-server on loopback: records each body, answers non-streaming JSON or SSE.
async function fakeUpstream() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      seen.push({ path: req.url, body });
      if (!body.stream) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url === '/completion') return res.end(JSON.stringify({ content: 'raw out', stop: true, stop_type: 'eos', tokens_evaluated: 3, tokens_predicted: 2 }));
        const message = body.tools ? { role: 'assistant', content: '', tool_calls: [{ id: 'c0', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }] }
          : { role: 'assistant', content: 'hello' };
        return res.end(JSON.stringify({ choices: [{ message, finish_reason: body.tools ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1 } }));
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const ev = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      ev({ choices: [{ delta: { content: 'hel' } }] });
      ev({ choices: [{ delta: { content: 'lo' } }] });
      if (body.tools) {
        ev({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'read_file', arguments: '{"pa' } }] } }] });
        ev({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"b.js"}' } }] } }] });
      }
      ev({ choices: [{ delta: {}, finish_reason: 'length' }] });
      ev({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } });
      res.end('data: [DONE]\n\n');
    });
  });
  const port = await listen(server);
  return { server, port, seen };
}

async function setup() {
  const up = await fakeUpstream();
  const cfg = config(up.port);
  const spawn = fakeSpawn();
  const supervisor = createSupervisor({ config: cfg, spawn });
  const server = createServer({ supervisor, config: cfg });
  const port = await listen(server);
  const url = `http://127.0.0.1:${port}`;
  const post = (p, body) => fetch(url + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const close = () => { server.close(); up.server.close(); };
  return { up, spawn, supervisor, url, post, close };
}

const ndjson = async (res) => (await res.text()).trim().split('\n').map((l) => JSON.parse(l));

test('generate with nothing loaded -> 503, and no spawn', async () => {
  const t = await setup();
  try {
    const res = await t.post('/api/generate', { model: 'alpha:tag', prompt: 'hi', stream: false });
    assert.strictEqual(res.status, 503);
    const j = await res.json();
    assert.strictEqual(j.state, 'idle');
    assert.ok(j.since);
    assert.strictEqual(t.spawn.calls.length, 0);
    assert.strictEqual(t.up.seen.length, 0);
    assert.deepStrictEqual(await (await fetch(`${t.url}/api/ps`)).json(), { models: [] });
  } finally { t.close(); }
});

test('control calls load and unload; wrong-model generate -> 409 without spawn; /api/ps reports the loaded model', async () => {
  const t = await setup();
  try {
    const loadRes = t.post('/supervisor/load', { model: 'alpha:tag' });
    while (t.spawn.calls.length === 0) await tick();
    t.spawn.calls[0].child.stderr.write(READY);
    assert.strictEqual((await (await loadRes).json()).state, 'loaded');
    const wrong = await t.post('/api/generate', { model: 'beta:tag', prompt: 'hi', stream: false });
    assert.strictEqual(wrong.status, 409);
    const wrongChat = await t.post('/api/chat', { model: 'beta:tag', messages: [{ role: 'user', content: 'x' }], stream: false });
    assert.strictEqual(wrongChat.status, 409);
    assert.strictEqual(t.spawn.calls.length, 1);
    const conflict = await t.post('/supervisor/load', { model: 'beta:tag' });
    assert.strictEqual(conflict.status, 409);
    const ps = await (await fetch(`${t.url}/api/ps`)).json();
    assert.strictEqual(ps.models.length, 1);
    assert.strictEqual(ps.models[0].name, 'alpha:tag');
    assert.strictEqual(ps.models[0].model, 'alpha:tag');
    assert.strictEqual((await (await fetch(`${t.url}/supervisor/status`)).json()).state, 'loaded');
    const un = await (await t.post('/supervisor/unload', {})).json();
    assert.strictEqual(un.state, 'idle');
    assert.deepStrictEqual((await (await fetch(`${t.url}/api/ps`)).json()).models, []);
  } finally { t.close(); }
});

test('num_ctx and keep_alive never reach llama-server; keep_alive:0 does not unload', async () => {
  const t = await setup();
  try {
    await loaded(t.supervisor, t.spawn);
    const unloadShape = await t.post('/api/generate', { model: 'alpha:tag', keep_alive: 0 });
    assert.strictEqual(unloadShape.status, 200);
    assert.strictEqual(t.supervisor.status().state, 'loaded');
    assert.deepStrictEqual(t.spawn.calls[0].child.killed, []);
    assert.strictEqual(t.up.seen.length, 0, 'no prompt -> nothing sent upstream');

    const g = await (await t.post('/api/generate', { model: 'alpha:tag', prompt: 'hi', stream: false, keep_alive: '8760h', options: { num_ctx: 99999, num_batch: 8, temperature: 0.2, num_predict: 50 } })).json();
    assert.strictEqual(g.response, 'hello');
    assert.strictEqual(g.done, true);
    assert.strictEqual(g.eval_count, 1);
    const c = await (await t.post('/api/chat', { model: 'alpha:tag', messages: [{ role: 'user', content: 'x' }], stream: false, keep_alive: 0, options: { num_ctx: 4 } })).json();
    assert.strictEqual(c.message.content, 'hello');
    const raw = await (await t.post('/api/generate', { model: 'alpha:tag', prompt: 'p', raw: true, stream: false, keep_alive: 0, options: { num_ctx: 4 } })).json();
    assert.strictEqual(raw.response, 'raw out');

    assert.strictEqual(t.up.seen.length, 3);
    for (const { body } of t.up.seen) {
      const text = JSON.stringify(body);
      assert.ok(!text.includes('num_ctx'), text);
      assert.ok(!text.includes('keep_alive'), text);
      assert.ok(!text.includes('num_batch'), text);
    }
    assert.strictEqual(t.up.seen[0].path, '/v1/chat/completions');
    assert.strictEqual(t.up.seen[0].body.temperature, 0.2);
    assert.strictEqual(t.up.seen[0].body.max_tokens, 50);
    assert.strictEqual(t.up.seen[2].path, '/completion');
    assert.strictEqual(t.supervisor.status().state, 'loaded');
    assert.strictEqual(t.spawn.calls.length, 1);
  } finally { t.close(); }
});

test('non-streaming chat maps OpenAI tool_calls to Ollama shape', async () => {
  const t = await setup();
  try {
    await loaded(t.supervisor, t.spawn);
    const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } }];
    const j = await (await t.post('/api/chat', { model: 'alpha:tag', messages: [{ role: 'user', content: 'x' }], tools, stream: false })).json();
    assert.deepStrictEqual(j.message.tool_calls, [{ function: { name: 'read_file', arguments: { path: 'a.js' } } }]);
    assert.deepStrictEqual(t.up.seen[0].body.tools, tools);
  } finally { t.close(); }
});

test('streaming generate and chat re-emit Ollama NDJSON frames', async () => {
  const t = await setup();
  try {
    await loaded(t.supervisor, t.spawn);
    const g = await ndjson(await t.post('/api/generate', { model: 'alpha:tag', prompt: 'hi' }));
    assert.deepStrictEqual(g.filter((f) => !f.done).map((f) => f.response), ['hel', 'lo']);
    const last = g[g.length - 1];
    assert.strictEqual(last.done, true);
    assert.strictEqual(last.done_reason, 'length');
    assert.strictEqual(last.prompt_eval_count, 7);
    assert.strictEqual(last.eval_count, 2);

    const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } }];
    const c = await ndjson(await t.post('/api/chat', { model: 'alpha:tag', messages: [{ role: 'user', content: 'x' }], tools }));
    assert.strictEqual(c.filter((f) => !f.done).map((f) => f.message.content).join(''), 'hello');
    const end = c[c.length - 1];
    assert.strictEqual(end.done, true);
    assert.deepStrictEqual(end.message.tool_calls, [{ function: { name: 'read_file', arguments: { path: 'b.js' } } }]);
  } finally { t.close(); }
});

// ---- no polls --------------------------------------------------------------------------------------------------------------------------------------

test('the supervisor sources contain no timer or sleep loop', () => {
  for (const f of ['llama-supervisor.js', 'llama-supervisor-server.js', 'llama-supervisor-config.js', 'llama-spec.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8');
    assert.ok(!/setInterval|setTimeout|while ?\(true\)/.test(src), f);
  }
});
