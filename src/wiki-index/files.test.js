'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { listFiles } = require('./files.js');

function repo(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', dir]);
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.join(dir, path.dirname(name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  execFileSync('git', ['-C', dir, 'add', '-A']);
  return dir;
}

test('every tracked file is listed with its folder and kind; untracked files are not', (t) => {
  const dir = repo(t, {
    'readme.md': '# sample\n',
    'src/a file.js': 'x\n',
    'src/empty.js': '',
    'img/dot.bin': Buffer.from([0, 1, 2, 0]),
    'data/rows.CSV': 'a,b\n',
    'data/log.jsonl': '{}\n',
  });
  fs.symlinkSync('readme.md', path.join(dir, 'link'));
  execFileSync('git', ['-C', dir, 'add', 'link']);
  execFileSync('git', ['-C', dir, 'update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},vendor/sub`]);
  fs.writeFileSync(path.join(dir, 'untracked.txt'), 'x\n');
  const out = listFiles(dir);
  assert.strictEqual(out.ok, true);
  assert.deepStrictEqual(Object.fromEntries(out.files.map((f) => [f.path, [f.folder, f.kind]])), {
    'data/log.jsonl': ['data', 'data'],
    'data/rows.CSV': ['data', 'data'],
    'img/dot.bin': ['img', 'binary'],
    link: ['', 'text'],
    'readme.md': ['', 'text'],
    'src/a file.js': ['src', 'text'],
    'src/empty.js': ['src', 'text'],
    'vendor/sub': ['vendor', 'submodule'],
  });
  assert.ok(out.files.every((f) => /^[0-9a-f]{40,}$/.test(f.sha)));
});

test('a path in a merge conflict is listed once', (t) => {
  const dir = repo(t, { 'a.txt': 'a\n' });
  const blob = execFileSync('git', ['-C', dir, 'hash-object', '-w', 'a.txt'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', dir, 'rm', '-q', '--cached', 'a.txt']);
  execFileSync('git', ['-C', dir, 'update-index', '--index-info'], { input: [1, 2, 3].map((s) => `100644 ${blob} ${s}\ta.txt\n`).join('') });
  assert.deepStrictEqual(listFiles(dir).files.map((f) => f.path), ['a.txt']);
});

test('a folder git cannot list is answered with the reason', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-norepo-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = listFiles(path.join(dir, 'missing'));
  assert.strictEqual(out.ok, false);
  assert.match(out.reason, /git cannot list/);
  assert.deepStrictEqual(out.files, []);
});
