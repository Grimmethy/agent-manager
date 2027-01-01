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
  if (dryRun) {
    return {
      ok: true, status: 'dry-run', machine: name, machines: names, descriptions,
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
  const { writeSystemIndex } = require('./system.js');
  const index = writeSystemIndex(options.repos, { env, fetch: options.fetch, machines: { names, pagesByMachine: { [name]: pages.written } } });
  if (!index.ok) return { ok: false, status: 'failed', reason: index.reason, folderPages: pages.written.length };
  const failed = pages.failures.length;
  return {
    ok: failed === 0, status: failed ? 'failed' : 'written', ...(failed ? { reason: `${failed} folder page(s) were not written`, failures: pages.failures } : {}),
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
