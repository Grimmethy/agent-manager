#!/usr/bin/env node
'use strict';

// Opening one page of the machine index for the dashboard view. A folder page is written again first when its folder changed
// (machine-refresh.js refreshFolderPage); opening it is the only trigger here, so there is no timer and no sweep.
//
//   node src/wiki-index/page-view.js [page name]   one JSON line: { ok, name, content, status, writtenAt, notice } or { ok: false, detail }
//
// The request names a page, never a folder: the folder is the one the page's own heading gives, and it is used only when the
// page's name is the hash of that very path (pageName). Only a plain file directly in the index state folder is read.

const fs = require('fs');
const path = require('path');
const state = require('./state.js');
const { pageName, MACHINE_PAGE } = require('./machine-pages.js');
const { refreshFolderPage } = require('./machine-refresh.js');

const PAGE_NAME = /^(?:system-index|machine|folder-[0-9a-f]{16})\.md$/;
const DEADLINE_MS = 15000;

const refused = (detail) => ({ ok: false, detail });

// -> { file } for a page that may be read, or { detail }. A link is refused wherever it points.
function pageFile(dir, name) {
  if (typeof name !== 'string' || !PAGE_NAME.test(name)) return { detail: 'not a page of the index' };
  const file = path.join(dir, name);
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    return { detail: e.code === 'ENOENT' ? 'there is no such page' : `the page cannot be read: ${e.code || e.message}` };
  }
  if (!st.isFile()) return { detail: 'not a plain file in the index folder' };
  return { file };
}

// The folder a folder page is about, or null when the page does not name the path its own name stands for.
function folderOf(name, content) {
  const heading = content.split('\n').find((line) => line.startsWith('# '));
  if (!heading) return null;
  const folder = heading.slice(2).replace(/\\\|/g, '|');
  return path.isAbsolute(folder) && pageName(folder) === name ? folder : null;
}

// options: { env?, deadlineMs?, refresh? (stub of refreshFolderPage) }
async function openPage(requested, options = {}) {
  const env = options.env || process.env;
  const dir = path.resolve(state.stateDir(env));
  const name = requested || (pageFile(dir, 'system-index.md').file ? 'system-index.md' : MACHINE_PAGE);
  const found = pageFile(dir, name);
  if (!found.file) return refused(found.detail);
  let content;
  try { content = fs.readFileSync(found.file, 'utf8'); } catch (e) { return refused(`the page cannot be read: ${e.code || e.message}`); }
  const answer = (more) => ({ ok: true, name, content, status: 'stored', writtenAt: null, notice: null, ...more });
  if (!name.startsWith('folder-')) return answer({});

  const folder = folderOf(name, content);
  if (!folder) return answer({ notice: 'This page may be old. It does not name its folder, so it was not checked.' });

  let timer;
  try {
    const late = new Promise((resolve) => { timer = setTimeout(resolve, options.deadlineMs || DEADLINE_MS, null); }); // poll-ok: one deadline for one request
    const result = await Promise.race([(options.refresh || refreshFolderPage)(dir, folder, { env }), late]);
    if (!result) return answer({ status: 'late', notice: 'This page may be old. Writing it again did not finish in time.' });
    if (result.status === 'removed') return answer({ status: 'removed', content: '', notice: 'This folder no longer exists. Its page was moved to the archive.' });
    if (result.status === 'left-out') return answer({ status: 'left-out', content: '', notice: 'This folder is left out by the settings. Its page was moved to the archive.' });
    const now = pageFile(dir, name);
    if (now.file) content = fs.readFileSync(now.file, 'utf8');
    return answer({ status: result.status, writtenAt: result.writtenAt, notice: result.notice });
  } catch (e) {
    return answer({ status: 'failed', notice: `This page may be old. It could not be written again: ${String((e && e.message) || e).slice(0, 200)}` });
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { openPage, folderOf, PAGE_NAME };

if (require.main === module) {
  openPage(process.argv[2])
    // A walk that missed the deadline must not hold the request open; a page is only ever replaced by a rename.
    .then((out) => process.stdout.write(`${JSON.stringify(out)}\n`, () => process.exit(0)))
    .catch((e) => process.stdout.write(`${JSON.stringify(refused(String((e && e.message) || e).slice(0, 300)))}\n`, () => process.exit(0)));
}
