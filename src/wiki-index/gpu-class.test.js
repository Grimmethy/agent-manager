'use strict';

// The arbiter class of a wiki-index model call. Every model here is a stand-in.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const describe = require('./describe.js');
const { tempDir } = require('./fixture.js');
const { postJson } = require('../ollama-http.js');
const { call: localCall, postGenerate } = require('../local-client.js');

// Sets the variables for one test and restores them after it.
function withEnv(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const before = process.env[name];
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
    if (value === null) delete process.env[name];
    else process.env[name] = value;
  }
}

// A stand-in model server that reads the arbiter tickets while a call is in flight.
async function standIn(t) {
  const dir = tempDir(t, 'gpu-class');
  const seen = [];
  const server = http.createServer((req, res) => {
    const tickets = path.join(dir, '.gpu-tickets');
    for (const name of fs.readdirSync(tickets)) {
      seen.push(JSON.parse(fs.readFileSync(path.join(tickets, name), 'utf8')).cls);
    }
    req.resume();
    res.end('{"response":"ok"}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  withEnv(t, {
    AGENT_MANAGER_PIPELINE_DIR: dir,
    AGENT_MANAGER_INSTANCES_DIR: dir,
    AGENT_MANAGER_INSTANCE_ID: null,
    AGENT_MANAGER_GPU_CLASS: null,
    AGENT_MANAGER_PRIORITY_HOLDER: null,
  });
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

test('a named class reaches the arbiter ticket, and no class stays direct', async (t) => {
  const model = await standIn(t);
  const call = { url: model.url, body: { model: 'stand-in' }, timeoutMs: 5000, headers: {}, post: postJson };
  await postGenerate({ ...call, gpuClass: 'review' });
  await postGenerate(call);
  assert.deepStrictEqual(model.seen, ['review', 'direct']);
});

test('a call inside a chat turn is interactive without naming a class', async (t) => {
  const model = await standIn(t);
  withEnv(t, { AGENT_MANAGER_PRIORITY_HOLDER: '1' });
  await postJson(`${model.url}/api/generate`, { model: 'stand-in' }, 5000);
  assert.deepStrictEqual(model.seen, ['interactive']);
});

test('the local client hands the class of a call to the model request', async (t) => {
  withEnv(t, { AGENT_MANAGER_REPO_ROOT: null, AGENT_MANAGER_PIPELINE_DIR: null });
  const sent = [];
  const post = async (url, body, timeoutMs, headers, opts) => {
    sent.push(opts);
    return { response: 'Does A.' };
  };
  await localCall({ prompt: 'p', model: 'stand-in', gpuClass: 'review', allowSideFindings: false, post, timeoutMs: 5000 }, 0);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].cls, 'review');
  assert.strictEqual(sent[0].deadlineMs, 5000, 'the passed timeoutMs is sent as the whole-call deadline');
});

test('no whole-call deadline is sent for a timeoutMs that is not a positive finite number', async () => {
  for (const timeoutMs of [0, -1, NaN, Infinity]) {
    const sent = [];
    const post = async (url, body, ms, headers, opts) => {
      sent.push(opts);
      return { response: 'ok' };
    };
    await postGenerate({ url: 'http://127.0.0.1:1', body: { model: 'stand-in' }, timeoutMs, headers: {}, post, gpuClass: 'review' });
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].cls, 'review');
    assert.ok(!('deadlineMs' in sent[0]), `timeoutMs ${timeoutMs} must not send a deadline`);
  }
});

test('a local description call asks as review and takes its turn', async (t) => {
  const repo = tempDir(t, 'gpu-class-repo');
  fs.writeFileSync(path.join(repo, 'a.js'), 'a');
  const instances = tempDir(t, 'gpu-class-turn');
  withEnv(t, { AGENT_MANAGER_INSTANCES_DIR: instances });
  const file = require.resolve('../local-client.js');
  const real = require.cache[file];
  t.after(() => {
    require.cache[file] = real;
  });
  const asked = [];
  const locks = [];
  require.cache[file] = {
    exports: {
      call: async (opts) => {
        asked.push(opts.gpuClass);
        locks.push(...fs.readdirSync(instances).filter((n) => n.endsWith('.lock')));
        return { response: 'Does A.' };
      },
    },
  };
  const env = { AGENT_MANAGER_PIPELINE_DIR: instances };
  const out = await describe.describeFiles([{ path: 'a.js', sha: '1' }], {}, { repoRoot: repo, env });
  assert.strictEqual(out.lines['a.js'].line, 'Does A.');
  assert.deepStrictEqual(asked, ['review']);
  assert.deepStrictEqual(locks, ['.pipeline-single-flight.wiki-index-turn.lock']);
});

test('lower classes get a turn after every tenth call, inside the shared lock', async () => {
  const events = [];
  let held = false;
  const lock = async (dir, fn, key) => {
    assert.strictEqual(key, 'wiki-index-turn');
    held = true;
    try {
      return await fn();
    } finally {
      held = false;
    }
  };
  const sleep = async (ms) => {
    events.push(['gap', ms, held]);
  };
  const call = async (n) => {
    events.push(n);
    if (n === 10) throw new Error('boom');
    return n;
  };
  const turns = describe.takingTurns(call, { instancesDir: '/unused', lock, sleep });
  for (let n = 1; n <= 20; n += 1) {
    await turns(n).catch(() => {});
  }
  const gaps = events.filter(Array.isArray);
  assert.deepStrictEqual(gaps, [['gap', 1000, true], ['gap', 1000, true]]);
  assert.strictEqual(events.indexOf(gaps[0]), 10);
  assert.ok(describe.YIELD_MS > 400);
});
