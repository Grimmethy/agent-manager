'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// Tests for src/node-trust-check.js (Feature Forge 'grimm-as-a-node' FF-8): a temp home per test, real files and real permissions.
// Run: node --test src/node-trust-check.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { trustCheck, main } = require('./node-trust-check.js');

function home() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'node-trust-check-'));
}
function put(root, rel, body = 'x') {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  return p;
}
const whys = (r) => r.findings.map((f) => `${f.path ? path.basename(f.path) : `env ${f.env}`}: ${f.why}`);

test('only the node\'s own token and its node.env: ok, no findings', () => {
  const h = home();
  const token = put(h, '.config/agent-manager/grimm.token');
  const nodeEnv = put(h, 'pipe/node.env');
  put(h, 'notes.txt');
  put(h, '.ssh/id_ed25519.pub');
  const r = trustCheck({ home: h, env: { PATH: '/usr/bin', AGENT_MANAGER_NODE_TOKEN_FILE: token }, ownFiles: [token, nodeEnv] });
  assert.deepEqual(r, { ok: true, findings: [] });
});

test('a .env file is reported (.env, .env.local and wok.env), the node\'s own node.env is not', () => {
  const h = home();
  put(h, 'agent-manager/.env');
  put(h, 'app/.env.local');
  put(h, 'wok.env');
  const own = put(h, 'pipe/node.env');
  const r = trustCheck({ home: h, ownFiles: [own] });
  assert.equal(r.ok, false);
  assert.deepEqual(whys(r).sort(), ['.env.local: a .env file', '.env: a .env file', 'wok.env: a .env file']);
});

test('a foreign token is reported, the node\'s own token is not', () => {
  const h = home();
  const own = put(h, 'grimm.token');
  const foreign = put(h, '.config/other/wok-dashboard.token');
  const r = trustCheck({ home: h, ownFiles: [own] });
  assert.deepEqual(r.findings, [{ path: foreign, why: 'a token file that is not the node\'s own' }]);
});

test('an id_* private key is reported, its .pub is not', () => {
  const h = home();
  const key = put(h, '.ssh/id_rsa');
  put(h, '.ssh/id_rsa.pub');
  assert.deepEqual(trustCheck({ home: h }).findings, [{ path: key, why: 'a private key (id_*)' }]);
});

test('a wallet or btcpay folder is reported once and not walked', () => {
  const h = home();
  put(h, '.bitcoin/wallets/main/wallet.dat');
  put(h, 'BTCPayServer/keys/.env');
  const r = trustCheck({ home: h });
  assert.deepEqual(whys(r).sort(), ['BTCPayServer: a wallet or btcpay folder the node user can open', 'wallets: a wallet or btcpay folder the node user can open']);
});

test('a cloud API key or other secret in the environment is reported; a _FILE, _PATH or _DIR name and an empty value are not', () => {
  const r = trustCheck({ env: {
    ANTHROPIC_API_KEY: 'k', CLOUD_SECRET: 's', GH_TOKEN: 't', DB_PASSWORD: 'p', STORAGE_ACCESS_KEY: 'a',
    AGENT_MANAGER_NODE_TOKEN_FILE: '/x', SECRET_PATH: '/y', TOKEN_DIR: '/z', EMPTY_API_KEY: '', PATH: '/usr/bin', HOME: '/home/n',
  } });
  assert.deepEqual(r.findings.map((f) => f.env).sort(), ['ANTHROPIC_API_KEY', 'CLOUD_SECRET', 'DB_PASSWORD', 'GH_TOKEN', 'STORAGE_ACCESS_KEY']);
  assert.ok(r.findings.every((f) => f.why === 'an environment variable that holds a secret'));
});

test('a secret file the node user cannot read is not a finding', { skip: process.getuid && process.getuid() === 0 ? 'root reads everything' : false }, () => {
  const h = home();
  const key = put(h, '.ssh/id_ed25519');
  fs.chmodSync(key, 0o000);
  const locked = path.join(h, 'wallet');
  fs.mkdirSync(locked);
  fs.chmodSync(locked, 0o000);
  try {
    assert.deepEqual(trustCheck({ home: h }), { ok: true, findings: [] });
  } finally {
    fs.chmodSync(locked, 0o700);
  }
});

test('node_modules, .cache, .git and .npm are not walked; a symlinked folder is not followed', () => {
  const h = home();
  for (const d of ['node_modules/pkg', '.cache/x', '.git/x', '.npm/x']) put(h, `${d}/.env`);
  const outside = home();
  put(outside, 'id_rsa');
  fs.symlinkSync(outside, path.join(h, 'linked'));
  assert.deepEqual(trustCheck({ home: h }), { ok: true, findings: [] });
});

test('CLI: exit 0 with "trust check: ok" on a clean home, exit 1 with one line per finding, exit 2 on an unknown argument', () => {
  const h = home();
  const script = path.join(__dirname, 'node-trust-check.js');
  const env = { PATH: process.env.PATH, HOME: h };
  let r = spawnSync(process.execPath, [script], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'trust check: ok\n');
  const own = put(h, 'grimm.token');
  r = spawnSync(process.execPath, [script, '--own', own], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  const key = put(h, '.ssh/id_ed25519');
  r = spawnSync(process.execPath, [script, '--home', h, '--own', own], { encoding: 'utf8', env: { ...env, X_API_KEY: 'k' } });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, `trust check: ${key}: a private key (id_*)\ntrust check: env X_API_KEY: an environment variable that holds a secret\n`);
  r = spawnSync(process.execPath, [script, '--bogus'], { encoding: 'utf8', env });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown argument: --bogus/);
});

test('main returns 1 and writes the findings through the given writer', () => {
  const h = home();
  put(h, '.env');
  const out = [];
  assert.equal(main(['--home', h], {}, (s) => out.push(s)), 1);
  assert.deepEqual(out, [`trust check: ${path.join(h, '.env')}: a .env file\n`]);
});
