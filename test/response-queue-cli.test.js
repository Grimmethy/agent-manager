'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLI = path.join(__dirname, '..', 'src', 'response-queue-cli.js');
const run = (env) => spawnSync(process.execPath, [CLI], { encoding: 'utf8', env: { ...process.env, ...env } });

test('an empty question store prints an empty ordered list and exits 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rq-cli-'));
  const r = run({ AGENT_MANAGER_PIPELINE_DIR: dir });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), []);
});

test('a store that cannot be read exits non-zero with a response queue reason on stderr', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rq-cli-'));
  const file = path.join(dir, 'not-a-dir');
  fs.writeFileSync(file, 'x');
  const r = run({ AGENT_MANAGER_PIPELINE_DIR: file });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /^response queue: /);
});
