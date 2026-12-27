'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// scripts/measure-llama-server.js with every effect stubbed: no model, GPU, lock or live file is touched. Run: node --test scripts/measure-llama-server.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const M = require('./measure-llama-server.js');

const MODEL = 'demo:7b';
const LIVE = 'http://localhost:11434';
const ARGS = ['--model', MODEL, '--label', 'test card', '--lane', 'worker-x', '--instances-dir', '/inst', '--ssd-models', '/ssd', '--hdd-models', '/hdd',
  '--ollama-bin', '/bin/ollama', '--llama-server-bin', '/bin/llama-server', '--state', '/state.json'];
const RUN = [...ARGS, '--unload-window'];

const reply = (calls) => ({ choices: [{ message: { tool_calls: calls } }], timings: { predicted_per_second: 41.25 } });
const call = (args, name = 'read_file') => ({ function: { name, arguments: args } });

// `over` replaces single effects. events = what happened, in order.
function stubs(over = {}) {
  const events = [];
  const out = [];
  const planFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'measure-')), 'plan.md');
  fs.copyFileSync(M.PLAN_PATH, planFile);
  let clock = 0; let nextPid = 100; let nextPort = 5000;
  const spawned = [];
  const d = {
    events, out, planFile, spawned, signal: null,
    print: (m) => out.push(m), now: () => { clock += 500; return clock; }, date: () => '2026-01-02', isTTY: () => true,
    lanes: () => [{ id: 'worker-x', env: {}, model: 'live:1b', numCtx: null, numBatch: null }], laneModel: (l) => l.model, defaultUrl: LIVE, defaultCtx: 4096,
    lockKey: (u) => `key ${u}`, timeoutMs: 1, prompt: 'count',
    resolveBlob: (store) => ({ digest: 'sha256:0123456789abcdef', blob: `${store}/blobs/sha256-0123456789abcdef` }),
    rotational: (f) => (f.startsWith('/hdd') ? 1 : 0), executable: () => true, fileSize: () => 1000,
    withGpu: async (dir, o, fn) => { assert.equal(o.lockKey, `key ${LIVE}`); events.push('lock'); try { return await fn(); } finally { events.push('release'); } },
    unloadLane: async (id) => { events.push(`unload ${id}`); return true; },
    evict: async (b) => { events.push(`evict ${b.slice(0, 4)}`); }, cachedBytes: async () => { events.push('check cache'); return 0; },
    spawn: (cmd, args, { env }) => {
      const child = new EventEmitter();
      Object.assign(child, { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: nextPid++, kill: () => { events.push(`stop ${path.basename(cmd)}`); setImmediate(() => child.emit('exit', 0, null)); } });
      events.push(`start ${path.basename(cmd)}`);
      spawned.push({ cmd, args, env, child });
      setImmediate(() => child.stderr.emit('data', 'offloaded 33/33 layers to GPU\nListening on 127.0.0.1\nmain: server is listening on http://127.0.0.1\n'));
      return child;
    },
    probe: async () => { events.push('load ollama'); return { ok: true, tps: 40, loadMs: 1500, error: null }; },
    post: async () => reply([call('{"path":"a","limit":2}')]),
    readPs: async (url) => (url === LIVE ? [] : [{ name: MODEL, context_length: 8192 }]),
    ensureResident: async (o) => { events.push(`restore ${o.model}`); return { resident: true }; },
    treePids: (pid) => [pid, pid + 1000], runnerPids: () => [77], waitGone: async () => {}, kill: () => {}, servesPort: () => true,
    memory: () => ({ anonKb: 2048, fileKb: 4096 }), vramMiB: () => 9000, freePort: async () => nextPort++,
    ask: async () => { events.push('forge prompt'); },
    onSignal: (fn) => { d.signal = fn; return () => {}; },
    writeState: (f, s) => { d.state = s; }, readState: () => d.state || {}, writePlan: (t) => M.writePlanFile(planFile, t),
    ...over,
  };
  return d;
}
const said = (d) => d.out.join('\n');
const tableRows = (d) => fs.readFileSync(d.planFile, 'utf8').split('\n').filter((l) => /^\| (Ollama|llama-server) \|/.test(l));

test('without --unload-window: prints the commands, exits 2 and has no effect', async () => {
  const d = stubs();
  const before = fs.readFileSync(d.planFile, 'utf8');
  assert.equal(await M.main(ARGS, d), 2);
  assert.match(said(d), /dd if=\/hdd\/blobs\/sha256-0123456789abcdef iflag=nocache count=0/);
  assert.match(said(d), /dd if=\/ssd\/blobs\/sha256-0123456789abcdef iflag=nocache count=0/);
  assert.match(said(d), /\/bin\/llama-server -m \/hdd\/blobs/);
  assert.deepEqual(d.events, []);
  assert.equal(fs.readFileSync(d.planFile, 'utf8'), before);
});

