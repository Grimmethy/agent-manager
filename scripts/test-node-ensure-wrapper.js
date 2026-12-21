'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

test('wrapper ignores a hostile SSH_ORIGINAL_COMMAND and runs only node-ensure', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-ensure-'));
  fs.mkdirSync(path.join(root, 'scripts', 'ssh'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'ssh', 'node-ensure-wrapper.sh'), path.join(root, 'scripts', 'ssh', 'node-ensure-wrapper.sh'));
  const ran = path.join(root, 'ensure-ran');
  const pwned = path.join(root, 'pwned');
  fs.writeFileSync(path.join(root, 'scripts', 'node-ensure.sh'), `#!/bin/bash\necho "cmd=[$SSH_ORIGINAL_COMMAND] args=$#" > "${ran}"\n`);
  const r = spawnSync('bash', [path.join(root, 'scripts', 'ssh', 'node-ensure-wrapper.sh')], {
    encoding: 'utf8',
    env: { ...process.env, SSH_ORIGINAL_COMMAND: `rm -rf /; touch ${pwned}` },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(ran, 'utf8').trim(), 'cmd=[] args=0');
  assert.ok(!fs.existsSync(pwned));
});

test('node-ensure.sh has no stop or kill verbs and calls launch.sh', () => {
  const text = fs.readFileSync(path.join(__dirname, 'node-ensure.sh'), 'utf8');
  assert.ok(!/kill|stop|restart/.test(text));
  assert.ok(text.includes('launch.sh'));
});
