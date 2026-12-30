'use strict';
// A Claude model behind the cloud gateway is silent until its whole turn is done, so the tool client must give it the long silence limit, not the local 240 s
// (2026-12-20: a 47 minute build of a critical task was lost to 'request timed out after 240000ms').
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

function limitFor(extraEnv) {
  const env = { PATH: process.env.PATH, HOME: os.tmpdir(), AGENT_MANAGER_REPO_ROOT: os.tmpdir(), OLLAMA_URL: 'http://127.0.0.1:1', ...extraEnv };
  const r = spawnSync(process.execPath, ['-e', "const c=require(process.argv[1]);console.log(JSON.stringify([c.REQUEST_TIMEOUT_MS,c.P40_REQUEST_TIMEOUT_MS]))", path.join(__dirname, 'local-tool-client.js')], { env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

for (const model of ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude:sonnet']) {
  test(`${model} gets the long silence limit`, () => {
    const [limit, long] = limitFor({ LOCAL_MODEL: model });
    assert.strictEqual(limit, long);
  });
}
test('a local model keeps 240 seconds', () => {
  assert.strictEqual(limitFor({ LOCAL_MODEL: 'ornith:35b' })[0], 240000);
});
test('the owner setting still wins for a Claude model', () => {
  assert.strictEqual(limitFor({ LOCAL_MODEL: 'claude-sonnet-5-5', AGENT_MANAGER_CLIENT_SILENCE_MS: '123000' })[0], 123000);
});
