'use strict';

// Made-up folders and pages only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openPage, openMachinePage } = require('./page-view.js');
const { spawnSync } = require('child_process');
const { pageName, buildMachinePages, writeMachinePages } = require('./machine-pages.js');
const { walkMachine } = require('./machine-files.js');

async function setup(folder = 'machine') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'page-view-'));
  const root = path.join(base, folder);
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(root, 'sub', 'a.txt'), 'a');
  const env = { HOME: base, WIKI_INDEX_STATE_DIR: path.join(base, 'state') };
  const entries = [];
  for await (const e of walkMachine({ roots: [root], repoRoots: [], priority: false })) entries.push(e);
  await writeMachinePages(env.WIKI_INDEX_STATE_DIR, buildMachinePages(entries, { writtenAt: Date.now() }));
  return { base, root, env, dir: env.WIKI_INDEX_STATE_DIR };
}

// Makes the folder newer than its page, whatever the clock's resolution.
function touchLater(folder) {
  const later = new Date(Date.now() + 60000);
  fs.utimesSync(folder, later, later);
}

test('a changed folder is written again when its page is opened, an unchanged one is not', async () => {
  const { root, env, dir } = await setup();
  const name = pageName(root);
  const first = await openPage(name, { env });
  assert.equal(first.status, 'fresh');
  fs.writeFileSync(path.join(root, 'new-file.txt'), 'n');
  touchLater(root);
  const second = await openPage(name, { env });
  assert.equal(second.status, 'rewritten');
  assert.ok(second.content.includes('new-file.txt'));
  assert.ok(fs.readFileSync(path.join(dir, name), 'utf8').includes('new-file.txt'));
});

test('a folder whose name holds a | is still found from its page', async () => {
  const { root, env } = await setup('a|b');
  assert.equal((await openPage(pageName(root), { env })).status, 'fresh');
});

test('a deleted folder says so and its page leaves the index', async () => {
  const { root, env, dir } = await setup();
  fs.rmSync(root, { recursive: true });
  const out = await openPage(pageName(root), { env });
  assert.equal(out.status, 'removed');
  assert.equal(out.content, '');
  assert.ok(!fs.existsSync(path.join(dir, pageName(root))));
});

test('the start page is the system index when there is one, else the machine page', async () => {
  const { env, dir } = await setup();
  assert.equal((await openPage('', { env })).name, 'machine.md');
  fs.writeFileSync(path.join(dir, 'system-index.md'), '# System index\n');
  assert.equal((await openPage(undefined, { env })).name, 'system-index.md');
});

test('a name that points outside the index folder is refused', async () => {
  const { base, env, dir } = await setup();
  fs.writeFileSync(path.join(base, 'outside.md'), 'OUTSIDE');
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'machine.md'), 'OUTSIDE');
  fs.writeFileSync(path.join(dir, 'machine-last-pages.json'), 'OUTSIDE');
  for (const name of ['../outside.md', path.join(base, 'outside.md'), 'sub/machine.md', '..', 'machine-last-pages.json', 'folder-0123456789abcdef.md/../../outside.md']) {
    const out = await openPage(name, { env });
    assert.equal(out.ok, false, name);
    assert.ok(!JSON.stringify(out).includes('OUTSIDE'), name);
  }
});

test('a page that is a link is refused, wherever it points', async () => {
  const { base, env, dir } = await setup();
  fs.writeFileSync(path.join(base, 'outside.md'), 'OUTSIDE');
  for (const target of [path.join(base, 'outside.md'), path.join(dir, 'machine.md')]) {
    const name = 'folder-0123456789abcdef.md';
    fs.rmSync(path.join(dir, name), { force: true });
    fs.symlinkSync(target, path.join(dir, name));
    const out = await openPage(name, { env });
    assert.equal(out.ok, false, target);
    assert.ok(!JSON.stringify(out).includes('OUTSIDE'));
  }
});

test('a page whose heading names another folder is shown as it is and nothing is walked', async () => {
  const { base, env, dir } = await setup();
  const name = 'folder-0123456789abcdef.md';
  fs.writeFileSync(path.join(dir, name), `# ${base}\n\nbody\n`);
  let calls = 0;
  const out = await openPage(name, { env, refresh: async () => { calls += 1; } });
  assert.equal(calls, 0);
  assert.equal(out.status, 'stored');
  assert.match(out.notice, /may be old/);
});

test('a refresh that fails or runs late leaves the old page and says it may be old', async () => {
  const { root, env } = await setup();
  const name = pageName(root);
  const failed = await openPage(name, { env, refresh: async () => { throw new Error('disk full'); } });
  assert.equal(failed.status, 'failed');
  assert.match(failed.notice, /may be old.*disk full/);
  assert.ok(failed.content.startsWith('# '));
  const late = await openPage(name, { env, deadlineMs: 20, refresh: () => new Promise(() => {}) });
  assert.equal(late.status, 'late');
  assert.match(late.notice, /may be old/);
  assert.ok(late.content.startsWith('# '));
});

test('a folder that cannot be read keeps the old page under the refresh notice', async () => {
  const { root, env } = await setup();
  const name = pageName(root);
  const out = await openPage(name, { env, refresh: async () => ({ status: 'stale', writtenAt: 'T', notice: 'This page may be old. Last written T. The folder could not be read' }) });
  assert.equal(out.status, 'stale');
  assert.match(out.notice, /could not be read/);
});

