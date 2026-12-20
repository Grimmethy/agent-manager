'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { describeFiles, isPrivateHost, EXCERPT_CHARS } = require('./describe.js');
const { tempDir } = require('./fixture.js');

function world(t, files) {
  const dir = tempDir(t, 'describe');
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}
const list = (...names) => names.map((p) => ({ path: p, sha: `sha-${p}` }));
const env = { AGENT_MANAGER_PIPELINE_DIR: '/unused' };
const fake = (answers) => {
  const asked = [];
  const call = async (opts) => {
    asked.push(opts);
    const a = answers[asked.length - 1];
    if (a instanceof Error) throw a;
    return typeof a === 'object' ? a : { response: a };
  };
  return { call, asked };
};

test('new and changed files get one line from the model; unchanged files keep theirs', async (t) => {
  const dir = world(t, { 'a.js': 'x'.repeat(EXCERPT_CHARS + 50), 'b.js': 'b', 'c.js': 'c', 'e.js': '  \n' });
  fs.symlinkSync('b.js', path.join(dir, 'l'));
  const model = fake(['\n- "Does A." \nsecond line', 'Does C.']);
  const saved = [];
  const previous = { 'b.js': { sha: 'sha-b.js', line: 'kept' }, 'c.js': { sha: 'old', line: 'stale' } };
  const out = await describeFiles(list('a.js', 'b.js', 'c.js', 'e.js', 'l'), previous, { repoRoot: dir, env, call: model.call, onProgress: (l) => saved.push(Object.keys(l).length) });
  assert.strictEqual(out.ok, true);
  assert.deepStrictEqual(Object.fromEntries(Object.entries(out.lines).map(([p, v]) => [p, v.line])),
    { 'a.js': 'Does A.', 'b.js': 'kept', 'c.js': 'Does C.', 'e.js': 'an empty file', l: 'a symbolic link' });
  assert.strictEqual(out.asked, 2);
  assert.strictEqual(model.asked[0].source, 'wiki-index');
  assert.ok(!('model' in model.asked[0]), 'the model is the local role from the settings');
  assert.ok(model.asked[0].prompt.includes('x'.repeat(EXCERPT_CHARS)) && !model.asked[0].prompt.includes('x'.repeat(EXCERPT_CHARS + 1)));
  assert.strictEqual(saved.length, 2, 'the lines are saved after each model answer');
});

test('a bad answer leaves the file without a line, counted as missing since the first time', async (t) => {
  const dir = world(t, { 'a.js': 'a', 'b.js': 'b', 'c.js': 'c' });
  const model = fake(['', { response: 'x', degenerate: 'truncated' }, new Error('request timed out')]);
  const previous = { 'a.js': { sha: 'sha-a.js', missingSince: '2026-01-01T00:00:00Z', reason: 'x' } };
  const out = await describeFiles(list('a.js', 'b.js', 'c.js'), previous, { repoRoot: dir, env, call: model.call, now: () => 'NOW' });
  assert.deepStrictEqual(out.missing.map((m) => [m.path, m.since]), [['a.js', '2026-01-01T00:00:00Z'], ['b.js', 'NOW'], ['c.js', 'NOW']]);
  assert.strictEqual(model.asked.length, 3, 'one failed file does not stop the others');
});

test('an unreachable model is asked once and every other file is missing', async (t) => {
  const dir = world(t, { 'a.js': 'a', 'b.js': 'b' });
  const model = fake([Object.assign(new Error('connect failed'), { nodeCode: 'ECONNREFUSED' }), 'never']);
  const out = await describeFiles([...list('a.js', 'b.js'), { path: 'gone.js', sha: '1' }], {}, { repoRoot: dir, env, call: model.call });
  assert.strictEqual(model.asked.length, 1);
  assert.strictEqual(out.missing.length, 3);
  assert.match(out.missing.find((m) => m.path === 'gone.js').reason, /cannot be read/);
});

test('nothing is sent to a cloud or outside address, or without the arbiter folder', async (t) => {
  const dir = world(t, { 'a.js': 'a' });
  const model = fake(['x', 'x', 'x']);
  const lanes = path.join(dir, 'lanes.json');
  fs.writeFileSync(lanes, JSON.stringify([{ id: 'cloud-1', provider: 'cloud', enabled: true, gateway: 'http://127.0.0.1:9999', model: 'm' }]));
  const outside = await describeFiles(list('a.js'), {}, { repoRoot: dir, call: model.call, env: { ...env, OLLAMA_URL: 'https://api.example.com' } });
  assert.strictEqual(outside.ok, false);
  assert.match(outside.reason, /not on this network/);
  assert.strictEqual(outside.missing.length, 1);
  const noFolder = await describeFiles(list('a.js'), {}, { repoRoot: dir, env: {} });
  assert.match(noFolder.reason, /AGENT_MANAGER_PIPELINE_DIR/);
  assert.strictEqual(model.asked.length, 0);
});

test('private addresses are this machine and its network only', () => {
  for (const url of ['http://localhost:1', 'http://127.0.0.1:1', 'http://10.1.2.3', 'http://192.168.1.2', 'http://172.20.0.1', 'http://100.80.1.14:1', 'http://box:1', 'http://box.local', 'http://[::1]:1']) {
    assert.strictEqual(isPrivateHost(url), true, url);
  }
  for (const url of ['https://api.example.com', 'http://8.8.8.8', 'http://172.32.0.1', 'http://100.128.0.1', 'not a url']) assert.strictEqual(isPrivateHost(url), false, url);
});
