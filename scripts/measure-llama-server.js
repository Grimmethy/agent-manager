#!/usr/bin/env node
'use strict';

// measure-llama-server: compare Ollama with a hand-started llama-server on one local model, from an HDD store and an SSD store, and write the table into
// docs/lean-local-model-server/plan.md (feature lean-local-model-server, FF-1). OPERATOR ONLY: it unloads the live model for the whole run. It refuses to
// measure without --unload-window and without a terminal, so no lane, hook or background job can start it. How to run it: the "Running the measurement"
// section of that plan.md.
//
// Nothing here runs on a timer. It moves on when a server logs that it listens, a child exits, a reply arrives or the operator presses Enter.
// The live Ollama service is never reconfigured: each Ollama run uses a private `ollama serve` on a free loopback port, pointed at the store under test.

const fs = require('fs');
const path = require('path');
const { parseArgs } = require('util');

const PLAN_PATH = path.join(__dirname, '..', 'docs', 'lean-local-model-server', 'plan.md');
const START = '<!-- ff1:start -->';
const END = '<!-- ff1:end -->';
const NOT_MEASURED = 'not measured';
const MEDIA = ['hdd', 'ssd'];
const ENGINES = ['ollama', 'llama-server'];
const COLUMNS = [
  ['cold', 'Cold load, s'],
  ['server', 'Server-reported load, s'],
  ['tps', 'Tokens/s'],
  ['vram', 'VRAM, MiB'],
  ['memory', 'Resident memory, MiB (anon / file)'],
  ['reload', 'Reload after Forge window, s (blob still cached)'],
  ['tools', 'Tool-call output'],
];
const REQUIRED = ['model', 'label', 'lane', 'instances-dir', 'ssd-models', 'hdd-models', 'ollama-bin', 'llama-server-bin', 'state'];
const REQUIRED_RESTORE = ['lane', 'instances-dir', 'state'];
const USAGE = 'usage: node scripts/measure-llama-server.js --model <name> --label <text> --lane <lane id> --instances-dir <dir> --ssd-models <dir> --hdd-models <dir>\n'
  + '         --ollama-bin <file> --llama-server-bin <file> --state <file> [--gpu <index>] --unload-window [-- <extra llama-server flags>]\n'
  + '       node scripts/measure-llama-server.js --restore --lane <lane id> --instances-dir <dir> --state <file>';

// The run cannot go on (the live model would not unload, or the GPU lock was not granted). Any other error fails one table row only.
class FatalError extends Error {}

// ---- arguments and stores -------------------------------------------------------------------------------------------------------------------------

function parseCli(argv) {
  const cut = argv.indexOf('--');
  const own = cut < 0 ? argv : argv.slice(0, cut);
  const options = { 'unload-window': { type: 'boolean' }, restore: { type: 'boolean' }, gpu: { type: 'string' } };
  for (const name of REQUIRED) options[name] = { type: 'string' };
  const { values } = parseArgs({ args: own, options, strict: true });
  const missing = (values.restore ? REQUIRED_RESTORE : REQUIRED).filter((name) => !values[name]);
  if (missing.length) throw new Error(`missing ${missing.map((m) => `--${m}`).join(', ')}`);
  return { ...values, extra: cut < 0 ? [] : argv.slice(cut + 1) };
}

// The weights file a store holds for a model -> { digest, blob }
function resolveBlob(store, model) {
  const { manifestPath } = require('../src/model-check.js');
  const file = manifestPath(store, model);
  if (!file) throw new Error(`"${model}" is not a model name`);
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`${store} has no readable manifest for ${model} (${e.code || e.message})`); }
  const weights = (manifest.layers || []).filter((l) => l.mediaType === 'application/vnd.ollama.image.model');
  if (weights.length !== 1) throw new Error(`${model} has ${weights.length} weight files in ${store}; this script measures a model with exactly one`);
  const digest = weights[0].digest;
  return { digest, blob: path.join(store, 'blobs', digest.replace(':', '-')) };
}

const quote = (s) => (/^[A-Za-z0-9_\/.,:=@%+-]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, `'\\''`)}'`);
const shell = (cmd, args) => [cmd, ...args].map(quote).join(' ');

// dd with count=0 and the nocache flag reads nothing and drops only this file's pages from the page cache; it needs no root.
const evictArgs = (blob) => [`if=${blob}`, 'iflag=nocache', 'count=0'];

