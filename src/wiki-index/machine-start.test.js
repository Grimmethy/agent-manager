'use strict';

// Made-up folders only. Every path the module reads or writes comes from the env given here.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startMachineIndex, machineSettings } = require('./machine-start.js');
const { writeSystemIndex, systemIndexPath } = require('./system.js');
const { walkMachine, machineLeaveOut, isLeftOut } = require('./machine-files.js');
const { refreshFolderPage } = require('./machine-refresh.js');
const { openPage } = require('./page-view.js');
const { pageName } = require('./machine-pages.js');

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

// No projects list: the path given points at a file that does not exist.
const noList = (env, more = {}) => startMachineIndex({ env: { ...env, AGENT_MANAGER_PROJECTS_PATH: path.join(path.dirname(env.WIKI_INDEX_CONFIG), 'no-projects.json') }, priority: false, fetch: false, ...more });

test('no projects list: the repo rows are kept, the Machines section links this machine, and a second run changes nothing', async () => {
  const { env } = setup();
  write(systemIndexPath(env), '# System index\n\n- [[doc/index/sample|Sample]]\n- [[doc/index/other|Other]]\n\n## Not indexed\n\n- gone -- not indexed since 2026-01-01T00:00:00.000Z: it has no map page\n');
  const out = await noList(env);
  assert.equal(out.ok, true, out.reason);
  assert.match(out.reason, /no projects list/);
  const after = index(env);
  assert.ok(after.startsWith('# System index\n\n- [[doc/index/sample|Sample]]\n- [[doc/index/other|Other]]\n\n## Machines\n\n'), after);
  assert.match(after, /^- \[\[machine\|alpha\]\]$/m);
  assert.ok(after.endsWith('\n\n## Not indexed\n\n- gone -- not indexed since 2026-01-01T00:00:00.000Z: it has no map page\n'), after);
  const again = await noList(env);
  assert.equal(again.ok, true, again.reason);
  assert.equal(index(env), after);
});

test('no projects list and no system index: one with the Machines section alone is written', async () => {
  const { env } = setup();
  const out = await noList(env);
  assert.equal(out.ok, true, out.reason);
  const after = index(env);
  assert.ok(after.startsWith('# System index\n\n## Machines\n\n'), after);
  assert.match(after, /^- \[\[machine\|alpha\]\]$/m);
  assert.ok(!after.includes('## Not indexed'));
});

test('an unreadable projects list still fails, with a reason', async () => {
  const { env } = setup();
  const list = path.join(path.dirname(env.WIKI_INDEX_CONFIG), 'bad-projects.json');
  write(list, '[{ not json');
  const out = await startMachineIndex({ env: { ...env, AGENT_MANAGER_PROJECTS_PATH: list }, priority: false, fetch: false });
  assert.equal(out.ok, false);
  assert.equal(out.status, 'failed');
  assert.match(out.reason, /the system index was not written/);
});

test('dry run with no projects list names the case and writes nothing', async () => {
  const { env, base } = setup();
  const list = path.join(base, 'no-projects.json');
  const before = snapshot(base);
  const out = await startMachineIndex({ env: { ...env, AGENT_MANAGER_PROJECTS_PATH: list }, dryRun: true, priority: false, fetch: false });
  assert.equal(out.status, 'dry-run', JSON.stringify(out));
  assert.equal(out.projectsList, 'missing');
  assert.equal(out.systemIndexCase, 'machines-only');
  assert.equal(snapshot(base), before);
  write(systemIndexPath(env), '# System index\n\n- [[doc/index/sample|Sample]]\n');
  const kept = await startMachineIndex({ env: { ...env, AGENT_MANAGER_PROJECTS_PATH: list }, dryRun: true, priority: false, fetch: false });
  assert.equal(kept.systemIndexCase, 'rows-kept');
  assert.equal(kept.systemIndexWritable, true);
});

test('with a projects list the run writes the system index as before', async () => {
  const { env, base } = setup();
  const list = path.join(base, 'projects.json');
  write(list, '[]');
  const out = await startMachineIndex({ env: { ...env, AGENT_MANAGER_PROJECTS_PATH: list }, priority: false, fetch: false });
  assert.equal(out.ok, true, out.reason);
  assert.equal(out.reason, undefined);
  assert.match(index(env), /^- \[\[machine\|alpha\]\]$/m);
});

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

// A made-up tree with two folders of one name at two depths, one folder left out by its path, and one kept.
function leaveOutSetup(leave) {
  const made = setup();
  const { root, env } = made;
  for (const f of ['node_modules/a/x.js', 'app/lib/node_modules/b/y.js', 'scratch/deep/z.txt', 'keep/k.txt', 'keep/scratch.txt']) write(path.join(root, f), 'made up');
  const config = JSON.parse(fs.readFileSync(env.WIKI_INDEX_CONFIG, 'utf8'));
  write(env.WIKI_INDEX_CONFIG, JSON.stringify({ ...config, ...(leave ? { machineLeaveOut: leave(root) } : {}) }));
  return made;
}
const leaveBoth = (root) => ['node_modules', path.join(root, 'scratch')];
const walked = async (env) => { const out = []; for await (const e of walkMachine({ env, repoRoots: [], priority: false })) out.push(e); return out; };
const pageText = (env, folder) => fs.readFileSync(path.join(env.WIKI_INDEX_STATE_DIR, pageName(folder)), 'utf8');
const hasPage = (env, folder) => fs.existsSync(path.join(env.WIKI_INDEX_STATE_DIR, pageName(folder)));

