'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const CLAIM = path.join(__dirname, 'apply-claim.js');

function tree() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-claim-'));
  fs.mkdirSync(path.join(dir, 'queue', 'approved'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'queue', 'done'), { recursive: true });
  return dir;
}

function claim(src, dst) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLAIM, src, dst], { stdio: 'ignore' });
    p.on('exit', (code) => resolve(code));
  });
}

test('two concurrent claims of the same record leave one copy in done and the loser moves nothing', async () => {
  const dir = tree();
  const a = path.join(dir, 'queue', 'approved', 'HUB0001-12.json');
  const b = path.join(dir, 'queue', 'approved', 'HUB0001-12-copy.json');
  fs.writeFileSync(a, JSON.stringify({ id: 'HUB0001-12', n: 1 }));
  fs.writeFileSync(b, JSON.stringify({ id: 'HUB0001-12', n: 2 }));
  const done = path.join(dir, 'queue', 'done', 'HUB0001-12.json');
  const codes = await Promise.all([claim(a, done), claim(b, done)]);
  assert.deepStrictEqual(codes.slice().sort(), [0, 3]);
  const winnerSrc = codes[0] === 0 ? a : b;
  const loserSrc = codes[0] === 0 ? b : a;
  assert.strictEqual(fs.existsSync(winnerSrc), false, 'winner source is consumed');
  assert.strictEqual(fs.existsSync(loserSrc), true, 'loser source is left untouched');
  assert.strictEqual(fs.readdirSync(path.join(dir, 'queue', 'done')).length, 1);
});

test('a record whose file name is not <id>.task.json still claims', async () => {
  const dir = tree();
  const src = path.join(dir, 'queue', 'approved', 'zz.task.json');
  fs.writeFileSync(src, JSON.stringify({ id: 'HUB0002-1' }));
  const done = path.join(dir, 'queue', 'done', 'HUB0002-1.json');
  assert.strictEqual(await claim(src, done), 0);
  assert.ok(fs.existsSync(done));
  assert.strictEqual(fs.existsSync(src), false);
});
