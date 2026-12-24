'use strict';

// Keeps a folder page current when it is opened or searched. The request is the trigger: this module compares the
// folder's change time with its page's and writes that one page again only when the folder is newer. It starts no
// timer and never sweeps the disk; the cost is two stats per call, plus one walk of that folder when it changed.
//
// refreshFolderPage -> { status: 'fresh'|'rewritten'|'removed'|'stale'|'failed', writtenAt, notice }
//   fresh      the folder is not newer than its page: nothing is written
//   rewritten  the folder is newer (or the page is missing): the page is written again
//   removed    the folder is gone: its page moves to the archive folder and its links are dropped
//   stale      the folder cannot be read: the page is kept and says it may be old, since when

const fs = require('fs');
const path = require('path');
const { walkMachine } = require('./machine-files.js');
const { buildMachinePages, writeOnePage, pageName, MACHINE_PAGE } = require('./machine-pages.js');

const ARCHIVE_DIR = 'archive';
const NOTICE_RE = /^This page may be old\. Last written (\S+?)\. The folder could not be read/m;

function iso(ms) {
  return new Date(ms).toISOString();
}

// The page's own mtime as the same ISO string fs.stat().mtime gives (it rounds; new Date(mtimeMs) truncates).
function pageIso(page) {
  return page.mtime instanceof Date ? page.mtime.toISOString() : iso(page.mtimeMs);
}

async function statOrNull(fsx, p) {
  try {
    return await fsx.stat(p);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

async function dropLinks(fsx, stateDir, pageFile, name, writeOpts) {
  let text;
  try {
    text = await fsx.readFile(path.join(stateDir, pageFile), 'utf8');
  } catch {
    return;
  }
  const needle = `](${name})`;
  const lines = text.split('\n');
  const kept = lines.filter((l) => !l.includes(needle));
  if (kept.length !== lines.length) await writeOnePage(stateDir, pageFile, kept.join('\n'), writeOpts);
}

async function removeFolder(fsx, stateDir, folderPath, name, writeOpts) {
  const pagePath = path.join(stateDir, name);
  if (await statOrNull(fsx, pagePath)) {
    await fsx.mkdir(path.join(stateDir, ARCHIVE_DIR), { recursive: true });
    await fsx.rename(pagePath, path.join(stateDir, ARCHIVE_DIR, name));
  }
  await dropLinks(fsx, stateDir, MACHINE_PAGE, name, writeOpts);
  const parent = path.dirname(folderPath);
  if (parent !== folderPath) await dropLinks(fsx, stateDir, pageName(parent), name, writeOpts);
}

// options: { stateDir, folderPath, now? (ms), fsImpl? ({ stat, readFile, mkdir, rename } stubs), writeOptions? }
async function refreshFolderPage(options) {
  const { stateDir, folderPath } = options;
  const fsx = { ...fs.promises, ...(options.fsImpl || {}) };
  const writeOpts = options.writeOptions || {};
  const nowMs = options.now === undefined ? Date.now() : Number(options.now);
  const name = pageName(folderPath);
  const pagePath = path.join(stateDir, name);

  let folder;
  let folderErr = null;
  try {
    folder = await fsx.stat(folderPath);
  } catch (e) {
    folderErr = e;
  }

  if (folderErr && (folderErr.code === 'ENOENT' || folderErr.code === 'ENOTDIR')) {
    await removeFolder(fsx, stateDir, folderPath, name, writeOpts);
    return { status: 'removed', writtenAt: null, notice: null };
  }

  let page = null;
  try {
    page = await statOrNull(fsx, pagePath);
  } catch {
    page = null;
  }

  if (folderErr) {
    const code = folderErr.code || folderErr.message;
    if (!page) {
      return { status: 'stale', writtenAt: null, notice: `There is no page for this folder yet, and the folder could not be read (${code}).` };
    }
    let content = '';
    try {
      content = await fsx.readFile(pagePath, 'utf8');
    } catch { /* keep going with an empty body */ }
    const prior = NOTICE_RE.exec(content);
    const since = prior ? prior[1] : pageIso(page);
    const notice = `This page may be old. Last written ${since}. The folder could not be read (${code}).`;
    if (!prior) {
      const err = await writeOnePage(stateDir, name, `${notice}\n\n${content}`, writeOpts);
      if (err !== null) return { status: 'failed', writtenAt: null, notice: `${notice} The notice could not be saved (${err}).` };
    }
    return { status: 'stale', writtenAt: since, notice };
  }

  if (page && !(folder.mtimeMs > page.mtimeMs)) {
    return { status: 'fresh', writtenAt: pageIso(page), notice: null };
  }

  const entries = [];
  for await (const e of walkMachine({ roots: [folderPath], repoRoots: [], priority: false })) entries.push(e);
  const writtenAt = iso(nowMs);
  const model = buildMachinePages(entries, { writtenAt: nowMs });
  const mine = model.pages.find((p) => p.folder === folderPath);
  if (!mine) return { status: 'stale', writtenAt: null, notice: 'The folder could not be listed, so its page was not written.' };
  const err = await writeOnePage(stateDir, name, mine.content, writeOpts);
  if (err !== null) {
    const since = page ? pageIso(page) : 'never';
    return { status: 'failed', writtenAt: null, notice: `This page may be old. Last written ${since}. It could not be written again (${err}).` };
  }
  return { status: 'rewritten', writtenAt, notice: null };
}

// For search hits: refresh each folder page in turn, so results are current before they are shown.
async function refreshFolderPages(stateDir, folderPaths, options = {}) {
  const results = [];
  for (const folderPath of folderPaths) {
    results.push({ folderPath, ...(await refreshFolderPage({ ...options, stateDir, folderPath })) });
  }
  return results;
}

module.exports = { refreshFolderPage, refreshFolderPages, ARCHIVE_DIR };
