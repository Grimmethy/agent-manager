'use strict';

// One page per folder of the machine, for the wiki index, plus the machine page that links the top-level folders.
// buildMachinePages is pure: it takes walker entries (machine-files.js walkMachine) and returns the pages.
// writeMachinePages writes them into the state folder only, one file at a time, each through a temp file then a rename.
// A page that cannot be written keeps its previous file, and the machine page says since when (that file's mtime).
// The caller runs one build per walk; this module starts nothing by itself.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MACHINE_PAGE = 'machine.md';

// Default extensions of program, game asset and generated files. The owner's config can replace this list.
const DEFAULT_BULK_EXTS = [
  '.exe', '.dll', '.so', '.dylib', '.jar', '.class', '.pyc', '.o', '.a', '.wasm', '.pak', '.bin', '.iso',
  '.zip', '.tar', '.gz', '.7z', '.png', '.jpg', '.jpeg', '.gif', '.mp3', '.mp4', '.wav', '.ogg', '.mov',
  '.psd', '.blend', '.fbx', '.ttf', '.tmp',
];

function pageName(folderPath) {
  return `folder-${crypto.createHash('sha1').update(folderPath).digest('hex').slice(0, 16)}.md`;
}

function cell(text) {
  return String(text).replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
}

function stamp(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : 'unknown';
}

function link(text, name) {
  return `[${cell(text)}](${name})`;
}

// The folder's own write time first when known, then the newest child change on its own line.
function lastWrittenLines(f, writtenAt) {
  if (!writtenAt) return [`Last written: ${stamp(f.last)}`, ''];
  return [`Last written: ${stamp(writtenAt)}`, '', `Newest change under this folder: ${stamp(f.last)}`, ''];
}

function renderFolder(f, folders, descriptions, writtenAt = null) {
  const out = [
    `# ${cell(f.path)}`, '',
    ...lastWrittenLines(f, writtenAt),
    link('Machine page', MACHINE_PAGE), '',
    '## Folders', '',
  ];
  if (f.subs.length === 0 && f.leftOut.length === 0) out.push('None.');
  for (const s of f.subs) out.push(`- ${link(path.basename(s), pageName(s))}`);
  for (const s of f.leftOut) out.push(`- ${cell(path.basename(s))}: left out by the settings`);
  out.push('', '## Files', '');
  if (f.repo) {
    out.push(`This folder is a repo. Its map is ${f.map ? cell(f.map) : 'not listed'}.`);
  } else if (f.files.length === 0) {
    out.push('None.');
  } else if (f.bulk) {
    const bytes = f.files.reduce((n, x) => n + x.size, 0);
    const last = f.files.reduce((m, x) => Math.max(m, x.mtimeMs), 0);
    out.push(
      '| Rows | Size | Last written |', '| --- | --- | --- |',
      `| ${f.files.length} files, bulk (program, game asset or generated) | ${bytes} bytes | ${stamp(last)} |`,
    );
  } else {
    out.push('| Name | Size | Last written |', '| --- | --- | --- |');
    for (const x of f.files) {
      out.push(`| ${cell(path.basename(x.path))} | ${x.size} bytes | ${stamp(x.mtimeMs)} |`);
    }
  }
  const described = f.files.filter((x) => descriptions && descriptions[x.path] && descriptions[x.path].line);
  if (!f.repo && !f.bulk && described.length) {
    out.push('', '## Descriptions', '');
    for (const x of described) out.push(`- ${cell(path.basename(x.path))}: ${cell(descriptions[x.path].line)}`);
  }
  void folders;
  return out.join('\n') + '\n';
}

