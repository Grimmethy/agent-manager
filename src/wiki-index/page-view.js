#!/usr/bin/env node
'use strict';

// Opening one page of the machine index for the dashboard view. A folder page is written again first when its folder changed
// (machine-refresh.js refreshFolderPage); opening it is the only trigger here, so there is no timer and no sweep.
//
//   node src/wiki-index/page-view.js [page name] [machine]   one JSON line: { ok, name, content, status, writtenAt, notice } or { ok: false, detail }
//   node src/wiki-index/page-view.js --stdin                  the same for this machine, the page name read as {"page": name} from stdin
//
// A page of another machine is opened ON that machine: this script runs there over ssh with --stdin, and only its answer comes back.
// The machines are "machines" in the wiki-index config (machine-start.js), the machine name is its ssh alias, and "machineDirs"
// ({ name: folder of the agent-manager checkout there }) says where to run. Nothing of the request is part of the command.
//
// The request names a page, never a folder: the folder is the one the page's own heading gives, and it is used only when the
// page's name is the hash of that very path (pageName). Only a plain file directly in the index state folder is read.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { configPath } = require('./cloud.js');
const state = require('./state.js');
const { pageName, MACHINE_PAGE } = require('./machine-pages.js');
const { refreshFolderPage } = require('./machine-refresh.js');

const PAGE_NAME = /^(?:system-index|machine|folder-[0-9a-f]{16})\.md$/;
const DEADLINE_MS = 15000;
const REMOTE_MS = 20000; // under the dashboard route's own limit, above the other machine's page deadline
const REMOTE_MAX_CHARS = 16 * 1024 * 1024;
const HOST = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FOLDER = /^[A-Za-z0-9._/][A-Za-z0-9._/-]*$/;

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

// The other machine's answer: ssh with a fixed argv (no shell here), the request on stdin only. -> its last line, or null.
function sshRun({ args, input, timeoutMs }) {
  return new Promise((resolve) => {
    let out = '';
    const child = spawn('ssh', args, { shell: false, stdio: ['pipe', 'pipe', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs); // poll-ok: one deadline for one request
    const done = (value) => { clearTimeout(timer); resolve(value); };
    child.stdout.on('data', (chunk) => { out += chunk; if (out.length > REMOTE_MAX_CHARS) child.kill('SIGKILL'); });
    child.stdin.on('error', () => {});
    child.on('error', () => done(null));
    child.on('close', (code) => done(code === 0 ? out.trim().split('\n').pop() : null));
    child.stdin.end(input);
  });
}

function machineDirs(env) {
  try {
    const dirs = JSON.parse(fs.readFileSync(configPath(env), 'utf8')).machineDirs;
    return dirs && typeof dirs === 'object' ? dirs : {};
  } catch {
    return {};
  }
}

// openPage for a named machine ('' = this one). The answer also carries `machine` (set for another machine only) and `machines`, the other
// configured machines, for the links between them. options: as openPage, and run? (stub of sshRun)
async function openMachinePage(machine, requested, options = {}) {
  const env = options.env || process.env;
  const { name: own, names } = require('./machine-start.js').machineSettings(env);
  const machines = names.filter((n) => n !== own);
  if (!machine || machine === own) return { ...await openPage(requested, options), machines };

  const answer = (more) => ({ ...more, machine, machines });
  const no = (detail) => answer(refused(detail));
  if (!machines.includes(machine) || !HOST.test(machine)) return { ...refused('that is not a configured machine'), machines };
  if (requested && !PAGE_NAME.test(requested)) return no('not a page of the index');
  const dir = machineDirs(env)[machine];
  if (typeof dir !== 'string' || !FOLDER.test(dir)) return no(`no usable "machineDirs" folder is set for ${machine}`);

  const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '--', machine, `cd ${dir} && exec node src/wiki-index/page-view.js --stdin`];
  let got = null;
  try {
    const line = await (options.run || sshRun)({ args, input: JSON.stringify({ page: requested || '' }), timeoutMs: options.timeoutMs || REMOTE_MS });
    got = line ? JSON.parse(line) : null;
  } catch {
    got = null;
  }
  if (!got || typeof got !== 'object') return no(`${machine} did not answer`);
  if (got.stdin !== true) return no(`the page script on ${machine} is older than this one: bring its checkout up to date`);
  const text = (v) => (typeof v === 'string' ? v : null);
  if (got.ok !== true) return no(text(got.detail) || 'the page was not read');
  if (!PAGE_NAME.test(text(got.name) || '') || typeof got.content !== 'string') return no(`${machine} answered no page`);
  return answer({ ok: true, name: got.name, content: got.content, status: text(got.status), writtenAt: text(got.writtenAt), notice: text(got.notice) });
}

module.exports = { openPage, openMachinePage, folderOf, PAGE_NAME };

if (require.main === module) {
  const remoteSide = process.argv.length === 3 && process.argv[2] === '--stdin';
  const run = async () => (remoteSide
    ? { ...await openPage(String(JSON.parse(fs.readFileSync(0, 'utf8')).page || '')), stdin: true }
    : openMachinePage(process.argv[3] || '', process.argv[2]));
  run()
    // A walk that missed the deadline must not hold the request open; a page is only ever replaced by a rename.
    .then((out) => process.stdout.write(`${JSON.stringify(out)}\n`, () => process.exit(0)))
    .catch((e) => process.stdout.write(`${JSON.stringify(refused(String((e && e.message) || e).slice(0, 300)))}\n`, () => process.exit(0)));
}
