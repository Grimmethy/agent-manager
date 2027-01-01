'use strict';

// The starter of the machine index: one command that writes this machine's folder pages (writeMachinePages) and then the system
// index with its Machines section (writeSystemIndex). It starts nothing by itself: no timer, and it is off until switched on.
//
//   node src/wiki-index/machine-start.js             runs as the switch says
//   node src/wiki-index/machine-start.js --dry-run   writes nothing and says what it would write, whatever the switch says
//
// Settings, in the local wiki-index config (cloud.js configPath), so no machine name is in the code:
//   machinePages   off (default) | dry-run | on      WIKI_MACHINE_PAGES wins over it
//   machineName    this machine's name
//   machines       every machine name, in row order (default: this machine only)
//   machineRoots   the folders to list (machine-files.js)
//   machineLeaveOut   folders not walked: absolute paths, and plain folder names that count anywhere (machine-files.js)
//   machineDescriptions   off (default) | on: after the pages are written, one-line descriptions of the files go into them (machine-describe.js, local model only)
// The pages hold names, sizes and times. Only machineDescriptions on opens files (those machine-secrets.js allows) and sends them to the local model.

const fs = require('fs');
const path = require('path');
const { configPath } = require('./cloud.js');
const state = require('./state.js');
const { walkMachine, machineRoots, machineLeaveOut } = require('./machine-files.js');
const { buildMachinePages, writeMachinePages, MACHINE_PAGE } = require('./machine-pages.js');
const { machineRows, readLastPages, writeLastPages } = require('./machine-rows.js');

const SHOWN = 20;
const DESCRIPTIONS_FILE = 'machine-descriptions.json';

function readConfig(env) {
  const file = configPath(env);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`wiki-index: ${file} cannot be read: ${e.message}`);
    return {};
  }
}

// -> { mode: 'off'|'dry-run'|'on', name, names }. Anything but "dry-run" or "on" is off.
function machineSettings(env = process.env) {
  const config = readConfig(env);
  const asked = String(env.WIKI_MACHINE_PAGES || config.machinePages || '').trim().toLowerCase();
  const text = (v) => (typeof v === 'string' ? v.trim() : '');
  const name = text(config.machineName);
  const listed = Array.isArray(config.machines) ? config.machines.map(text).filter(Boolean) : [];
  return {
    mode: asked === 'on' || asked === 'dry-run' ? asked : 'off',
    name,
    names: listed.length ? [...new Set(listed)] : [name].filter(Boolean),
    descriptions: config.machineDescriptions === true || text(config.machineDescriptions).toLowerCase() === 'on',
  };
}

// What every other writer of the system index passes, so a later rewrite keeps the Machines section. -> null unless switched on.
// Only this machine's pages are on this machine; the other rows keep their stored date.
function indexMachines(env = process.env) {
  if (!env.WIKI_INDEX_CONFIG && !env.HOME) return null; // as state.js: an environment with neither reads no config
  const { mode, name, names } = machineSettings(env);
  if (mode !== 'on' || !names.includes(name)) return null;
  const has = fs.existsSync(path.join(state.stateDir(env), MACHINE_PAGE));
  return { names, pagesByMachine: has ? { [name]: [MACHINE_PAGE] } : {} };
}

// The projects list is missing on this machine: its read fails on open with ENOENT. Any other problem with the list is not this case.
function projectsListMissing(env) {
  try {
    state.registeredRepos(env);
    return false;
  } catch (e) {
    return e.code === 'ENOENT' && e.syscall === 'open';
  }
}

