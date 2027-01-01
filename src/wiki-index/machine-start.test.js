'use strict';

// Made-up folders only. Every path the module reads or writes comes from the env given here.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startMachineIndex, machineSettings } = require('./machine-start.js');
const { writeSystemIndex, systemIndexPath } = require('./system.js');

const SECRET = 'SENTINEL-do-not-copy-7f3a';

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// config: the keys to add to the made-up wiki-index config; a key set to undefined is left out.
function setup(config = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'machine-start-'));
  const root = path.join(base, 'machine');
  for (const f of ['notes/todo.md', 'notes/password.txt', '.ssh/id_rsa', 'app/.env', 'app/api-token.md']) write(path.join(root, f), `${SECRET} ${f}`);
  const env = { HOME: base, WIKI_INDEX_STATE_DIR: path.join(base, 'state'), WIKI_INDEX_CONFIG: path.join(base, 'wiki-index.json') };
  write(env.WIKI_INDEX_CONFIG, JSON.stringify({ machinePages: 'on', machineName: 'alpha', machines: ['alpha', 'beta'], machineRoots: [root], ...config }));
  return { base, root, env };
}

const run = (env, more = {}) => startMachineIndex({ env, priority: false, fetch: false, repos: [], ...more });

// Every file under dir with its content, so "nothing was written" and "no content leaked" look at all of them.
function filesUnder(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}
const snapshot = (dir) => filesUnder(dir).sort().map((f) => `${f}\n${fs.readFileSync(f, 'utf8')}\n${fs.statSync(f).mtimeMs}`).join('\n');
const index = (env) => fs.readFileSync(systemIndexPath(env), 'utf8');

test('switched on: the machine pages are written and the system index links this machine and lists the other', async () => {
  const { env, root } = setup();
  const out = await run(env);
  assert.equal(out.ok, true, out.reason);
  assert.equal(out.status, 'written');
  assert.ok(out.folderPages >= 4, String(out.folderPages));
  assert.ok(fs.readFileSync(path.join(env.WIKI_INDEX_STATE_DIR, 'machine.md'), 'utf8').includes(root));
  assert.match(index(env), /^- \[\[machine\|alpha\]\]$/m);
  assert.match(index(env), /^- beta -- not indexed yet since /m);
});

test('the content of a secret file, or of any file, reaches no page', async () => {
  const { env } = setup();
  await run(env);
  const written = filesUnder(env.WIKI_INDEX_STATE_DIR);
  assert.ok(written.length > 3);
  for (const f of written) assert.ok(!fs.readFileSync(f, 'utf8').includes(SECRET), f);
  const dry = await run(env, { dryRun: true });
  assert.ok(!JSON.stringify(dry).includes(SECRET));
});

test('a dry run writes nothing and says what it would write', async () => {
  for (const [config, options] of [[{ machinePages: 'dry-run' }, {}], [{ machinePages: 'off' }, { dryRun: true }], [{}, { dryRun: true }]]) {
    const { env, base, root } = setup(config);
    const before = snapshot(base);
    const out = await run(env, options);
    assert.equal(out.status, 'dry-run', JSON.stringify(out));
    assert.equal(snapshot(base), before);
    assert.equal(out.wouldWrite.systemIndex, systemIndexPath(env));
    assert.equal(out.wouldWrite.machinePage, path.join(env.WIKI_INDEX_STATE_DIR, 'machine.md'));
    assert.ok(out.folders.some((f) => f.folder === root));
    assert.equal(out.wouldWrite.folderPages, out.folders.length + out.foldersNotShown);
  }
});

test('off until switched on: nothing is walked or written', async () => {
  for (const machinePages of [undefined, 'off', 'yes', true]) {
    const { env } = setup({ machinePages });
    const out = await run(env);
    assert.equal(out.status, 'off', String(machinePages));
    assert.ok(!fs.existsSync(env.WIKI_INDEX_STATE_DIR));
  }
  assert.equal(machineSettings({ ...setup({ machinePages: 'off' }).env, WIKI_MACHINE_PAGES: 'on' }).mode, 'on');
});

test('missing or wrong settings are refused and nothing is written', async () => {
  for (const config of [{ machineName: undefined }, { machineName: 'gamma' }, { machineRoots: [] }, { machineRoots: ['/nonexistent/machine-start'] }]) {
    const { env } = setup(config);
    const out = await run(env);
    assert.equal(out.status, 'refused', JSON.stringify(config));
    assert.equal(out.ok, false);
    assert.ok(!fs.existsSync(env.WIKI_INDEX_STATE_DIR), JSON.stringify(config));
  }
});