const gpuEnv = (gpu) => (gpu === undefined ? {} : { CUDA_VISIBLE_DEVICES: String(gpu) });

function ollamaSpec({ bin, port, store, gpu, ctx }) {
  return {
    cmd: bin, args: ['serve'], port, ready: /Listening on/i,
    env: {
      OLLAMA_HOST: `127.0.0.1:${port}`, OLLAMA_MODELS: store,
      OLLAMA_NOPRUNE: '1',                    // never delete blobs from a store another Ollama shares
      OLLAMA_CONTEXT_LENGTH: String(ctx),     // the tool-call requests carry no context size; a different one would reload the model
      OLLAMA_LOAD_TIMEOUT: '30m',             // an HDD load is slow, not stuck
      ...gpuEnv(gpu),
    },
  };
}

function llamaSpec({ bin, port, blob, gpu, ctx, batch, extra }) {
  return {
    cmd: bin, port,
    // Not just "server is listening": llama-server also logs "HTTP server is listening, hostname ..." BEFORE it loads the model.
    ready: /server is listening on /i,
    args: ['-m', blob, '--host', '127.0.0.1', '--port', String(port), '--ctx-size', String(ctx), '--parallel', '1',
      ...(batch ? ['--batch-size', String(batch), '--ubatch-size', String(batch)] : []), '--jinja', ...extra],
    env: gpuEnv(gpu),
  };
}