test('leave-out unset: every folder is walked, as before', async () => {
  const { env, root } = leaveOutSetup(null);
  const all = await walked(env);
  assert.equal(all.filter((e) => e.kind === 'left-out').length, 0);
  for (const d of ['node_modules/a', 'scratch/deep']) assert.ok(all.some((e) => e.kind === 'dir' && e.path === path.join(root, d)), d);
  assert.equal(isLeftOut(path.join(root, 'node_modules'), env), false);
});

test('leave-out: a name counts anywhere and a path counts once; one entry each and nothing below', async () => {
  const { env, root } = leaveOutSetup(leaveBoth);
  const all = await walked(env);
  assert.deepEqual(all.filter((e) => e.kind === 'left-out').map((e) => path.relative(root, e.path)).sort(), ['app/lib/node_modules', 'node_modules', 'scratch']);
  assert.ok(!all.some((e) => /(node_modules|scratch)\//.test(e.path)));
  assert.ok(all.some((e) => e.kind === 'file' && e.path === path.join(root, 'keep/scratch.txt')), 'a file with a listed name stays');
});

test('leave-out: a root that is itself left out is one entry, named on the machine page', async () => {
  const { env, root } = leaveOutSetup((r) => [path.dirname(r)]);
  assert.deepEqual((await walked(env)).map((e) => [e.kind, e.path]), [['left-out', root]]);
});

test('leave-out: the parent page says it, the folder gets no page, and the dry run counts it', async () => {
  const { env, root } = leaveOutSetup(leaveBoth);
  const dry = await run(env, { dryRun: true });
  assert.equal(dry.leftOut, 3);
  assert.equal(dry.notWalked, 0);
  assert.equal((await run(env)).ok, true);
  assert.match(pageText(env, root), /^- node_modules: left out by the settings$/m);
  assert.match(pageText(env, root), /^- scratch: left out by the settings$/m);
  assert.match(pageText(env, path.join(root, 'app/lib')), /^- node_modules: left out by the settings$/m);
  for (const d of ['node_modules', 'node_modules/a', 'scratch']) assert.equal(hasPage(env, path.join(root, d)), false, d);
  assert.match(fs.readFileSync(path.join(env.WIKI_INDEX_STATE_DIR, 'machine.md'), 'utf8'), /^Left out by the settings: 3 folder/m);
});

test('leave-out: an earlier page of a left-out folder, or of one below it, is moved to the archive and shows no content', async () => {
  const { env, root } = leaveOutSetup(null);
  await run(env);
  const config = JSON.parse(fs.readFileSync(env.WIKI_INDEX_CONFIG, 'utf8'));
  write(env.WIKI_INDEX_CONFIG, JSON.stringify({ ...config, machineLeaveOut: leaveBoth(root) }));
  const below = path.join(root, 'node_modules/a');
  const shown = await openPage(pageName(below), { env });
  assert.deepEqual([shown.status, shown.content], ['left-out', '']);
  assert.equal(hasPage(env, below), false);
  const out = await refreshFolderPage(env.WIKI_INDEX_STATE_DIR, path.join(root, 'scratch'), { env });
  assert.equal(out.status, 'left-out');
  assert.equal(fs.readdirSync(path.join(env.WIKI_INDEX_STATE_DIR, 'archive')).length, 2);
});

test('leave-out: a refreshed parent page still leaves the folder out', async () => {
  const { env, root } = leaveOutSetup(leaveBoth);
  fs.mkdirSync(env.WIKI_INDEX_STATE_DIR, { recursive: true });
  const out = await refreshFolderPage(env.WIKI_INDEX_STATE_DIR, root, { env });
  assert.equal(out.status, 'rewritten');
  assert.match(pageText(env, root), /^- scratch: left out by the settings$/m);
});

test('leave-out: an entry that cannot be used refuses the run and names it, and nothing is written', async () => {
  for (const bad of [['a/b'], ['..'], [''], [7], 'node_modules']) {
    const { env } = leaveOutSetup(() => bad);
    const out = await run(env);
    assert.equal(out.status, 'refused', JSON.stringify(bad));
    assert.ok(out.reason.includes('machineLeaveOut'), out.reason);
    assert.deepEqual(filesUnder(env.WIKI_INDEX_STATE_DIR), []);
    assert.equal(machineLeaveOut(env).bad.length, 1);
  }
});

test('machineDescriptions takes "on" as the other switches do, and still true', () => {
  for (const [value, want] of [['on', true], [' ON ', true], [true, true], ['off', false], ['yes', false], [undefined, false]]) {
    const { env } = setup({ machineDescriptions: value });
    assert.equal(machineSettings(env).descriptions, want, String(value));
  }
});