// Two made-up machines: this dashboard's ("alpha") and another ("beta") with its own index folder and config.
async function twoMachines(extra = {}) {
  const here = await setup('here');
  const there = await setup('there');
  const write = (base, data) => {
    const file = path.join(base, 'wiki-index.json');
    fs.writeFileSync(file, JSON.stringify(data));
    return file;
  };
  here.env.WIKI_INDEX_CONFIG = write(here.base, { machineName: 'alpha', machines: ['alpha', 'beta'], machineDirs: { beta: 'work/agent-manager' }, ...extra });
  there.env.WIKI_INDEX_CONFIG = write(there.base, { machineName: 'beta', machines: ['beta'] });
  const sent = [];
  // The other machine answers through the real script, as ssh would run it there.
  const run = async ({ args, input }) => {
    sent.push({ args, input });
    const done = spawnSync(process.execPath, [path.join(__dirname, 'page-view.js'), '--stdin'], { input, encoding: 'utf8', env: { ...there.env, PATH: process.env.PATH } });
    return done.stdout.trim().split('\n').pop();
  };
  return { here, there, sent, open: (machine, name, more = {}) => openMachinePage(machine, name, { env: here.env, run, ...more }) };
}

test('a page of another configured machine is opened there, and carries its name', async () => {
  const { there, sent, open } = await twoMachines();
  const name = pageName(there.root);
  fs.writeFileSync(path.join(there.root, 'only-there.txt'), 'x');
  touchLater(there.root);
  const got = await open('beta', name);
  assert.equal(got.ok, true);
  assert.equal(got.machine, 'beta');
  assert.deepEqual(got.machines, ['beta']);
  assert.equal(got.status, 'rewritten'); // written again on the machine that owns the folder
  assert.ok(got.content.includes('only-there.txt'));
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0].input), { page: name });
  assert.equal(sent[0].args.at(-1), 'cd work/agent-manager && exec node src/wiki-index/page-view.js --stdin');
  assert.equal(sent[0].args.at(-2), 'beta');
  assert.ok(!sent[0].args.join(' ').includes(name));
});

test('this machine is opened here, with the other machines named', async () => {
  const { here, sent, open } = await twoMachines();
  for (const machine of ['', 'alpha']) {
    const got = await open(machine, pageName(here.root));
    assert.equal(got.ok, true);
    assert.equal(got.machine, undefined);
    assert.deepEqual(got.machines, ['beta']);
  }
  assert.equal(sent.length, 0);
});

test('an unknown machine, another name form or a missing or unusable folder: refused and nothing is run', async () => {
  const name = 'machine.md';
  const plain = await twoMachines({ machineDirs: { beta: 'work/agent-manager', gamma: 'work/agent-manager' } }); // gamma has a folder but is not listed
  for (const [machine, page] of [['gamma', name], ['-oProxyCommand=x', name], ['beta', '../../etc/passwd'], ['beta', 'x; rm -rf .']]) {
    assert.equal((await plain.open(machine, page)).ok, false, `${machine} ${page}`);
  }
  assert.equal(plain.sent.length, 0);
  for (const machineDirs of [{}, { beta: 'a; reboot' }, { beta: '-x' }, { beta: 'a b' }]) {
    const w = await twoMachines({ machineDirs });
    const got = await w.open('beta', name);
    assert.match(got.detail, /machineDirs/);
    assert.equal(w.sent.length, 0);
  }
});

test('an older page script, a refusal there and an answer that is no page are each said', async () => {
  const { open } = await twoMachines();
  const answering = (value) => open('beta', 'machine.md', { run: async () => value });
  assert.match((await answering('{"ok":false,"detail":"not a page of the index"}')).detail, /older/);
  assert.equal((await answering('{"ok":false,"detail":"there is no such page","stdin":true}')).detail, 'there is no such page');
  assert.match((await answering('{"ok":true,"stdin":true,"name":"../x","content":"y"}')).detail, /answered no page/);
  assert.match((await answering('not json')).detail, /did not answer/);
});

// The real transport, with a stand-in for ssh on the PATH: no host is reached.
async function withSsh(script, body) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-ssh-'));
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  try { return await body(bin); } finally { process.env.PATH = before; }
}

test('ssh gets a fixed argument list and the page on stdin; a machine that does not answer is said in time', async () => {
  const { here } = await twoMachines();
  await withSsh('d=$(dirname "$0"); printf "%s\\n" "$@" > "$d/args"; cat > "$d/stdin"; echo \'{"ok":true,"stdin":true,"name":"machine.md","content":"# far"}\'', async (bin) => {
    const got = await openMachinePage('beta', 'machine.md', { env: here.env });
    assert.equal(got.content, '# far');
    assert.equal(fs.readFileSync(path.join(bin, 'stdin'), 'utf8'), '{"page":"machine.md"}');
    assert.deepEqual(fs.readFileSync(path.join(bin, 'args'), 'utf8').trim().split('\n').slice(0, 6), ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '--', 'beta']);
  });
  await withSsh('exit 255', async () => assert.match((await openMachinePage('beta', 'machine.md', { env: here.env })).detail, /beta did not answer/));
  await withSsh('exec sleep 30', async () => {
    const start = Date.now();
    const got = await openMachinePage('beta', 'machine.md', { env: here.env, timeoutMs: 500 });
    assert.match(got.detail, /beta did not answer/);
    assert.ok(Date.now() - start < 10000);
    assert.equal((await openMachinePage('', 'machine.md', { env: here.env })).ok, true);
  });
});