// entries: walkMachine output. options: { bulkExts? (array of extensions, default DEFAULT_BULK_EXTS) }
// -> { machineName, pages: [{ folder, name, content }], unreachable: [folder paths], renderMachine(kept?) }
// kept: [{ folder, keptFrom }] for pages a run could not write (see writeMachinePages).
function buildMachinePages(entries, options = {}) {
  // options.descriptions: { path: { line } } from machine-describe.js; options.counts: { described, waiting }. Both optional.
  const descriptions = options.descriptions || null;
  const counts = options.counts || null;
  // options.writtenAt: ms time this folder's pages are written; shown as the folder page's own Last written. Optional.
  const writtenAt = Number.isFinite(options.writtenAt) ? options.writtenAt : null;
  const bulkExts = new Set((options.bulkExts || DEFAULT_BULK_EXTS).map((e) => e.toLowerCase()));
  const folders = new Map();
  const others = [];

  const folderAt = (p) => {
    let f = folders.get(p);
    if (!f) {
      f = { path: p, subs: [], leftOut: [], files: [], repo: false, map: null, mtimeMs: 0, bulk: false, last: 0 };
      folders.set(p, f);
    }
    return f;
  };

  for (const e of entries) {
    if (e.kind === 'dir') {
      folderAt(e.path).mtimeMs = e.mtimeMs || 0;
    } else if (e.kind === 'repo') {
      const f = folderAt(e.path);
      f.repo = true;
      f.map = e.map || null;
      f.mtimeMs = e.mtimeMs || 0;
    } else if (e.kind === 'file' || e.kind === 'other') {
      folderAt(path.dirname(e.path)).files.push({ path: e.path, size: e.size || 0, mtimeMs: e.mtimeMs || 0 });
    } else {
      others.push(e);
    }
  }

  // A left-out folder is named on its parent's page; one whose parent is not listed (a root itself) is named on the machine page.
  const leftOut = others.filter((e) => e.kind === 'left-out');
  const notWalked = others.filter((e) => e.kind !== 'left-out');
  for (const e of leftOut) {
    const parent = folders.get(path.dirname(e.path));
    if (parent && parent.path !== e.path) parent.leftOut.push(e.path);
    else notWalked.push(e);
  }

  // Link every folder under its parent folder when that parent is one of ours; otherwise it is top-level.
  const top = [];
  for (const f of folders.values()) {
    const parent = path.dirname(f.path);
    if (parent !== f.path && folders.has(parent)) folders.get(parent).subs.push(f.path);
    else top.push(f.path);
    f.bulk = f.files.length > 0 && f.files.every((x) => bulkExts.has(path.extname(x.path).toLowerCase()));
  }

  // Last written = newest entry under the folder.
  const settle = (f) => {
    let t = f.mtimeMs;
    for (const x of f.files) t = Math.max(t, x.mtimeMs);
    for (const s of f.subs) t = Math.max(t, settle(folders.get(s)));
    f.last = t;
    return t;
  };
  for (const p of top) settle(folders.get(p));

  // Reachability from the machine page: folders not reached by links are listed, never dropped.
  const reached = new Set();
  const queue = [...top];
  while (queue.length) {
    const p = queue.shift();
    if (reached.has(p)) continue;
    reached.add(p);
    queue.push(...folders.get(p).subs);
  }
  const unreachable = [...folders.keys()].filter((p) => !reached.has(p));

  const pages = [...folders.values()].map((f) => ({
    folder: f.path,
    name: pageName(f.path),
    content: renderFolder(f, folders, descriptions, writtenAt),
  }));

  const renderMachine = (kept = []) => {
    const fileCount = [...folders.values()].reduce((n, f) => n + f.files.length, 0);
    const last = top.reduce((m, p) => Math.max(m, folders.get(p).last), 0);
    const out = [
      '# Machine', '',
      `Folders: ${folders.size}. Files: ${fileCount}. Last written: ${stamp(last)}.`,
      `Unreachable folders: ${unreachable.length}.`,
      ...(counts ? [`Described: ${counts.described}. Waiting: ${counts.waiting}.`] : []), '',
      '## Top-level folders', '',
      '| Folder | Folders | Files | Last written |', '| --- | --- | --- | --- |',
    ];
    for (const p of top) {
      const f = folders.get(p);
      out.push(`| ${link(p, pageName(p))} | ${f.subs.length} | ${f.files.length} | ${stamp(f.last)} |`);
    }
    out.push('', '## Not walked', '');
    if (leftOut.length) out.push(`Left out by the settings: ${leftOut.length} folder(s), each named on its parent page or below.`, '');
    if (notWalked.length === 0) out.push('None.');
    for (const o of notWalked) {
      out.push(`- ${o.kind}: ${cell(o.path)}${o.reason ? ` (${cell(o.reason)})` : ''}`);
    }
    out.push('', '## Pages kept from an earlier run', '');
    if (kept.length === 0) out.push('None.');
    for (const k of kept) {
      out.push(`- ${cell(k.folder)}: kept from ${k.keptFrom || 'no earlier file'}`);
    }
    return out.join('\n') + '\n';
  };

  return { machineName: MACHINE_PAGE, pages, unreachable, renderMachine };
}

// Writes one page into stateDir through a temp file then a rename. The only write path into the state folder.
// options: { writeFile?, rename? } stubs for tests. -> null on success, else the error code or message.
async function writeOnePage(stateDir, name, content, options = {}) {
  const writeFile = options.writeFile || fs.promises.writeFile;
  const rename = options.rename || fs.promises.rename;
  const root = path.resolve(stateDir);
  const target = path.resolve(root, name);
  if (path.dirname(target) !== root) throw new Error(`page name would leave the state folder: ${name}`);
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, content);
    await rename(tmp, target);
    return null;
  } catch (e) {
    await fs.promises.unlink(tmp).catch(() => {});
    return e.code || e.message;
  }
}

// Writes every page into stateDir (created if missing) and nothing else. Folder pages first, then the machine page,
// which names each folder page that could not be written and the mtime of the file it kept.
// options: { writeFile?, rename? } stubs for tests. -> { written, failures, machine }
async function writeMachinePages(stateDir, model, options = {}) {
  const root = path.resolve(stateDir);
  await fs.promises.mkdir(root, { recursive: true });

  const dest = (name) => {
    const p = path.resolve(root, name);
    if (path.dirname(p) !== root) throw new Error(`page name would leave the state folder: ${name}`);
    return p;
  };
  const priorTime = async (p) => {
    try {
      return (await fs.promises.stat(p)).mtime.toISOString();
    } catch {
      return null;
    }
  };
  const put = (name, content) => writeOnePage(stateDir, name, content, options);

  const written = [];
  const failures = [];
  for (const page of model.pages) {
    const err = await put(page.name, page.content);
    if (err === null) {
      written.push(page.name);
      continue;
    }
    failures.push({
      folder: page.folder,
      page: page.name,
      reason: String(err),
      keptFrom: await priorTime(dest(page.name)),
    });
  }

  const kept = failures.map((f) => ({ folder: f.folder, keptFrom: f.keptFrom }));
  const machineErr = await put(model.machineName, model.renderMachine(kept));
  return {
    written,
    failures,
    machine: machineErr === null ? 'written' : { reason: String(machineErr), kept: 'previous machine page' },
  };
}

module.exports = { buildMachinePages, writeMachinePages, writeOnePage, pageName, MACHINE_PAGE, DEFAULT_BULK_EXTS };
