'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const repoRoot = path.join(__dirname, '..');
const script = path.join(repoRoot, 'scripts', 'replay-vote-discounts.js');
const fixtureRoot = path.join(__dirname, 'fixtures', 'replay-vote-discounts');
const storeDir = path.join(fixtureRoot, 'store');

function walk(dir, base = dir) {
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) out.push(...walk(full, base));
    else out.push(path.relative(base, full));
  }
  return out;
}

// sha256 over each file's relative path and bytes, walked recursively: equal hashes mean equal bytes and an equal directory listing.
function storeHash(dir) {
  const h = crypto.createHash('sha256');
  for (const rel of walk(dir)) {
    h.update(rel + '\0');
    h.update(fs.readFileSync(path.join(dir, rel)));
    h.update('\0');
  }
  return h.digest('hex');
}

function runReplay(dir) {
  return execFileAsync(process.execPath, [script, dir], { env: { ...process.env, AGENT_MANAGER_REPO_ROOT: repoRoot } })
    .then((r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }), (e) => ({ code: e.code, stdout: e.stdout || '', stderr: e.stderr || '' }));
}

test('replay lists only the SAW-shaped vote and leaves the store byte-identical', async () => {
  const before = storeHash(storeDir);
  const r = await runReplay(storeDir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(storeHash(storeDir), before);
  const lines = r.stdout.split('\n').filter(Boolean);
  assert.deepEqual(lines, ['saw-record vote #1: old=REJECT new=not counted']);
});

test('a missing store path exits nonzero with a message on stderr', async () => {
  const r = await runReplay(path.join(fixtureRoot, 'no-such-store'));
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /cannot read store directory/);
});
