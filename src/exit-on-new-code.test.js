'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { exitOnNewCode, loadedIn } = require('./exit-on-new-code.js');

function fake({ throws, loaded = ['a.js'] } = {}) {
  const seen = { left: 0, lines: [], handlers: {} };
  const watcher = { on: (k, f) => { seen.handlers[k] = f; } };
  const fsFake = { watch: (dir, f) => { if (throws) throw new Error(throws); seen.fire = f; return watcher; } };
  seen.result = exitOnNewCode({ name: 'x', dir: '/src', fs: fsFake, loaded: () => new Set(loaded), leave: () => { seen.left += 1; }, log: (m) => seen.lines.push(m) });
  return seen;
}

test('a change to a loaded file makes it leave once and names the file', () => {
  const s = fake();
  s.fire('change', 'a.js');
  assert.equal(s.left, 1);
  assert.match(s.lines[0], /^x: a\.js changed/);
});

test('a change to a file it has not loaded, or an event with no name, changes nothing', () => {
  const s = fake();
  s.fire('change', 'b.js');
  s.fire('rename', null);
  assert.equal(s.left, 0);
  assert.deepEqual(s.lines, []);
});

test('a watch that cannot be set up or fails later is one log line and the listener stays', () => {
  const s = fake({ throws: 'no watches left' });
  assert.equal(s.result, null);
  assert.equal(s.left, 0);
  assert.match(s.lines[0], /no watches left/);
  const t = fake();
  t.handlers.error(new Error('gone'));
  assert.equal(t.left, 0);
  assert.match(t.lines[0], /gone/);
});

test('a watch call that returns no watcher is not an error and logs nothing', () => {
  const lines = [];
  const result = exitOnNewCode({ name: 'x', dir: '/src', fs: { watch: () => undefined }, loaded: () => new Set(), leave: () => {}, log: (m) => lines.push(m) });
  assert.ok(!result);
  assert.deepEqual(lines, []);
});

test('a watch error with no error value is still one log line and the listener stays', () => {
  const t = fake();
  t.handlers.error(undefined);
  assert.equal(t.left, 0);
  assert.equal(t.lines.length, 1);
  assert.match(t.lines[0], /its own code is not watched/);
});

test('loadedIn names only files directly in the folder', () => {
  assert.deepEqual([...loadedIn('/s', { '/s/a.js': 1, '/s/lib/b.js': 1, '/other/c.js': 1 })], ['a.js']);
});

test('a real process ends with exit code 0 after a module it loaded is rewritten, and not for another file', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'exit-on-new-code-')));
  fs.copyFileSync(path.join(__dirname, 'exit-on-new-code.js'), path.join(dir, 'exit-on-new-code.js'));
  fs.writeFileSync(path.join(dir, 'dep.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(dir, 'main.js'), "require('./dep.js'); require('./exit-on-new-code.js').exitOnNewCode({ name: 'main' }); console.log('ready');\n");
  const child = spawn(process.execPath, [path.join(dir, 'main.js')], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const ended = new Promise((resolve) => child.on('exit', resolve));
  await new Promise((resolve) => child.stdout.once('data', resolve));
  fs.writeFileSync(path.join(dir, 'other.js'), '1;\n');
  fs.writeFileSync(path.join(dir, 'dep.js'), 'module.exports = 2;\n');
  assert.equal(await ended, 0);
  assert.match(err, /^main: dep\.js changed/);
});

test('both listeners the dead-process tick starts use it', () => {
  const loop = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'lib', 'dead-process-loop.sh'), 'utf8');
  const started = [...loop.matchAll(/^\s*start_singleton_bg .*\/([\w-]+\.js)"\s*$/gm)].map((m) => m[1]);
  assert.ok(started.length >= 2);
  for (const f of started) assert.match(fs.readFileSync(path.join(__dirname, f), 'utf8'), /exitOnNewCode\(\{ name: '/, `${f} would keep running old code after a merge`);
});