// Resolves `ready` on the log line, rejects it when the child ends first. `exited` always resolves.
function startServer(spec, { spawn, now }) {
  const t0 = now();
  const child = spawn(spec.cmd, spec.args, { env: { ...process.env, ...spec.env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const server = { child, t0, port: spec.port, url: `http://127.0.0.1:${spec.port}`, offload: null };
  let gone;
  server.exited = new Promise((resolve) => { gone = resolve; });
  server.ready = new Promise((resolve, reject) => {
    let tail = '';
    const onData = (d) => {
      tail = (tail + d).slice(-8192);
      const layers = /offloaded (\d+\/\d+) layers to GPU/i.exec(tail);
      if (layers) server.offload = layers[1];
      if (spec.ready.test(tail)) resolve({ readyMs: now() - t0 });
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => { gone(); reject(e); });
    child.on('exit', (code, signal) => {
      gone();
      reject(new Error(`server ended (${signal || `exit ${code}`}): ${tail.trim().split('\n').pop()}`));
    });
  });
  return server;
}

// ---- tool calls ------------------------------------------------------------------------------------------------------------------------------------

const tool = (name, description, properties) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required: Object.keys(properties) } } });
const TOOL_FIXTURES = [
  {
    name: 'flat',
    tools: [tool('read_file', 'Read a window of lines from a file.', { path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' } })],
    messages: [{ role: 'user', content: 'Call read_file for the path src/example.js with offset 10 and limit 20.' }],
  },
  {
    name: 'nested',
    tools: [tool('create_task', 'Create a task.', {
      title: { type: 'string' },
      owner: { type: 'object', properties: { team: { type: 'string' }, level: { type: 'integer' } }, required: ['team', 'level'] },
      files: { type: 'array', items: { type: 'string' } },
    })],
    messages: [{ role: 'user', content: 'Call create_task with the title "Fix parser", the owner team "core" at level 2, and the files "a.js" and "b.js".' }],
  },
];

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}

// A chat reply -> { calls: [{name, args}] } or { error: why there is no usable call }
function toolOutcome(reply) {
  const message = reply && reply.choices && reply.choices[0] && reply.choices[0].message;
  const raw = (message && message.tool_calls) || [];
  if (!raw.length) return { error: /<tool_call>|<function=|"arguments"\s*:/.test(String((message && message.content) || '')) ? 'call left in plain text' : 'no tool call' };
  try {
    return { calls: raw.map(({ function: f }) => ({ name: f.name, args: sortKeys(typeof f.arguments === 'string' ? JSON.parse(f.arguments) : f.arguments) })) };
  } catch { return { error: 'invalid JSON arguments' }; }
}

function firstDifference(a, b) {
  if (a.length !== b.length) return 'number of calls';
  for (let i = 0; i < a.length; i++) {
    if (a[i].name !== b[i].name) return 'name';
    const x = a[i].args || {}; const y = b[i].args || {};
    for (const key of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) if (JSON.stringify(x[key]) !== JSON.stringify(y[key])) return key;
  }
  return null;
}

// Both arguments: { <fixture name>: toolOutcome }. -> the table cell for the llama-server row
function compareTools(baseline, got) {
  if (!baseline) return 'no Ollama baseline';
  const diffs = [];
  for (const { name } of TOOL_FIXTURES) {
    const a = baseline[name]; const b = got[name];
    if (b.error) diffs.push(`${name}: ${b.error}${a.error ? ` (Ollama: ${a.error})` : ''}`);
    else if (a.error) diffs.push(`${name}: Ollama gave ${a.error}`);
    else { const field = firstDifference(a.calls, b.calls); if (field) diffs.push(`${name}.${field}`); }
  }
  return diffs.length ? `differs: ${diffs.join('; ')}` : 'match';
}

function baselineCell(got) {
  const bad = TOOL_FIXTURES.filter(({ name }) => got[name].error).map(({ name }) => `${name}: ${got[name].error}`);
  return bad.length ? `baseline (${bad.join('; ')})` : 'baseline';
}

// ---- the table -------------------------------------------------------------------------------------------------------------------------------------

// plan.md is committed: no paths, no line breaks, no table separators, nothing long.
function clean(text, max = 160) {
  const s = String(text).replace(/(^|[\s"'=(:,])\/[^\s"'|),]+/g, '$1<path>').replace(/\s+/g, ' ').replace(/\|/g, '/').trim();
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

const seconds = (ms) => (Number.isFinite(ms) ? (ms / 1000).toFixed(1) : 'not reported');

// rows: { 'hdd/ollama': { <column>: cell, error? } }. A failed row shows its error in the first cell it did not reach.
function renderTable(rows = {}, notes = []) {
  const lines = [`| Engine | Store | ${COLUMNS.map(([, title]) => title).join(' | ')} |`, `|---|---|${COLUMNS.map(() => '---|').join('')}`];
  for (const medium of MEDIA) {
    for (const engine of ENGINES) {
      const row = rows[`${medium}/${engine}`] || {};
      let error = row.error;
      const cells = COLUMNS.map(([key]) => {
        if (row[key] !== undefined) return clean(row[key]);
        if (!error) return NOT_MEASURED;
        const cell = `failed: ${clean(error)}`;
        error = null;
        return cell;
      });
      lines.push(`| ${engine === 'ollama' ? 'Ollama' : engine} | ${medium.toUpperCase()} | ${cells.join(' | ')} |`);
    }
  }
  if (notes.length) lines.push('', ...notes.map((n) => `- ${clean(n, 400)}`));
  return lines.join('\n');
}

function writeTable(planText, tableMd) {
  const i = planText.indexOf(START); const j = planText.indexOf(END);
  if (i < 0 || j < i) throw new Error('ff1 markers missing in plan.md');
  return `${planText.slice(0, i + START.length)}\n${tableMd}\n${planText.slice(j)}`;
}

function writePlanFile(file, tableMd) {
  const next = writeTable(fs.readFileSync(file, 'utf8'), tableMd);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, next);
  fs.renameSync(tmp, file);
}

// ---- /proc -----------------------------------------------------------------------------------------------------------------------------------------

// [[pid, ppid]] -> root and every descendant of root
function descendants(root, pairs) {
  const out = [root];
  for (let i = 0; i < out.length; i++) for (const [pid, ppid] of pairs) if (ppid === out[i] && !out.includes(pid)) out.push(pid);
  return out;
}

function parseRss(text) {
  const kb = (key) => { const m = new RegExp(`^${key}:\\s+(\\d+)\\s*kB`, 'm').exec(text); return m ? Number(m[1]) : 0; };
  return { anonKb: kb('RssAnon'), fileKb: kb('RssFile') };
}

// nvidia-smi "pid, MiB" lines -> MiB used by these pids, or null when none is listed
function sumVram(csv, pids) {
  const mine = csv.trim().split('\n').map((l) => l.split(',').map(Number)).filter(([pid, mib]) => pids.includes(pid) && Number.isFinite(mib));
  return mine.length ? mine.reduce((t, [, mib]) => t + mib, 0) : null;
}

// Returns when every given pid has ended. pidfd + select is an event wait and works on processes that are not our children (the live Ollama's runner).
const WAIT_GONE_PY = `import os, select, sys
for pid in sys.argv[1:]:
    try:
        fd = os.pidfd_open(int(pid))
    except ProcessLookupError:
        continue
    select.select([fd], [], [])
`;

// Prints how many bytes of a file are in the page cache (mincore). The kernel reports every page as cached to a user who neither owns nor may write the
// file, so a run as the wrong user reads "still cached", never a false "cold".
const CACHED_PY = `import ctypes, mmap, os, sys
libc = ctypes.CDLL(None, use_errno=True)
libc.mmap.restype = ctypes.c_void_p
libc.mmap.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_long]
libc.mincore.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_char_p]
fd = os.open(sys.argv[1], os.O_RDONLY)
size = os.fstat(fd).st_size
addr = libc.mmap(None, size, mmap.PROT_READ, mmap.MAP_SHARED, fd, 0)
if addr in (None, ctypes.c_void_p(-1).value):
    sys.exit('mmap failed: ' + os.strerror(ctypes.get_errno()))
vec = ctypes.create_string_buffer((size + mmap.PAGESIZE - 1) // mmap.PAGESIZE)
if libc.mincore(addr, size, vec):
    sys.exit('mincore failed: ' + os.strerror(ctypes.get_errno()))
print(min(size, sum(b & 1 for b in vec.raw) * mmap.PAGESIZE))
`;

// ---- checks before anything is touched -------------------------------------------------------------------------------------------------------------

// The lane as unloadLane needs it. The host's own lane has an empty env ("use this machine's Ollama"), so its endpoint is filled in here.
function liveLane(id, d) {
  const lane = d.lanes().find((l) => l.id === id);
  if (!lane) throw new Error(`no lane "${id}" (known: ${d.lanes().map((l) => l.id).join(', ')})`);
  const url = (lane.env && lane.env.OLLAMA_URL) || d.defaultUrl;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error(`lane ${id} runs on another machine; run this script there`);
  const model = d.laneModel(lane);
  if (!model) throw new Error(`the model of lane ${id} is not known here; set LOCAL_MODEL to the live model so it can be unloaded and restored`);
  return { ...lane, env: { ...lane.env, OLLAMA_URL: url }, model, numCtx: lane.numCtx || d.defaultCtx };
}

function preflightProblems(opts, stores, d) {
  const problems = [];
  for (const [medium, want] of [['hdd', 1], ['ssd', 0]]) {
    const dir = opts[`${medium}-models`];
    try {
      const rota = d.rotational(stores[medium].blob);
      if (rota !== want) problems.push(`--${medium}-models ${dir} is on a ${rota === 1 ? 'rotating disk' : 'solid-state disk'}`);
    } catch (e) { problems.push(`cannot tell which disk holds ${dir}: ${e.message}`); }
  }
  for (const name of ['ollama-bin', 'llama-server-bin']) if (!d.executable(opts[name])) problems.push(`--${name} ${opts[name]} is not an executable file`);
  return problems;
}

function restoreCommand(opts) {
  return shell('node', ['scripts/measure-llama-server.js', '--restore', '--lane', opts.lane, '--instances-dir', opts['instances-dir'], '--state', opts.state]);
}

function printCommands(opts, stores, lane, d) {
  d.print('Nothing was changed. With --unload-window this script unloads the live model and, for each store, runs:');
  for (const medium of MEDIA) {
    const { blob } = stores[medium];
    const common = { port: '<port>', gpu: opts.gpu, ctx: lane.numCtx };
    const o = ollamaSpec({ ...common, bin: opts['ollama-bin'], store: opts[`${medium}-models`] });
    const l = llamaSpec({ ...common, bin: opts['llama-server-bin'], blob, batch: lane.numBatch, extra: opts.extra });
    const env = (spec) => Object.entries(spec.env).map(([k, v]) => `${k}=${quote(v)} `).join('');
    d.print(`\n${medium.toUpperCase()} store`);
    d.print(`  evict:        ${shell('dd', evictArgs(blob))}`);
    d.print(`  ollama:       ${env(o)}${shell(o.cmd, o.args)}`);
    d.print(`  llama-server: ${env(l)}${shell(l.cmd, l.args)}`);
  }
}

// ---- the measurement -------------------------------------------------------------------------------------------------------------------------------

async function restoreLive(opts, lane, d) {
  let why;
  try {
    const r = await d.ensureResident({ url: lane.env.OLLAMA_URL, model: lane.model, numCtx: lane.numCtx, instancesDir: opts['instances-dir'] });
    if (r.resident) { d.print(`live model ${lane.model} is loaded again`); return true; }
    why = r.error || r.skipped;
  } catch (e) { why = e.message; }
  d.print(`RESTORE FAILED: ${lane.model} is not loaded (${why}). Run: ${restoreCommand(opts)}`);
  return false;
}

async function measure(opts, stores, lane, d) {
  const rows = {};
  const digest = stores.hdd.digest;
  const notes = [`Run ${d.date()}, ${opts.label}, model ${opts.model}, blob ${digest.replace('sha256:', '').slice(0, 12)}.`];
  if (opts.extra.length) notes.push(`Extra llama-server flags: ${opts.extra.join(' ')}`);
  const note = (text) => { if (!notes.includes(text)) notes.push(text); };
  const servers = new Set();
  const liveUrl = lane.env.OLLAMA_URL;

  let aborted = null;
  let abort;
  const abortion = new Promise((_, reject) => { abort = reject; });
  abortion.catch(() => {});
  const guard = (p) => Promise.race([p, abortion]);
  const unhook = d.onSignal((signal) => {
    if (!aborted) d.print(`${signal}: stopping the servers, then restoring the live model`);
    aborted = aborted || new Error(`stopped by ${signal}`);
    for (const s of servers) if (s.child.pid) for (const pid of d.treePids(s.child.pid)) d.kill(pid, 'SIGKILL');
    abort(aborted);
  });

  const saveState = () => d.writeState(opts.state, { children: [...servers].filter((s) => s.child.pid).map((s) => ({ pid: s.child.pid, port: s.port })) });
  function start(spec) {
    const server = startServer(spec, d);
    servers.add(server);
    server.ready.catch(() => {});
    saveState();
    return server;
  }
  async function stop(server) {
    const tree = server.child.pid ? d.treePids(server.child.pid) : [];
    server.child.kill('SIGTERM');
    await server.exited;
    await d.waitGone(tree.filter((pid) => pid !== server.child.pid));   // Ollama's runner can outlive `ollama serve` for a moment
    servers.delete(server);
    saveState();
  }
  const stopAll = async () => { for (const s of [...servers]) await stop(s); };

  // Servers are stopped BEFORE the lock is given back, also after an error.
  async function lease(fn) {
    let entered = false;
    const held = async () => {
      entered = true;
      try { return await guard(fn()); } catch (e) { await stopAll(); throw e; }
    };
    try {
      return await d.withGpu(opts['instances-dir'], { cls: 'interactive', model: opts.model, lockKey: d.lockKey(liveUrl), phase: 'measure-llama-server' }, held);
    } catch (e) {
      if (!entered) throw new FatalError(`GPU lock not granted: ${e.message}`);
      throw e;
    }
  }

  async function unload(target) {
    if (!(await d.unloadLane(target.id, { lanes: [target], log: d.print }))) throw new FatalError(`could not unload ${target.model} (${target.id})`);
  }
  async function unloadLive() {
    const runners = d.runnerPids(lane.model);
    await unload(lane);
    await d.waitGone(runners);
    const others = ((await d.readPs(liveUrl)) || []).map((m) => m.name || m.model).filter((n) => n !== lane.model);
    if (others.length) note(`Also loaded in the live Ollama during the run: ${others.join(', ')}`);
  }
  async function noteIfLiveCameBack(name) {
    if (((await d.readPs(liveUrl)) || []).some((m) => (m.name || m.model) === lane.model)) note(`The live model was loaded again during ${name}: do not trust that row.`);
  }

  async function askTools(server, engine) {
    const got = {};
    for (const f of TOOL_FIXTURES) {
      try {
        got[f.name] = toolOutcome(await d.post(`${server.url}/v1/chat/completions`, {
          model: opts.model, messages: f.messages, tools: f.tools, temperature: 0, stream: false, ...noThinking(engine),
        }, d.timeoutMs));
      } catch (e) { got[f.name] = { error: `request failed: ${e.message}` }; }
    }
    return got;
  }

  const baselines = {};
  const contexts = {};

  async function runOne(medium, engine) {
    const name = `${medium.toUpperCase()} ${engine}`;
    const row = {};
    rows[`${medium}/${engine}`] = row;
    const { blob } = stores[medium];
    const ollama = engine === 'ollama';
    const ctx = ollama ? lane.numCtx : contexts[medium] || lane.numCtx;
    let server = null;

    // -> { ms, serverMs, tps }. Ollama is a running server that gets a load request; llama-server loads as it starts, so its clock starts at the spawn.
    async function load() {
      if (ollama) {
        if (!server) {
          server = start(ollamaSpec({ bin: opts['ollama-bin'], port: await d.freePort(), store: opts[`${medium}-models`], gpu: opts.gpu, ctx }));
          await server.ready;
        }
        const t0 = d.now();
        const r = await d.probe({ url: server.url, model: opts.model, numCtx: ctx, numBatch: lane.numBatch, timeoutMs: d.timeoutMs });
        if (!r.ok) throw new Error(r.error);
        return { ms: d.now() - t0, serverMs: r.loadMs, tps: r.tps };
      }
      server = start(llamaSpec({ bin: opts['llama-server-bin'], port: await d.freePort(), blob, gpu: opts.gpu, ctx, batch: lane.numBatch, extra: opts.extra }));
      const { readyMs } = await server.ready;
      const r = await d.post(`${server.url}/v1/chat/completions`, {
        model: opts.model, messages: [{ role: 'user', content: d.prompt }], max_tokens: 48, temperature: 0, stream: false, ...noThinking(engine),
      }, d.timeoutMs);
      return { ms: d.now() - server.t0, serverMs: readyMs, tps: r.timings && r.timings.predicted_per_second };
    }

    try {
      await lease(async () => {
        await unloadLive();
        await d.evict(blob);
        const left = await d.cachedBytes(blob);
        if (left > 0) throw new Error(`blob still cached (${Math.round(left / 1048576)} MiB): run as the owner of the blob and close other programs that use it`);
        const cold = await load();
        row.cold = seconds(cold.ms);
        row.server = seconds(cold.serverMs);
        row.tps = Number.isFinite(cold.tps) ? cold.tps.toFixed(1) : 'not reported';
        const pids = d.treePids(server.child.pid);
        const vram = d.vramMiB(pids);
        row.vram = vram === null ? 'not reported' : String(vram);
        const rss = d.memory(pids);
        row.memory = `${Math.round(rss.anonKb / 1024)} / ${Math.round(rss.fileKb / 1024)}`;
        if (ollama) {
          const loaded = ((await d.readPs(server.url)) || []).find((m) => (m.name || m.model) === opts.model);
          contexts[medium] = (loaded && loaded.context_length) || ctx;
        }
        note(`${name}: context ${ollama ? contexts[medium] : ctx}, layers on the GPU ${server.offload || 'not reported'}`);
        const got = await askTools(server, engine);
        if (ollama) baselines[medium] = got;
        row.tools = ollama ? baselineCell(got) : compareTools(baselines[medium], got);
        await noteIfLiveCameBack(name);
        if (ollama) {
          const runner = d.treePids(server.child.pid).filter((pid) => pid !== server.child.pid);
          await unload({ id: 'private-ollama', env: { OLLAMA_URL: server.url }, model: opts.model });
          await d.waitGone(runner);
        } else await stop(server);
      });
      // The lock is free here on purpose: Forge mode and the dashboard kill lower-class lock holders, and the image run needs the GPU.
      await guard(d.ask(`${name}: turn Forge mode on, generate one image, turn Forge mode off, then press Enter. `));
      await lease(async () => {
        await unloadLive();
        const cached = Math.round((100 * (await d.cachedBytes(blob))) / d.fileSize(blob));
        const again = await load();                                     // no eviction: what the image run left in the cache is part of the result
        row.reload = `${seconds(again.ms)} (${cached}%)`;
        await noteIfLiveCameBack(`the reload of ${name}`);
        await stopAll();
      });
    } catch (e) {
      row.error = e.message;
      if (aborted || e instanceof FatalError) throw aborted || e;
      d.print(`${name} failed: ${e.message}`);
    } finally {
      await stopAll();
      d.writePlan(renderTable(rows, notes));
    }
  }

  let ok = true;
  try {
    for (const medium of MEDIA) for (const engine of ENGINES) await runOne(medium, engine);
  } catch (e) {
    ok = false;
    d.print(`stopped: ${e.message}`);
  } finally {
    try { await stopAll(); } catch (e) { ok = false; d.print(`could not stop a server: ${e.message}`); }
    if (!(await restoreLive(opts, lane, d))) ok = false;
    unhook();
  }
  d.print(`\n${renderTable(rows, notes)}`);
  return ok ? 0 : 1;
}

// The same "answer without thinking" request in each server's own words; the Ollama probe asks for it too.
const noThinking = (engine) => (engine === 'ollama' ? { reasoning_effort: 'none' } : { chat_template_kwargs: { enable_thinking: false } });

// After a SIGKILLed run: stop what that run left behind, only where the pid still is that server, then load the live model.
async function restoreFromState(opts, lane, d) {
  for (const { pid, port } of (d.readState(opts.state).children || [])) {
    if (!d.servesPort(pid, port)) continue;
    const tree = d.treePids(pid);
    for (const p of tree) d.kill(p, 'SIGTERM');
    await d.waitGone(tree);
    d.print(`stopped leftover server ${pid}`);
  }
  if (!(await restoreLive(opts, lane, d))) return 1;
  d.writeState(opts.state, { children: [] });
  return 0;
}

// -> exit code: 0 done, 1 stopped or not restored, 2 refused (nothing was changed)
async function main(argv, d) {
  let opts; let lane; let stores;
  try {
    opts = parseCli(argv);
    lane = liveLane(opts.lane, d);
    if (!opts.restore) stores = { hdd: d.resolveBlob(opts['hdd-models'], opts.model), ssd: d.resolveBlob(opts['ssd-models'], opts.model) };
  } catch (e) { d.print(`${e.message}\n${USAGE}`); return 2; }
  if (opts.restore) return restoreFromState(opts, lane, d);
  if (stores.hdd.digest !== stores.ssd.digest) {
    d.print(`the two stores hold different files for ${opts.model}. Copy one over the other, for example:\n  ${shell('rsync', ['-a', `${opts['ssd-models']}/`, `${opts['hdd-models']}/`])}`);
    return 2;
  }
  const problems = preflightProblems(opts, stores, d);
  if (!opts['unload-window']) {
    printCommands(opts, stores, lane, d);
    for (const p of problems) d.print(`\nwould refuse: ${p}`);
    d.print('\nAnnounce the window, then run the same command with --unload-window.');
    return 2;
  }
  if (!d.isTTY()) problems.unshift('--unload-window needs a terminal: an operator runs this, never a lane or a background job');
  if (problems.length) { for (const p of problems) d.print(`refused: ${p}`); return 2; }
  return measure(opts, stores, lane, d);
}

// ---- real effects ----------------------------------------------------------------------------------------------------------------------------------

function buildRealDeps() {
  if (process.env.NODE_TEST_CONTEXT) throw new Error('measure-llama-server: real effects refused inside a test run (inject them)');
  const { spawn, execFileSync } = require('child_process');
  const net = require('net');
  const readline = require('readline');
  const arbiter = require('../src/gpu-arbiter.js');
  const resident = require('../src/model-resident.js');
  const health = require('../src/lane-health.js');
  const { postJson } = require('../src/ollama-http.js');
  const { modelsDir } = require('../src/model-check.js');
  const { effectiveLaneModel } = require('../src/worker-model-override.js');
  const lanes = require('../src/lanes.js').getLanes();
  // With this set, postJson takes a second GPU ticket under another key for every call, and the wait for it would be counted as load time. This script
  // already holds the endpoint's lock around every measured call.
  delete process.env.AGENT_MANAGER_PIPELINE_DIR;

  const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
  const allPids = () => fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map(Number);
  const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const runAsync = (cmd, args) => new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} failed: ${err.trim().split('\n').pop()}`))));
  });

  return {
    spawn, now: () => performance.now(), date: () => new Date().toISOString().slice(0, 10), print: (m) => console.log(m),
    isTTY: () => !!process.stdin.isTTY,
    lanes: () => lanes, laneModel: (lane) => effectiveLaneModel(lane), defaultUrl: process.env.OLLAMA_URL || 'http://localhost:11434',
    defaultCtx: require('../src/gpu-capacity.js').DEFAULT_PINNED_NUM_CTX,
    lockKey: require('../src/lib/ollama-lock-key.js').ollamaLockKey,
    withGpu: arbiter.withGpu, unloadLane: arbiter.unloadLane,
    ensureResident: resident.ensureResident, readPs: resident.readPs, timeoutMs: resident.WARM_REQUEST_TIMEOUT_MS,
    probe: health.probeEndpoint, prompt: health.PROBE_PROMPT, post: postJson,
    resolveBlob, fileSize: (f) => fs.statSync(f).size,
    executable: (f) => { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; } },
    rotational: (file) => Number(run('lsblk', ['-ndo', 'ROTA', run('findmnt', ['-nvo', 'SOURCE', '-T', file]).trim()]).trim().split('\n')[0]),
    evict: (blob) => runAsync('dd', evictArgs(blob)),
    cachedBytes: async (blob) => Number(await runAsync('python3', ['-c', CACHED_PY, blob])),
    waitGone: (pids) => (pids.length ? runAsync('python3', ['-c', WAIT_GONE_PY, ...pids.map(String)]) : Promise.resolve()),
    treePids: (root) => descendants(root, allPids().map((pid) => { const m = /^PPid:\s+(\d+)/m.exec(read(`/proc/${pid}/status`)); return [pid, m ? Number(m[1]) : -1]; })),
    memory: (pids) => pids.map((pid) => parseRss(read(`/proc/${pid}/status`))).reduce((t, r) => ({ anonKb: t.anonKb + r.anonKb, fileKb: t.fileKb + r.fileKb }), { anonKb: 0, fileKb: 0 }),
    // Per process, not src/gpu-vram.js's whole-card total: the desktop and any other model on the card must not be counted.
    vramMiB: (pids) => { try { return sumVram(run('nvidia-smi', ['--query-compute-apps=pid,used_memory', '--format=csv,noheader,nounits']), pids); } catch { return null; } },
    // The live Ollama's runner names its weights file on its command line. Not found = nothing to wait for; the cache check still catches a blob in use.
    runnerPids: (model) => {
      let file;
      try { file = path.basename(resolveBlob(modelsDir(), model).blob); } catch { return []; }
      return allPids().filter((pid) => pid !== process.pid && read(`/proc/${pid}/cmdline`).includes(file));
    },
    servesPort: (pid, port) => read(`/proc/${pid}/cmdline`).split('\0').includes(String(port)) || read(`/proc/${pid}/environ`).split('\0').includes(`OLLAMA_HOST=127.0.0.1:${port}`),
    kill: (pid, signal) => { try { process.kill(pid, signal); } catch { /* already gone */ } },
    freePort: () => new Promise((resolve, reject) => {
      const s = net.createServer();
      s.on('error', reject);
      s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    }),
    // terminal:false leaves Ctrl-C to the signal handler below
    ask: (text) => new Promise((resolve, reject) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
      let answered = false;
      rl.on('close', () => { if (!answered) reject(new FatalError('the terminal was closed')); });
      rl.question(text, () => { answered = true; rl.close(); resolve(); });
    }),
    onSignal: (fn) => {
      const names = ['SIGINT', 'SIGTERM', 'SIGHUP'];
      for (const n of names) process.on(n, fn);
      return () => { for (const n of names) process.off(n, fn); };
    },
    writeState: (file, state) => fs.writeFileSync(file, JSON.stringify(state)),
    readState: (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; } },
    writePlan: (table) => writePlanFile(PLAN_PATH, table),
  };
}

module.exports = {
  main, parseCli, resolveBlob, startServer, ollamaSpec, llamaSpec, evictArgs, toolOutcome, compareTools, renderTable, writeTable, writePlanFile, clean,
  descendants, parseRss, sumVram, buildRealDeps, PLAN_PATH, START, END, WAIT_GONE_PY, CACHED_PY, TOOL_FIXTURES,
};

if (require.main === module) {
  main(process.argv.slice(2), buildRealDeps()).then((code) => process.exit(code), (e) => { console.error(e); process.exit(1); });
}
