'use strict';

// Made-up folders and pages only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openPage } = require('./page-view.js');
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