test('a later rewrite that names no machines keeps the Machines section, and only while switched on', async () => {
  const { env } = setup();
  await run(env);
  assert.equal(writeSystemIndex([], { env, fetch: false }).ok, true);
  assert.match(index(env), /^- \[\[machine\|alpha\]\]$/m);
  assert.match(index(env), /^- beta -- not indexed yet since /m);
  assert.equal(writeSystemIndex([], { env: { ...env, WIKI_MACHINE_PAGES: 'off' }, fetch: false }).ok, true);
  assert.ok(!index(env).includes('## Machines'));
});

test('a machine page that cannot be written is a failure and the system index is not touched', async () => {
  const { env } = setup();
  const writeFile = async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
  const out = await run(env, { writeFile });
  assert.equal(out.status, 'failed');
  assert.equal(out.ok, false);
  assert.ok(!fs.existsSync(systemIndexPath(env)));
});

// A stand-in for the describe call: one line per file row, and each call is recorded.
function fakeDescribe(calls) {
  return async ({ rows }) => {
    calls.push(rows.length);
    const lines = {};
    for (const r of rows) if (r.kind === 'file') lines[r.path] = { sha: 'stand-in', line: `described ${path.basename(r.path)}` };
    return { lines, described: Object.keys(lines).length, waiting: 0, refused: false, reason: null };
  };
}
const pagesText = (env) => filesUnder(env.WIKI_INDEX_STATE_DIR).filter((f) => !f.endsWith('system-index.md')).map((f) => fs.readFileSync(f, 'utf8')).join('\n');

test('descriptions off (the default): describe is not called and the pages have no description lines', async () => {
  for (const config of [{}, { machineDescriptions: false }]) {
    const { env } = setup(config);
    const calls = [];
    const out = await run(env, { describe: fakeDescribe(calls) });
    assert.equal(out.status, 'written', JSON.stringify(out));
    assert.equal(calls.length, 0);
    assert.equal(out.descriptions, undefined);
    assert.ok(!pagesText(env).includes('## Descriptions'));
  }
});

test('descriptions on: the lines the describe step returns are written into the folder pages', async () => {
  const { env } = setup({ machineDescriptions: true });
  const calls = [];
  const out = await run(env, { describe: fakeDescribe(calls) });
  assert.equal(out.status, 'written', JSON.stringify(out));
  assert.equal(calls.length, 1);
  assert.ok(out.descriptions.described >= 1);
  assert.equal(out.descriptions.reason, null);
  assert.ok(pagesText(env).includes('## Descriptions'));
  assert.ok(pagesText(env).includes('described todo.md'));
});

test('dry run with descriptions on: describe is not called, nothing is written, and the answer says descriptions are on', async () => {
  const { env, base } = setup({ machineDescriptions: true });
  const before = snapshot(base);
  const calls = [];
  const out = await run(env, { dryRun: true, describe: fakeDescribe(calls) });
  assert.equal(out.status, 'dry-run');
  assert.equal(out.descriptions, true);
  assert.equal(calls.length, 0);
  assert.equal(snapshot(base), before);
});

test('a describe step that throws or refuses keeps the pages already written and reports it', async () => {
  const { env } = setup({ machineDescriptions: true });
  const thrown = await run(env, { describe: async () => { throw new Error('model down'); } });
  assert.equal(thrown.status, 'written', JSON.stringify(thrown));
  assert.equal(thrown.descriptions.described, 0);
  assert.equal(thrown.descriptions.waiting, null);
  assert.match(thrown.descriptions.reason, /model down/);
  assert.ok(fs.existsSync(path.join(env.WIKI_INDEX_STATE_DIR, 'machine.md')));
  assert.ok(!pagesText(env).includes('## Descriptions'));

  const refusedOut = await run(env, { describe: async () => ({ lines: {}, described: 0, waiting: 2, refused: true, reason: 'no local model' }) });
  assert.equal(refusedOut.descriptions.reason, 'no local model');
  assert.equal(refusedOut.descriptions.waiting, 2);
  assert.ok(fs.existsSync(systemIndexPath(env)));
});
