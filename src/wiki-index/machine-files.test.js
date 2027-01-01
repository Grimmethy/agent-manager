'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { walkMachine, machineRoots, machineLeaveOut } = require('./machine-files.js');

const NO_PRIO = { setPriority() {}, execFile: (c, a, cb) => cb(null) };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'machine-files-'));
async function collect(options) {
  const out = [];
  for await (const e of walkMachine({ priority: NO_PRIO, repoRoots: [], ...options })) out.push(e);
  return out;
}

test('a repo is one entry and its files are not listed', async () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'proj', '.git'), { recursive: true });
  fs.writeFileSync(path.join(root, 'proj', 'inner.txt'), 'x');
  fs.writeFileSync(path.join(root, 'plain.txt'), 'hello');
  const got = await collect({ roots: [root] });
  assert.strictEqual(got.filter((e) => e.kind === 'repo').length, 1);
  assert.ok(got.find((e) => e.kind === 'repo').map.endsWith('.md'));
  assert.ok(!got.some((e) => e.path.endsWith('inner.txt')));
  const f = got.find((e) => e.path.endsWith('plain.txt'));
  assert.strictEqual(f.size, 5);
  assert.ok(f.mtimeMs > 0);
});

test('a link loop ends and the link is reported', async () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'a'));
  fs.symlinkSync('..', path.join(root, 'a', 'loop'));
  const got = await collect({ roots: [root] });
  assert.ok(got.some((e) => e.kind === 'link' && e.path.endsWith('loop')));
});

test('an unreadable folder is listed with its reason', { skip: typeof process.getuid === 'function' && process.getuid() === 0 }, async () => {
  const root = tmp();
  const locked = path.join(root, 'locked');
  fs.mkdirSync(locked);
  fs.chmodSync(locked, 0);
  try {
    const got = await collect({ roots: [root] });
    const u = got.find((e) => e.kind === 'unreadable' && e.path === locked);
    assert.ok(u);
    assert.strictEqual(u.reason, 'EACCES');
  } finally {
    fs.chmodSync(locked, 0o700);
  }
});

test('roots come from the config; a second root is included and a missing one is named', async () => {
  const a = tmp();
  const b = tmp();
  fs.writeFileSync(path.join(a, 'one.txt'), '1');
  fs.writeFileSync(path.join(b, 'two.txt'), '2');
  const gone = path.join(tmp(), 'nope');
  const cfg = path.join(tmp(), 'cfg.json');
  fs.writeFileSync(cfg, JSON.stringify({ machineRoots: [a, b, gone] }));
  const env = { WIKI_INDEX_CONFIG: cfg };
  assert.deepStrictEqual(machineRoots(env), [a, b, gone]);
  const got = await collect({ env });
  assert.ok(got.some((e) => e.path.endsWith('one.txt')));
  assert.ok(got.some((e) => e.path.endsWith('two.txt')));
  assert.ok(got.some((e) => e.kind === 'root-missing' && e.path === gone));
});

test('no config gives no roots', () => {
  assert.deepStrictEqual(machineRoots({ WIKI_INDEX_CONFIG: path.join(tmp(), 'absent.json') }), []);
});

test('priority is lowered once at the start, through the injected stubs', async () => {
  const root = tmp();
  const calls = [];
  const priority = { setPriority: (...a) => calls.push(['nice', ...a]), execFile: (c, a, cb) => { calls.push([c, ...a]); cb(null); } };
  await collect({ roots: [root], priority });
  assert.deepStrictEqual(calls[0], ['nice', 0, 19]);
  assert.strictEqual(calls.length, 2);
  assert.deepStrictEqual(calls[1].slice(0, 2), ['ionice', '-c3']);
});

test('a failed ionice is noted and the walk goes on', async () => {
  const root = tmp();
  const priority = { setPriority() {}, execFile: (c, a, cb) => cb(Object.assign(new Error('x'), { code: 'ENOENT' })) };
  const got = await collect({ roots: [root], priority });
  assert.ok(got.some((e) => e.kind === 'priority-unset'));
  assert.ok(got.some((e) => e.kind === 'dir'));
});

test('the walk streams: the first entry arrives before the walk ends', async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'f.txt'), 'x');
  const it = walkMachine({ roots: [root], repoRoots: [], priority: NO_PRIO });
  const first = await it.next();
  assert.strictEqual(first.done, false);
  await it.return();
});

function captureWarn(fn) {
  const warns = [];
  const orig = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    const out = fn();
    return { out, warns };
  } finally {
    console.warn = orig;
  }
}

test('an absent config leaves nothing out and is silent', () => {
  const { out, warns } = captureWarn(() => machineLeaveOut({ WIKI_INDEX_CONFIG: path.join(tmp(), 'absent.json') }));
  assert.strictEqual(out.names.size, 0);
  assert.deepStrictEqual(out.paths, []);
  assert.deepStrictEqual(out.bad, []);
  assert.ok(!warns.some((w) => w.includes('cannot be read')), `unexpected warning: ${warns.join(' | ')}`);
});

test('an unreadable config (a directory at the config path) warns and leaves nothing out', () => {
  const cfg = path.join(tmp(), 'cfg-as-folder');
  fs.mkdirSync(cfg);
  const { out, warns } = captureWarn(() => machineLeaveOut({ WIKI_INDEX_CONFIG: cfg }));
  assert.strictEqual(out.names.size, 0);
  assert.deepStrictEqual(out.paths, []);
  assert.deepStrictEqual(out.bad, []);
  assert.ok(warns.some((w) => w.includes('cannot be read, so no folder is left out')), `no warning: ${warns.join(' | ')}`);
});

test('the source names no root folder and sets no timer', () => {
  const src = fs.readFileSync(path.join(__dirname, 'machine-files.js'), 'utf8');
  assert.ok(!src.includes(`'/home/`) && !src.includes(`'/media/`) && !src.includes(`'/mnt/`));
  assert.ok(!src.includes('setInterval') && !src.includes('setTimeout') && !src.includes('while (true)'));
});