const plain = (text) => String(text).replace(/[[\]|#\r\n`]/g, ' ').trim();
const trimEnd = (lines) => {
  const out = [...lines];
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
};

// The Machines section as system.js writes it, and the last-pages map to store.
function machinesSection(dir, names, pagesByMachine, now) {
  const lastPages = readLastPages(dir);
  const rows = machineRows({ machines: names, pagesByMachine, lastPagesByMachine: lastPages, now });
  const machineMap = { ...lastPages };
  const lines = ['## Machines', ''];
  for (const row of rows) {
    if (row.kind === 'linked') {
      machineMap[row.machine] = now;
      lines.push(`- [[${row.href.replace(/\.md$/, '')}|${plain(row.text)}]]`);
    } else {
      if (machineMap[row.machine] === undefined) machineMap[row.machine] = row.since;
      lines.push(`- ${plain(row.machine)} -- ${row.text} since ${plain(row.since)}`);
    }
  }
  return { lines, machineMap };
}

// Only the Machines section of the existing text is replaced or added; every other line stays as it is.
function withMachinesSection(text, section) {
  const lines = trimEnd(text.split('\n'));
  const start = lines.indexOf('## Machines');
  let kept = lines;
  if (start >= 0) {
    let end = start + 1;
    while (end < lines.length && !lines[end].startsWith('## ')) end++;
    kept = [...lines.slice(0, start), ...lines.slice(end)];
  }
  const at = kept.indexOf('## Not indexed');
  const head = trimEnd(at >= 0 ? kept.slice(0, at) : kept);
  const tail = at >= 0 ? kept.slice(at) : [];
  return `${[...head, '', ...section, ...(tail.length ? ['', ...tail] : [])].join('\n')}\n`;
}

// No projects list: the existing system index keeps its repo rows and gets its Machines section rewritten, or is created with that section alone.
function writeMachinesOnly(dir, names, pagesByMachine) {
  const file = path.join(dir, 'system-index.md');
  let text = null;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const { lines, machineMap } = machinesSection(dir, names, pagesByMachine, new Date().toISOString());
  state.writeText(file, withMachinesSection(text === null ? '# System index' : text, lines));
  writeLastPages(dir, machineMap);
  return { ok: true, path: file, kept: text !== null };
}

// options: { env?, dryRun?, priority? (walkMachine), writeFile?, rename? (writeMachinePages), fetch? (writeSystemIndex), repos? }
// -> { ok, status: 'off'|'dry-run'|'written'|'refused'|'failed', reason?, ... }
async function startMachineIndex(options = {}) {
  const env = options.env || process.env;
  const { mode, name, names, descriptions } = machineSettings(env);
  const dryRun = options.dryRun === true || mode === 'dry-run';
  if (mode === 'off' && !dryRun) return { ok: true, status: 'off', reason: `not switched on: set "machinePages" to "on" in ${configPath(env)}` };

  const refused = (reason) => ({ ok: false, status: 'refused', reason });
  if (!name) return refused(`no "machineName" in ${configPath(env)}`);
  if (!names.includes(name)) return refused(`"machineName" ${name} is not in "machines"`);
  const roots = machineRoots(env);
  if (!roots.length) return refused(`no "machineRoots" in ${configPath(env)}`);

  // A leave-out entry that cannot be used would let the walk into a folder the owner meant to keep out.
  const { bad } = machineLeaveOut(env);
  if (bad.length) return refused(`"machineLeaveOut" in ${configPath(env)} has entries that are neither an absolute path nor a plain folder name: ${bad.join(', ').slice(0, 300)}`);

  const entries = [];
  for await (const entry of walkMachine({ env, roots, priority: options.priority })) entries.push(entry);
  const model = buildMachinePages(entries, { writtenAt: Date.now() });
  // Every root missing or unreadable: keep the pages of the last good run.
  if (!model.pages.length) return refused(`no folder could be listed under: ${roots.join(', ')}`);

  const dir = state.stateDir(env);
  const indexPath = path.join(dir, 'system-index.md');
  const missingList = options.repos === undefined && projectsListMissing(env);
  const indexCase = missingList ? (fs.existsSync(indexPath) ? 'rows-kept' : 'machines-only') : null;
  if (dryRun) {
    let indexWritable = null;
    if (indexCase === 'rows-kept') {
      try { fs.accessSync(indexPath, fs.constants.R_OK | fs.constants.W_OK); indexWritable = true; } catch { indexWritable = false; }
    }
    return {
      ok: true, status: 'dry-run', machine: name, machines: names, descriptions,
      ...(missingList ? { projectsList: 'missing', systemIndexCase: indexCase, systemIndexWritable: indexWritable } : {}),
      ...(indexWritable === false ? { reason: `the system index cannot be read or written, so the run would fail at that step: ${indexPath}` } : {}),
      wouldWrite: { machinePage: path.join(dir, MACHINE_PAGE), systemIndex: indexPath, folderPages: model.pages.length },
      folders: model.pages.slice(0, SHOWN).map((p) => ({ folder: p.folder, page: p.name })),
      foldersNotShown: Math.max(0, model.pages.length - SHOWN),
      leftOut: entries.filter((e) => e.kind === 'left-out').length,
      notWalked: entries.filter((e) => ['root-missing', 'unreadable', 'loop', 'link'].includes(e.kind)).length,
    };
  }

  let pages = await writeMachinePages(dir, model, { writeFile: options.writeFile, rename: options.rename });
  if (pages.machine !== 'written') return { ok: false, status: 'failed', reason: `the machine page was not written: ${pages.machine.reason}`, failures: pages.failures };
  // Descriptions (machineDescriptions on): only after the pages above are written. A refusal or failure keeps those pages and is reported in the answer.
  let described = null;
  if (descriptions) {
    try {
      const describe = options.describe || require('./machine-describe.js').describeMachine;
      const out = await describe({ rows: entries, options: { storePath: path.join(dir, DESCRIPTIONS_FILE), env } });
      described = { described: out.described, waiting: out.waiting, reason: out.reason || null };
      if (Object.keys(out.lines || {}).length) {
        const again = buildMachinePages(entries, { writtenAt: Date.now(), descriptions: out.lines, counts: { described: out.described, waiting: out.waiting } });
        pages = await writeMachinePages(dir, again, { writeFile: options.writeFile, rename: options.rename });
        if (pages.machine !== 'written') described.reason = `the pages with descriptions were not written: ${pages.machine.reason}`;
      }
    } catch (e) {
      described = { described: 0, waiting: null, reason: `describe failed: ${String((e && e.message) || e).slice(0, 200)}` };
    }
  }
  let index;
  if (missingList) {
    try {
      index = writeMachinesOnly(dir, names, { [name]: pages.written });
    } catch (e) {
      index = { ok: false, reason: `the system index was not written: ${e.message}` };
    }
  } else {
    const { writeSystemIndex } = require('./system.js');
    index = writeSystemIndex(options.repos, { env, fetch: options.fetch, machines: { names, pagesByMachine: { [name]: pages.written } } });
  }
  if (!index.ok) return { ok: false, status: 'failed', reason: index.reason, folderPages: pages.written.length };
  const failed = pages.failures.length;
  const caseNote = missingList ? (index.kept ? 'no projects list: the repo rows of the system index were kept, and only its Machines section was written' : 'no projects list and no system index: wrote one with the Machines section alone') : null;
  return {
    ok: failed === 0, status: failed ? 'failed' : 'written', ...(failed ? { reason: `${failed} folder page(s) were not written`, failures: pages.failures } : caseNote ? { reason: caseNote, projectsList: 'missing' } : {}),
    machine: name, folderPages: pages.written.length, systemIndex: index.path,
    ...(described ? { descriptions: described } : {}),
  };
}

module.exports = { startMachineIndex, machineSettings, indexMachines };

if (require.main === module) {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== '--dry-run');
  if (unknown.length) {
    console.error(`unknown argument: ${unknown.join(' ')} (only --dry-run)`);
    process.exitCode = 2;
  } else {
    startMachineIndex({ dryRun: args.includes('--dry-run') })
      .then((out) => { process.stdout.write(`${JSON.stringify(out, null, 2)}\n`); process.exitCode = out.ok ? 0 : 1; })
      .catch((e) => { console.error(e.message); process.exitCode = 1; });
  }
}