test('refuses without a terminal, on the wrong disk, on different blobs, on a missing argument and on a remote lane', async () => {
  const cases = [
    [RUN, { isTTY: () => false }, /needs a terminal/],
    [RUN, { rotational: () => 0 }, /--hdd-models \/hdd is on a solid-state disk/],
    [RUN, { rotational: () => 1 }, /--ssd-models \/ssd is on a rotating disk/],
    [RUN, { resolveBlob: (s) => ({ digest: `sha256:${s}`, blob: s }) }, /different files[^]*rsync -a \/ssd\/ \/hdd\//],
    [RUN, { executable: () => false }, /not an executable/],
    [RUN.slice(2), {}, /missing --model/],
    [RUN, { defaultUrl: 'http://10.0.0.9:11434' }, /another machine/],
  ];
  for (const [argv, over, message] of cases) {
    const d = stubs(over);
    assert.equal(await M.main(argv, d), 2, String(message));
    assert.match(said(d), message);
    assert.deepEqual(d.events, []);
  }
});

test('four runs in order: each cold load follows unload, evict and cache check; the lock is free at the Forge prompt; the reload does not evict', async () => {
  const d = stubs();
  assert.equal(await M.main(RUN, d), 0, said(d));
  const run = (medium, engine) => (engine === 'ollama'
    ? ['lock', 'unload worker-x', `evict /${medium}`, 'check cache', 'start ollama', 'load ollama', 'unload private-ollama', 'release', 'forge prompt',
      'lock', 'unload worker-x', 'check cache', 'load ollama', 'stop ollama', 'release']
    : ['lock', 'unload worker-x', `evict /${medium}`, 'check cache', 'start llama-server', 'stop llama-server', 'release', 'forge prompt',
      'lock', 'unload worker-x', 'check cache', 'start llama-server', 'stop llama-server', 'release']);
  assert.deepEqual(d.events, [...run('hdd', 'ollama'), ...run('hdd', 'llama-server'), ...run('ssd', 'ollama'), ...run('ssd', 'llama-server'), 'restore live:1b']);
  assert.deepEqual(d.state, { children: [] });
  for (const s of d.spawned.filter((x) => x.cmd === '/bin/llama-server')) assert.equal(s.args[s.args.indexOf('--ctx-size') + 1], '8192', 'context copied from the Ollama run');
  assert.deepEqual(d.spawned.filter((x) => x.cmd === '/bin/ollama').map((s) => [s.env.OLLAMA_MODELS, s.env.OLLAMA_NOPRUNE]), [['/hdd', '1'], ['/ssd', '1']]);
});

test('the measurements land in plan.md and the text outside the markers stays as it was', async () => {
  const d = stubs();
  const before = fs.readFileSync(d.planFile, 'utf8');
  await M.main([...RUN, '--', '--slot-save-path', '/secret/dir'], d);
  const after = fs.readFileSync(d.planFile, 'utf8');
  const outside = (t) => [t.slice(0, t.indexOf(M.START)), t.slice(t.indexOf(M.END))];
  assert.deepEqual(outside(after), outside(before));
  const rows = tableRows(d);
  assert.equal(rows.length, 4);
  for (const r of rows) assert.doesNotMatch(r, /not measured|failed/);
  assert.match(rows[0], /^\| Ollama \| HDD \| 0\.5 \| 1\.5 \| 40\.0 \| 9000 \| 2 \/ 4 \| 0\.5 \(0%\) \| baseline \|$/);
  assert.match(rows[3], /^\| llama-server \| SSD \| [\d.]+ \| [\d.]+ \| 41\.3 \| 9000 \| 2 \/ 4 \| .* \| match \|$/);
  assert.match(after, /2026-01-02, test card, model demo:7b, blob 0123456789ab\./);
  assert.match(after, /HDD ollama: context 8192, layers on the GPU 33\/33/);
  assert.doesNotMatch(after, /secret/);
});

test('a blob that stays cached or a server that ends early fails its own row only', async () => {
  const cached = stubs({ cachedBytes: async () => 5 * 1048576 });
  assert.equal(await M.main(RUN, cached), 0);
  assert.equal(cached.spawned.length, 0, 'nothing is timed on a warm cache');
  for (const r of tableRows(cached)) assert.match(r, /failed: blob still cached \(5 MiB\)/);
  assert.equal(cached.events.at(-1), 'restore live:1b');

  const d = stubs();
  const spawn = d.spawn;
  d.spawn = (cmd, ...rest) => {
    if (cmd !== '/bin/llama-server') return spawn(cmd, ...rest);
    const child = new EventEmitter();
    Object.assign(child, { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 9, kill() {} });
    setImmediate(() => { child.stderr.emit('data', 'loading\ncannot open /models/x | gguf\n'); child.emit('exit', 1, null); });
    return child;
  };
  assert.equal(await M.main(RUN, d), 0);
  const rows = tableRows(d);
  assert.match(rows[1], /failed: server ended \(exit 1\): cannot open <path> \/ gguf/);
  assert.match(rows[2], /baseline/);
});

test('the live model is restored after a failure in every phase, with the servers stopped first', async () => {
  const boom = async () => { throw new Error('boom'); };
  const second = (fn) => { let n = 0; return (...a) => (++n === 2 ? boom() : fn(...a)); };
  const base = stubs();
  const cases = {
    lock: [{ withGpu: boom }, 1], unload: [{ unloadLane: async () => false }, 1], evict: [{ evict: boom }, 0], check: [{ cachedBytes: boom }, 0],
    load: [{ probe: async () => ({ ok: false, error: 'no' }) }, 0], forge: [{ ask: boom }, 0], reload: [{ probe: second(base.probe) }, 0],
  };
  for (const [phase, [over, code]] of Object.entries(cases)) {
    const d = stubs(over);
    assert.equal(await M.main(RUN, d), code, phase);
    assert.equal(d.events.at(-1), 'restore live:1b', phase);
    const count = (word) => d.events.filter((e) => e.startsWith(word)).length;
    assert.equal(count('start '), count('stop '), phase);
    assert.equal(count('restore'), 1, phase);
  }
});

test('Ctrl-C at the Forge prompt stops the private server, restores and exits 1; a failed restore prints the command', async () => {
  const d = stubs({ ensureResident: async () => ({ resident: false, error: 'down' }) });
  const killed = [];
  d.kill = (pid, s) => killed.push([pid, s]);
  d.ask = () => { setImmediate(() => d.signal('SIGINT')); return new Promise(() => {}); };
  assert.equal(await M.main(RUN, d), 1);
  assert.deepEqual(killed, [[100, 'SIGKILL'], [1100, 'SIGKILL']]);
  assert.equal(d.events.filter((e) => e === 'lock').length, 1, 'no further run starts');
  assert.match(said(d), /RESTORE FAILED.*--restore --lane worker-x --instances-dir \/inst --state \/state\.json/);
});

test('--restore stops only recorded pids that still are that server, then loads the live model', async () => {
  const killed = [];
  const d = stubs({ kill: (pid) => killed.push(pid), servesPort: (pid) => pid === 1 });
  d.state = { children: [{ pid: 1, port: 5 }, { pid: 2, port: 6 }] };
  assert.equal(await M.main(['--restore', '--lane', 'worker-x', '--instances-dir', '/inst', '--state', '/s'], d), 0);
  assert.deepEqual(killed, [1, 1001]);
  assert.deepEqual(d.events, ['restore live:1b']);
  assert.deepEqual(d.state, { children: [] });
});

test('llama-server is ready when it listens after the load, not when its HTTP port opens', () => {
  const { ready } = M.llamaSpec({ bin: 'x', port: 1, blob: 'b', ctx: 1, extra: [] });
  assert.doesNotMatch('main: HTTP server is listening, hostname: 127.0.0.1, port: 1', ready);
  assert.match('main: server is listening on http://127.0.0.1:1 - starting the main loop', ready);
});

test('tool calls match across string and object arguments; a difference names the field or the reason', () => {
  const same = (a) => ({ flat: a, nested: a });
  const base = same(M.toolOutcome(reply([call('{"b":{"y":1,"x":[1,2]},"a":1}')])));
  const against = (r) => M.compareTools(base, same(M.toolOutcome(r)));
  assert.equal(against(reply([call({ a: 1, b: { x: [1, 2], y: 1 } })])), 'match');
  assert.equal(against(reply([call({ a: 1, b: { x: [2, 1], y: 1 } })])), 'differs: flat.b; nested.b');
  assert.equal(against(reply([call({ a: 1 }, 'other')])), 'differs: flat.name; nested.name');
  assert.match(against(reply([call('{bad')])), /flat: invalid JSON arguments/);
  assert.match(against({ choices: [{ message: { content: '<tool_call>{}</tool_call>' } }] }), /flat: call left in plain text/);
  assert.equal(M.compareTools(undefined, base), 'no Ollama baseline');
});

test('resolveBlob reads the weights layer from a store; /proc and nvidia-smi text is summed over the process tree', () => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'store-'));
  const dir = path.join(store, 'manifests', 'registry.ollama.ai', 'library', 'demo');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '7b'), JSON.stringify({ layers: [{ mediaType: 'application/vnd.ollama.image.template', digest: 'sha256:t' }, { mediaType: 'application/vnd.ollama.image.model', digest: 'sha256:abc' }] }));
  assert.deepEqual(M.resolveBlob(store, MODEL), { digest: 'sha256:abc', blob: path.join(store, 'blobs', 'sha256-abc') });
  assert.throws(() => M.resolveBlob(store, 'absent'), /no readable manifest/);
  assert.deepEqual(M.descendants(1, [[3, 2], [2, 1], [9, 8]]), [1, 2, 3]);
  assert.deepEqual(M.parseRss('RssAnon:\t 12 kB\nRssFile:\t 34 kB\n'), { anonKb: 12, fileKb: 34 });
  assert.equal(M.sumVram('1, 100\n2, 50\n9, 7\n', [1, 2]), 150);
  assert.equal(M.sumVram('', [1]), null);
});

test('real effects are refused in a test run, and a plan without markers is an error', () => {
  assert.throws(() => M.buildRealDeps(), /refused inside a test run/);
  assert.throws(() => M.writeTable('no markers', 'x'), /markers missing/);
});
