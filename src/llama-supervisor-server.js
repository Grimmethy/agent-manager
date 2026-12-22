'use strict';

// llama-supervisor-server (feature lean-local-model-server, FF-3): the Ollama-shaped HTTP endpoint in front of one supervised llama-server, so the
// pipeline's local client (src/local-client.js /api/generate, src/local-tool-client.js /api/chat, the /api/ps residency readers) can later point
// OLLAMA_URL here and change as little as possible.
//
// Loads and unloads happen ONLY through POST /supervisor/load and POST /supervisor/unload. A generation request never loads, unloads or reloads:
//   - a request for a model other than the loaded one gets 409; with nothing loaded it gets 503 (state, since, reason);
//   - options.num_ctx, keep_alive and every other load-time field are dropped (context size, GPU layers and cache are fixed by the config);
//   - a request without a prompt or messages (Ollama's load call, and gpu-arbiter.unloadLane's {model, keep_alive: 0}) is answered at once and
//     changes nothing.
// Non-raw /api/generate and /api/chat go to llama-server's /v1/chat/completions so the model's chat template is applied, as Ollama does; raw
// /api/generate goes to /completion. Streaming answers are re-emitted as Ollama NDJSON frames.
//
// Not mapped yet (see the FF-3 section of docs/lean-local-model-server/plan.md): `think`, `images`, `context`, and VRAM in /api/ps (size_vram).

const http = require('http');
const fs = require('fs');

const SAMPLING_KEYS = ['temperature', 'top_p', 'top_k', 'min_p', 'typical_p', 'repeat_penalty', 'repeat_last_n', 'presence_penalty', 'frequency_penalty', 'seed', 'stop'];
const ERROR_STATUS = { unknown_model: 404, conflict: 409, unloaded: 409, failed: 500 };

const baseName = (n) => String(n || '').replace(/:latest$/, '');
const isoNow = () => new Date().toISOString();
const doneReason = (finish) => (finish === 'length' ? 'length' : 'stop');
const usageOf = (u) => (u ? { prompt_eval_count: Number(u.prompt_tokens) || 0, eval_count: Number(u.completion_tokens) || 0 } : {});

// Ollama `options` -> llama-server sampling fields. Only sampling passes; num_ctx, num_batch, num_gpu and the rest are load-time and dropped.
function sampling(options, maxKey) {
  const o = options && typeof options === 'object' ? options : {};
  const out = {};
  for (const k of SAMPLING_KEYS) if (o[k] !== undefined) out[k] = o[k];
  if (Number.isFinite(o.num_predict) && o.num_predict >= 0) out[maxKey] = o.num_predict;
  return out;
}

function responseFormat(format) {
  if (format === 'json') return { response_format: { type: 'json_object' } };
  if (format && typeof format === 'object') return { response_format: { type: 'json_schema', json_schema: { name: 'format', schema: format } } };
  return {};
}

function parseArguments(a) {
  if (typeof a !== 'string') return a || {};
  try { return JSON.parse(a); } catch (_) { return a; }
}

// Ollama chat messages -> OpenAI-style messages (tool-call arguments are an object in Ollama, a JSON string in OpenAI). Images are not carried.
function openAiMessages(messages) {
  return messages.map((m) => {
    const out = { role: m.role, content: m.content == null ? '' : m.content };
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
      out.tool_calls = m.tool_calls.map((tc, i) => {
        const f = tc.function || {};
        return { id: tc.id || `call_${i}`, type: 'function', function: { name: f.name, arguments: typeof f.arguments === 'string' ? f.arguments : JSON.stringify(f.arguments || {}) } };
      });
    }
    if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
    if (m.tool_name) out.name = m.tool_name;
    return out;
  });
}

// OpenAI-style tool calls -> Ollama's { function: { name, arguments: object } }
function ollamaToolCalls(list) {
  return (Array.isArray(list) ? list : []).filter((tc) => tc && tc.function && tc.function.name)
    .map((tc) => ({ function: { name: tc.function.name, arguments: parseArguments(tc.function.arguments) } }));
}

