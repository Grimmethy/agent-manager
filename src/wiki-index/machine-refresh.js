'use strict';

// Refreshes one folder's page in the wiki index. The caller invokes refreshFolderPage once per folder; nothing here starts on a schedule.
// The fast path is two stat calls and no walk. A walk happens only when the folder is newer than its page or the page is missing.
// A folder that is gone has its page moved into an archive folder, never deleted.

const fs = require('fs');
const path = require('path');
const { walkMachine, isLeftOut } = require('./machine-files.js');
const { buildMachinePages, writeOnePage, pageName } = require('./machine-pages.js');

const ARCHIVE_DIR = 'archive';
const OLD_PREFIX = 'This page may be old.';

function oldNotice(time) {
  return `${OLD_PREFIX} Last written ${time}. The folder could not be read`;
}

async function statOrNull(p, statFn) {
  try {
    return await statFn(p);
  } catch {
    return null;
  }
}

// The folder could not be read: keep the old page and put the notice above it.
async function markStale(dir, root, pageStat, options) {
  const pagePath = path.join(dir, pageName(root));
  const time = pageStat ? pageStat.mtime.toISOString() : 'unknown';
  let old = '';
  try {
    old = await fs.promises.readFile(pagePath, 'utf8');
  } catch {
    old = '';
  }
  const body = old.split('\n').filter((line) => !line.startsWith(OLD_PREFIX)).join('\n');
  const notice = oldNotice(time);
  const err = await writeOnePage(dir, pageName(root), `${notice}\n${body}`, options);
  if (err !== null) throw new Error(`folder page for ${root} could not be written: ${err}`);
  return { status: 'stale', writtenAt: pageStat ? time : null, notice };
}

// Moves the stale page into the archive folder. Never deletes it.
async function archive(dir, root) {
  const from = path.join(dir, pageName(root));
  try {
    await fs.promises.stat(from);
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  const archiveDir = path.join(dir, ARCHIVE_DIR);
  await fs.promises.mkdir(archiveDir, { recursive: true });
  const to = path.join(archiveDir, `${path.basename(from, '.md')}.removed-${Date.now()}.md`);
  await fs.promises.rename(from, to);
}

// Rebuilds this one folder's page from a walk of just that folder.
async function rebuild(dir, root, pageStat, options) {
  const writtenMs = Number.isFinite(options.writtenAt) ? options.writtenAt : Date.now();
  const entries = [];
  for await (const entry of walkMachine({ env: options.env, roots: [root], repoRoots: [], priority: false })) entries.push(entry);
  const model = buildMachinePages(entries, { writtenAt: writtenMs });
  const page = model.pages.find((p) => p.folder === root);
  if (!page) return markStale(dir, root, pageStat, options);
  const err = await writeOnePage(dir, pageName(root), page.content, options);
  if (err !== null) throw new Error(`folder page for ${root} could not be written: ${err}`);
  return { status: 'rewritten', writtenAt: new Date(writtenMs).toISOString(), notice: null };
}

// options: { env? (the settings), statFn? (default fs.promises.stat), writtenAt? (ms), writeFile?, rename? (passed to writeOnePage) }
// -> { status: 'fresh'|'rewritten'|'removed'|'left-out'|'stale', writtenAt, notice }
async function refreshFolderPage(stateDir, folderPath, options = {}) {
  const statFn = options.statFn || fs.promises.stat;
  const dir = path.resolve(stateDir);
  const root = path.resolve(folderPath);
  const pagePath = path.join(dir, pageName(root));

  // A folder the settings leave out is not looked at; an earlier page of it is moved to the archive.
  if (isLeftOut(root, options.env || process.env)) {
    await archive(dir, root);
    return { status: 'left-out', writtenAt: null, notice: null };
  }

  let folderStat;
  try {
    folderStat = await statFn(root);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') {
      await archive(dir, root);
      return { status: 'removed', writtenAt: null, notice: null };
    }
    return markStale(dir, root, await statOrNull(pagePath, statFn), options);
  }

  const pageStat = await statOrNull(pagePath, statFn);
  if (pageStat && folderStat.mtimeMs <= pageStat.mtimeMs) {
    return { status: 'fresh', writtenAt: pageStat.mtime.toISOString(), notice: null };
  }
  return rebuild(dir, root, pageStat, options);
}

module.exports = { refreshFolderPage };
