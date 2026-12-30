'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HELPER = path.join(__dirname, 'test-tmp-cleanup.js');

// Runs `body` in a child node process (TMPDIR = a fresh folder, so the real tmp is never touched) that has loaded the helper; returns the child's result and what is left in that TMPDIR.
function runChild(body) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'test-tmp-cleanup-host-'));
  try {
    const code = `require(${JSON.stringify(HELPER)});\nconst fs=require('fs'),os=require('os'),path=require('path');\n${body}`;
    const r = spawnSync(process.execPath, ['-e', code], { env: { ...process.env, TMPDIR: tmp }, encoding: 'utf8', timeout: 30000 });
    return { r, left: fs.readdirSync(tmp) };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

const MAKE = `const d=fs.mkdtempSync(path.join(os.tmpdir(),'leak-test-')); fs.writeFileSync(path.join(d,'f'),'x'); fs.mkdirSync(path.join(d,'sub'));`;

test('folders made with mkdtempSync are removed when the process ends normally', () => {
  const { r, left } = runChild(MAKE);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(left, []);
});

test('folders made with fs.promises.mkdtemp are removed too', () => {
  const { r, left } = runChild(`(async()=>{ const d=await fs.promises.mkdtemp(path.join(os.tmpdir(),'leak-async-')); fs.writeFileSync(path.join(d,'f'),'x'); })();`);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(left, []);
});

test('folders are removed when the process dies of an uncaught error, and the exit code stays failing', () => {
  const { r, left } = runChild(`${MAKE} throw new Error('boom');`);
  assert.notEqual(r.status, 0);
  assert.deepEqual(left, []);
});

test('folders are removed when the process is ended by SIGTERM sent to itself', () => {
  const { r, left } = runChild(`${MAKE} process.kill(process.pid,'SIGTERM'); setTimeout(()=>{},5000);`);
  assert.equal(r.status, 143, r.stderr);
  assert.deepEqual(left, []);
});

test('only folders the process made are removed: a folder made by someone else in the same tmp stays', () => {
  const { r, left } = runChild(`fs.mkdirSync(path.join(os.tmpdir(),'not-mine')); ${MAKE}`);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(left, ['not-mine']);
});

test('a folder that cannot be removed is named on stderr, not hidden', () => {
  const helper = require('./test-tmp-cleanup.js');
  const gone = '/no/such/parent/leak';
  helper.made.add(gone);
  const written = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (s) => { written.push(String(s)); return true; };
  try {
    const out = helper.removeAll(() => { throw new Error('EACCES: nope'); });
    assert.equal(out.length, 1);
  } finally { process.stderr.write = origWrite; helper.made.delete(gone); }
  assert.match(written.join(''), /could not remove 1 folder\(s\)[\s\S]*\/no\/such\/parent\/leak: EACCES: nope/);
});

test('an ES-module file that imports mkdtempSync by name has its folders removed too', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'test-tmp-cleanup-esm-'));
  try {
    const file = path.join(tmp, 'esm-case.mjs');
    fs.writeFileSync(file, `import ${JSON.stringify(HELPER)};\nimport { mkdtempSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nmkdtempSync(join(tmpdir(), 'leak-esm-'));\n`);
    const r = spawnSync(process.execPath, [file], { env: { ...process.env, TMPDIR: tmp }, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(fs.readdirSync(tmp), ['esm-case.mjs']);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