function sendJson(res, status, obj) {
  const text = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

function readAll(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (d) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

async function readJson(req) {
  const text = await readAll(req);
  if (!text.trim()) return {};
  try { return JSON.parse(text); } catch (e) {
    const err = new Error(`request body is not valid JSON (${e.message})`);
    err.status = 400;
    throw err;
  }
}

// Server-sent events from llama-server -> onEvent(object) per `data:` line, then onEnd(error or null) exactly once.
function readSse(upRes, onEvent, onEnd) {
  let buf = '';
  let ended = false;
  const finish = (err) => { if (!ended) { ended = true; onEnd(err || null); } };
  const handle = (line) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let ev;
    try { ev = JSON.parse(data); } catch (_) { return; }
    onEvent(ev);
  };
  upRes.setEncoding('utf8');
  upRes.on('data', (d) => {
    buf += d;
    let i = buf.indexOf('\n');
    while (i >= 0) {
      handle(buf.slice(0, i).trim());
      buf = buf.slice(i + 1);
      i = buf.indexOf('\n');
    }
  });
  upRes.on('end', () => { if (buf.trim()) handle(buf.trim()); finish(null); });
  upRes.on('aborted', () => finish(new Error('llama-server closed the stream early')));
  upRes.on('error', (e) => finish(e));
}

function createServer({ supervisor, config }) {
  if (!supervisor || !config) throw new Error('createServer needs { supervisor, config }');

  function upstream(path, body) {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify(body);
      const rq = http.request({
        host: '127.0.0.1', port: config.upstreamPort, path, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      }, resolve);
      rq.on('error', (e) => { const err = new Error(`llama-server unreachable on loopback port ${config.upstreamPort} (${e.code || e.message})`); err.status = 502; reject(err); });
      rq.end(payload);
    });
  }

  // /api/ps: the loaded model, or nothing. size is the blob's size on disk; VRAM is not reported yet.
  function residentModels() {
    const s = supervisor.status();
    if (s.state !== 'loaded') return [];
    const m = config.models[s.model] || {};
    let size = 0;
    try { size = fs.statSync(m.blobPath).size; } catch (_) { /* blob unreadable: size stays 0 */ }
    return [{ name: s.model, model: s.model, size, details: { format: 'gguf' }, context_length: m.ctxSize, loaded_since: s.since }];
  }

  // A generation request may only use the loaded model. It never causes a load.
  function gate(res, body) {
    if (!body || typeof body.model !== 'string' || !body.model) { sendJson(res, 400, { error: 'model is required' }); return false; }
    const s = supervisor.status();
    const detail = { state: s.state, model: s.model, since: s.since, reason: s.reason };
    if (s.state === 'loaded' && baseName(s.model) !== baseName(body.model)) {
      sendJson(res, 409, { error: `model "${body.model}" is not loaded (${s.model} is); models load only on POST /supervisor/load`, ...detail });
      return false;
    }
    if (s.state !== 'loaded') {
      sendJson(res, 503, { error: `no model is loaded (supervisor is ${s.state}); models load only on POST /supervisor/load`, ...detail });
      return false;
    }
    return true;
  }

  async function relayJson(res, upRes, map) {
    const text = await readAll(upRes);
    if (upRes.statusCode < 200 || upRes.statusCode >= 300) return sendJson(res, 502, { error: `llama-server answered ${upRes.statusCode}: ${text.slice(0, 500)}` });
    let j;
    try { j = JSON.parse(text); } catch (e) { return sendJson(res, 502, { error: `llama-server answered unreadable JSON (${e.message})` }); }
    return sendJson(res, 200, map(j));
  }

  async function relayStream(res, upRes, { onEvent, final }) {
    if (upRes.statusCode < 200 || upRes.statusCode >= 300) {
      const text = await readAll(upRes);
      return sendJson(res, 502, { error: `llama-server answered ${upRes.statusCode}: ${text.slice(0, 500)}` });
    }
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    return new Promise((resolve) => {
      readSse(upRes, (ev) => { for (const frame of onEvent(ev)) res.write(`${JSON.stringify(frame)}\n`); }, (err) => {
        res.write(`${JSON.stringify(err ? { error: err.message } : final())}\n`);
        res.end();
        resolve();
      });
    });
  }

  async function generate(res, body) {
    if (!gate(res, body)) return undefined;
    const model = body.model;
    const createdAt = isoNow();
    // No prompt: Ollama's load call or gpu-arbiter.unloadLane's {keep_alive: 0}. Answered at once; nothing loads, unloads or reloads.
    if (typeof body.prompt !== 'string' || !body.prompt) return sendJson(res, 200, { model, created_at: createdAt, response: '', done: true, done_reason: 'load' });
    const stream = body.stream !== false;
    const raw = body.raw === true;
    let path;
    let up;
    if (raw) {
      path = '/completion';
      up = { prompt: body.prompt, stream, ...sampling(body.options, 'n_predict') };
      if (body.format) up.json_schema = body.format === 'json' ? {} : body.format;
    } else {
      path = '/v1/chat/completions';
      const messages = [...(body.system ? [{ role: 'system', content: String(body.system) }] : []), { role: 'user', content: body.prompt }];
      up = { messages, stream, ...sampling(body.options, 'max_tokens'), ...responseFormat(body.format) };
      if (stream) up.stream_options = { include_usage: true };
    }
    const upRes = await upstream(path, up);
    if (!stream) {
      return relayJson(res, upRes, (j) => {
        if (raw) {
          return { model, created_at: createdAt, response: j.content || '', done: true, done_reason: j.stop_type === 'limit' ? 'length' : 'stop',
            prompt_eval_count: Number(j.tokens_evaluated) || 0, eval_count: Number(j.tokens_predicted) || 0 };
        }
        const c = (j.choices && j.choices[0]) || {};
        const m = c.message || {};
        const out = { model, created_at: createdAt, response: m.content || '', done: true, done_reason: doneReason(c.finish_reason), ...usageOf(j.usage) };
        if (m.reasoning_content) out.thinking = m.reasoning_content;
        return out;
      });
    }
    let reason = 'stop';
    let usage = {};
    return relayStream(res, upRes, {
      onEvent: (ev) => {
        let text = '';
        if (raw) {
          text = ev.content || '';
          if (ev.stop) {
            reason = ev.stop_type === 'limit' ? 'length' : 'stop';
            usage = { prompt_eval_count: Number(ev.tokens_evaluated) || 0, eval_count: Number(ev.tokens_predicted) || 0 };
          }
        } else {
          const c = (ev.choices && ev.choices[0]) || {};
          text = (c.delta && c.delta.content) || '';
          if (c.finish_reason) reason = doneReason(c.finish_reason);
          if (ev.usage) usage = usageOf(ev.usage);
        }
        return text ? [{ model, created_at: isoNow(), response: text, done: false }] : [];
      },
      final: () => ({ model, created_at: isoNow(), response: '', done: true, done_reason: reason, ...usage }),
    });
  }

  async function chat(res, body) {
    if (!gate(res, body)) return undefined;
    const model = body.model;
    const createdAt = isoNow();
    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (!messages.length) return sendJson(res, 200, { model, created_at: createdAt, message: { role: 'assistant', content: '' }, done: true, done_reason: 'load' });
    const stream = body.stream !== false;
    const up = { messages: openAiMessages(messages), stream, ...sampling(body.options, 'max_tokens'), ...responseFormat(body.format) };
    if (Array.isArray(body.tools) && body.tools.length) up.tools = body.tools;
    if (stream) up.stream_options = { include_usage: true };
    const upRes = await upstream('/v1/chat/completions', up);
    if (!stream) {
      return relayJson(res, upRes, (j) => {
        const c = (j.choices && j.choices[0]) || {};
        const m = c.message || {};
        const message = { role: 'assistant', content: m.content || '' };
        if (m.reasoning_content) message.thinking = m.reasoning_content;
        const calls = ollamaToolCalls(m.tool_calls);
        if (calls.length) message.tool_calls = calls;
        return { model, created_at: createdAt, message, done: true, done_reason: doneReason(c.finish_reason), ...usageOf(j.usage) };
      });
    }
    const calls = [];
    let reason = 'stop';
    let usage = {};
    return relayStream(res, upRes, {
      onEvent: (ev) => {
        const c = (ev.choices && ev.choices[0]) || {};
        const delta = c.delta || {};
        const frames = [];
        if (delta.content) frames.push({ model, created_at: isoNow(), message: { role: 'assistant', content: delta.content }, done: false });
        if (delta.reasoning_content) frames.push({ model, created_at: isoNow(), message: { role: 'assistant', content: '', thinking: delta.reasoning_content }, done: false });
        for (const tc of delta.tool_calls || []) {
          const i = Number.isInteger(tc.index) ? tc.index : calls.length;
          if (!calls[i]) calls[i] = { name: '', arguments: '' };
          if (tc.function && tc.function.name) calls[i].name += tc.function.name;
          if (tc.function && typeof tc.function.arguments === 'string') calls[i].arguments += tc.function.arguments;
        }
        if (c.finish_reason) reason = doneReason(c.finish_reason);
        if (ev.usage) usage = usageOf(ev.usage);
        return frames;
      },
      final: () => {
        const message = { role: 'assistant', content: '' };
        const toolCalls = ollamaToolCalls(calls.filter(Boolean).map((f) => ({ function: f })));
        if (toolCalls.length) message.tool_calls = toolCalls;
        return { model, created_at: isoNow(), message, done: true, done_reason: reason, ...usage };
      },
    });
  }

  async function control(res, fn) {
    try {
      return sendJson(res, 200, await fn());
    } catch (e) {
      return sendJson(res, ERROR_STATUS[e.code] || 500, { error: e.message, code: e.code || 'error', status: supervisor.status() });
    }
  }

  async function handle(req, res) {
    const route = `${req.method} ${new URL(req.url, 'http://supervisor').pathname}`;
    try {
      switch (route) {
        case 'GET /api/ps': return sendJson(res, 200, { models: residentModels() });
        case 'GET /api/tags': return sendJson(res, 200, { models: Object.keys(config.models).map((name) => ({ name, model: name })) });
        case 'GET /supervisor/status': return sendJson(res, 200, supervisor.status());
        case 'POST /supervisor/unload': return control(res, () => supervisor.unload());
        case 'POST /supervisor/load': {
          const body = await readJson(req);
          if (typeof body.model !== 'string' || !body.model) return sendJson(res, 400, { error: 'model is required' });
          return control(res, () => supervisor.load(body.model));
        }
        case 'POST /api/generate': return generate(res, await readJson(req));
        case 'POST /api/chat': return chat(res, await readJson(req));
        default: return sendJson(res, 404, { error: `no route ${route}` });
      }
    } catch (e) {
      if (!res.headersSent) return sendJson(res, e.status || 500, { error: e.message });
      res.write(`${JSON.stringify({ error: e.message })}\n`);
      res.end();
      return undefined;
    }
  }

  return http.createServer((req, res) => { handle(req, res); });
}

module.exports = { createServer, sampling, openAiMessages, ollamaToolCalls };
