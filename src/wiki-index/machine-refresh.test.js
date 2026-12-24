'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { walkMachine } = require('./machine-files.js');
const { buildMachinePages, writeMachinePages, pageName, MACHINE_PAGE } = require('./machine-pages.js');
const { refreshFolderPage, ARCHIVE_DIR } = require('./machine-refresh.js');

async function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'machine-refresh-test-'));
  const root = path.join(base, 'machine');
  const state = path.join(base, 'state');
  fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a', 'one.txt'), '1');
  fs.writeFileSync(path.join(root, 'a', 'b', 'two.txt'), '2');
  const entries = [];
  for await (const e of walkMachine({ roots: [root], repoRoots: [], priority: false })) entries.push(e);
  await writeMachinePages(state, buildMachinePages(entries));
  return { base, root, state, a: path.join(root, 'a'), b: path.join(root, 'a', 'b') };
}

function age(file, secondsAgo) {
  const t = new Date(Date.now() - secondsAgo * 1000);
  fs.utimesSync(file, t, t);
}

test('a changed folder has its page written again', async () => {
  const s = await setup();
  try {
    const page = path.join(s.state, pageName(s.a));
    age(page, 100);
    fs.writeFileSync(path.join(s.a, 'new.txt'), 'n');
    const now = Date.now() + 5000;
    const r = await refreshFolderPage({ stateDir: s.state, folderPath: s.a, now });
    assert.strictEqual(r.status, 'rewritten');
    assert.strictEqual(r.writtenAt, new Date(now).toISOString());
    const text = fs.readFileSync(page, 'utf8');
    assert.ok(text.includes('new.txt'));
    assert.ok(text.includes(`Last written: ${new Date(now).toISOString()}`));
  } finally {
    fs.rmSync(s.base, { recursive: true, force: true });
  }
});

test('an unchanged folder is not written', async () => {
  const s = await setup();
  try {
    const page = path.join(s.state, pageName(s.a));
    const t = new Date(Date.now() + 60000);
    fs.utimesSync(page, t, t);
    const before = fs.readFileSync(page);
    const mtime = fs.statSync(page).mtimeMs;
    const r = await refreshFolderPage({ stateDir: s.state, folderPath: s.a });
    assert.strictEqual(r.status, 'fresh');
    assert.ok(before.equals(fs.readFileSync(page)));
    assert.strictEqual(fs.statSync(page).mtimeMs, mtime);
  } finally {
    fs.rmSync(s.base, { recursive: true, force: true });
  }
});

test('a deleted folder leaves the index', async () => {
  const s = await setup();
  try {
    const bName = pageName(s.b);
    fs.rmSync(s.b, { recursive: true });
    const r = await refreshFolderPage({ stateDir: s.state, folderPath: s.b });
    assert.strictEqual(r.status, 'removed');
    assert.ok(!fs.existsSync(path.join(s.state, bName)));
    assert.ok(fs.existsSync(path.join(s.state, ARCHIVE_DIR, bName)));
    assert.ok(!fs.readFileSync(path.join(s.state, pageName(s.a)), 'utf8').includes(bName));

    const rootName = pageName(s.root);
    assert.ok(fs.readFileSync(path.join(s.state, MACHINE_PAGE), 'utf8').includes(rootName));
    fs.rmSync(s.root, { recursive: true });
    await refreshFolderPage({ stateDir: s.state, folderPath: s.root });
    assert.ok(!fs.readFileSync(path.join(s.state, MACHINE_PAGE), 'utf8').includes(rootName));
  } finally {
    fs.rmSync(s.base, { recursive: true, force: true });
  }
});

test('an unreadable folder keeps the page and says it may be old', async () => {
  const s = await setup();
  try {
    const page = path.join(s.state, pageName(s.a));
    const old = fs.readFileSync(page, 'utf8');
    const mtime = fs.statSync(page).mtime.toISOString();
    const realStat = fs.promises.stat;
    const fsImpl = {
      stat: async (p) => {
        if (p === s.a) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return realStat(p);
      },
    };
    const r = await refreshFolderPage({ stateDir: s.state, folderPath: s.a, fsImpl });
    assert.strictEqual(r.status, 'stale');
    assert.ok(r.notice.includes('may be old'));
    assert.ok(r.notice.includes(mtime));
    const text = fs.readFileSync(page, 'utf8');
    assert.ok(text.includes('may be old'));
    assert.ok(text.includes(old));
  } finally {
    fs.rmSync(s.base, { recursive: true, force: true });
  }
});

test('the folder page shows when it was written, not the newest file time', () => {
  const writtenAt = Date.UTC(2026, 11, 23, 12, 0, 0);
  const entries = [
    { kind: 'dir', path: '/x', mtimeMs: 1000 },
    { kind: 'file', path: '/x/f.txt', size: 1, mtimeMs: 2000 },
  ];
  const page = buildMachinePages(entries, { writtenAt }).pages[0].content;
  assert.ok(page.includes('Last written: 2026-12-23T12:00:00.000Z'));
  assert.ok(page.includes('Newest change: 1970-01-01T00:00:02.000Z'));
});

test('machine-refresh.js has no timer or sleep loop', () => {
  const src = fs.readFileSync(path.join(__dirname, 'machine-refresh.js'), 'utf8');
  assert.ok(!/setInterval|setTimeout|while \(true\)/.test(src));
});
