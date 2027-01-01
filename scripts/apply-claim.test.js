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

// In-process run of the CLI's run(argv), capturing stdout and stderr.
function runCaptured(argv) {
  const out = [];
  const err = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (c) => { out.push(String(c)); return true; };
  process.stderr.write = (c) => { err.push(String(c)); return true; };
  try {
    const { run } = require('./apply-claim.js');
    const code = run(argv);
    return { code, out: out.join(''), err: err.join('') };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

// Loads a fresh apply-claim.js whose placeNoClobber (destructured at require time) throws `thrown`.
function runWithThrowingPlaceNoClobber(thrown, argv) {
  const qo = require('../src/queue-owner.js');
  const orig = qo.placeNoClobber;
  const modPath = require.resolve('./apply-claim.js');
  qo.placeNoClobber = () => { throw thrown; };
  delete require.cache[modPath];
  try {
    const out = [];
    const err = [];
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = (c) => { out.push(String(c)); return true; };
    process.stderr.write = (c) => { err.push(String(c)); return true; };
    try {
      const { run } = require(modPath);
      const code = run(argv);
      return { code, out: out.join(''), err: err.join('') };
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    }
  } finally {
    qo.placeNoClobber = orig;
    delete require.cache[modPath];
  }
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

test('bad arguments exit 2 when only one of source or destination is given', () => {
  const dir = tree();
  const src = path.join(dir, 'queue', 'approved', 'HUB0003-1.json');
  fs.writeFileSync(src, JSON.stringify({ id: 'HUB0003-1' }));
  const done = path.join(dir, 'queue', 'done', 'HUB0003-1.json');
  const noDst = runCaptured(['node', 'apply-claim.js', src]);
  assert.strictEqual(noDst.code, 2);
  assert.match(noDst.err, /usage/);
  const noSrc = runCaptured(['node', 'apply-claim.js', '', done]);
  assert.strictEqual(noSrc.code, 2);
  assert.match(noSrc.err, /usage/);
  assert.ok(fs.existsSync(src), 'source untouched on bad arguments');
  assert.strictEqual(fs.existsSync(done), false, 'nothing claimed on bad arguments');
});

test('a missing source exits 4 with source-gone and claims nothing', () => {
  const dir = tree();
  const src = path.join(dir, 'queue', 'approved', 'HUB0004-1.json');
  const done = path.join(dir, 'queue', 'done', 'HUB0004-1.json');
  const res = runCaptured(['node', 'apply-claim.js', src, done]);
  assert.strictEqual(res.code, 4);
  const parsed = JSON.parse(res.out.trim());
  assert.strictEqual(parsed.claimed, false);
  assert.strictEqual(parsed.reason, 'source-gone');
  assert.strictEqual(fs.existsSync(done), false);
});

test('a thrown value with no message is reported via String(e), not as undefined', () => {
  const dir = tree();
  const src = path.join(dir, 'queue', 'approved', 'HUB0005-1.json');
  fs.writeFileSync(src, JSON.stringify({ id: 'HUB0005-1' }));
  const done = path.join(dir, 'queue', 'done', 'HUB0005-1.json');
  const res = runWithThrowingPlaceNoClobber({ code: 'EWEIRD' }, ['node', 'apply-claim.js', src, done]);
  assert.strictEqual(res.code, 1);
  assert.match(res.err, /\[object Object\]/);
  assert.doesNotMatch(res.err, /undefined/);
});
