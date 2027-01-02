'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { refreshFolderPage } = require('./machine-refresh.js');
const { pageName } = require('./machine-pages.js');

const PAST = new Date('2020-01-01T00:00:00Z');
const LATER = new Date('2020-02-01T00:00:00Z');

// Runs one case in a fresh temp tree: a state folder and one folder with a file. Removed afterwards.
async function withTree(run) {
  const base = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'machine-refresh-'));
  try {
    const stateDir = path.join(base, 'state');
    const folder = path.join(base, 'docs');
    await fs.promises.mkdir(stateDir);
    await fs.promises.mkdir(folder);
    await fs.promises.writeFile(path.join(folder, 'a.txt'), 'hello');
    await run({ base, stateDir, folder, pagePath: path.join(stateDir, pageName(folder)) });
  } finally {
    await fs.promises.rm(base, { recursive: true, force: true });
  }
}

test('a folder newer than its page is rewritten', () => withTree(async (t) => {
  await fs.promises.writeFile(t.pagePath, 'old page');
  await fs.promises.utimes(t.pagePath, PAST, PAST);
  await fs.promises.utimes(t.folder, LATER, LATER);
  const r = await refreshFolderPage(t.stateDir, t.folder, { writtenAt: Date.parse('2021-01-01T00:00:00Z') });
  assert.equal(r.status, 'rewritten');
  assert.equal(r.writtenAt, '2021-01-01T00:00:00.000Z');
  const body = await fs.promises.readFile(t.pagePath, 'utf8');
  assert.notEqual(body, 'old page');
  assert.match(body, /^# /);
}));

test('an unchanged folder is fresh and its page is not rewritten', () => withTree(async (t) => {
  await fs.promises.writeFile(t.pagePath, 'current page');
  await fs.promises.utimes(t.pagePath, LATER, LATER);
  await fs.promises.utimes(t.folder, PAST, PAST);
  let writes = 0;
  const r = await refreshFolderPage(t.stateDir, t.folder, {
    writeFile: async () => { writes += 1; },
  });
  assert.equal(r.status, 'fresh');
  assert.equal(writes, 0);
  assert.equal(await fs.promises.readFile(t.pagePath, 'utf8'), 'current page');
}));

test('a folder with no page yet is rewritten, not fresh', () => withTree(async (t) => {
  const r = await refreshFolderPage(t.stateDir, t.folder, {});
  assert.equal(r.status, 'rewritten');
  assert.match(await fs.promises.readFile(t.pagePath, 'utf8'), /^# /);
}));

test('a folder that no longer exists is removed and its page is archived, not deleted', () => withTree(async (t) => {
  const gone = path.join(t.base, 'gone');
  const gonePage = path.join(t.stateDir, pageName(gone));
  await fs.promises.writeFile(gonePage, 'stale page body');
  const r = await refreshFolderPage(t.stateDir, gone, {});
  assert.equal(r.status, 'removed');
  assert.equal(fs.existsSync(gonePage), false);
  const archived = await fs.promises.readdir(path.join(t.stateDir, 'archive'));
  assert.equal(archived.length, 1);
  assert.equal(
    await fs.promises.readFile(path.join(t.stateDir, 'archive', archived[0]), 'utf8'),
    'stale page body',
  );
}));

test('an unreadable folder gets a may-be-old page with the page write time', () => withTree(async (t) => {
  await fs.promises.writeFile(t.pagePath, 'page body');
  await fs.promises.utimes(t.pagePath, PAST, PAST);
  const statFn = async (p) => {
    if (p === t.folder) {
      const err = new Error('permission denied');
      err.code = 'EACCES';
      throw err;
    }
    return fs.promises.stat(p);
  };
  const r = await refreshFolderPage(t.stateDir, t.folder, { statFn });
  const time = PAST.toISOString();
  assert.equal(r.status, 'stale');
  assert.equal(r.writtenAt, time);
  const body = await fs.promises.readFile(t.pagePath, 'utf8');
  assert.ok(body.startsWith(`This page may be old. Last written ${time}. The folder could not be read`));
  assert.ok(body.includes('page body'));
}));
