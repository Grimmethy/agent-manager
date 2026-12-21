'use strict';
// A Claude model turn must not queue in the local Ollama lock (2026-12-20: escalation lanes lost their try to 'single-flight lock acquisition timed out after 600s').
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function arbiterCalls(model) {
  const dir = __dirname;
  const script = `
    const path = require('node:path');
    const calls = [];
    const p = require.resolve(path.join(${JSON.stringify(dir)}, 'gpu-arbiter.js'));
    require.cache[p] = { id: p, filename: p, loaded: true, exports: { withGpu: (d, o, f) => { calls.push(o.cls + ':' + o.phase); return f(); } } };
    const c = require(path.join(${JSON.stringify(dir)}, 'local-tool-client.js'));
    Promise.resolve(c.turnLock('/nonexistent', async () => 'ran')).then((v) => console.log(JSON.stringify({ v, calls })));
  `;
  const env = { PATH: process.env.PATH, HOME: os.tmpdir(), AGENT_MANAGER_REPO_ROOT: os.tmpdir(), OLLAMA_URL: 'http://127.0.0.1:1', LOCAL_MODEL: model };
  const r = spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

for (const model of ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude:sonnet']) {
  test(`${model} turn runs with no local lock`, () => {
    assert.deepStrictEqual(arbiterCalls(model), { v: 'ran', calls: [] });
  });
}
test('a local model turn still takes its draft ticket', () => {
  assert.deepStrictEqual(arbiterCalls('ornith:35b'), { v: 'ran', calls: ['draft:tool-turn'] });
});
