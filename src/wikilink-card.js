#!/usr/bin/env node
'use strict';

// The wikilink link card (Feature Forge 'WikiLinks callers in agent-manager' FF-4): the dashboard's side of the wikilink command.
//
//   node src/wikilink-card.js card            the card as one JSON line; checked again first when a page was added, moved or removed
//   node src/wikilink-card.js check           checks the codebase maps now; the run writes the records the card reads
//   node src/wikilink-card.js answer          {"id":"b1","action":"approve"|"change","note":"..."} on stdin
//
// The records, the card view and the batches are the wikilink command's (wikiforge wikilink/src/card_run.rs); nothing here reads or writes a
// record. The first scope is the codebase maps only (owner 2026-12-19): `check` copies the repo's docs/agents/codebase-map.md into the state
// folder and checks that copy, so no repo file can be rewritten. The pages the map links to are there as EMPTY files of the same name (from
// docs/ and the skills folder): a link can resolve, and no other page's text is read, checked or counted.
//
// Settings (environment):
//   WIKILINK_BIN        the built wikilink command (required)
//   WIKILINK_STATE_DIR  records, batches, ledger, the map copy and the empty pages; default ~/.local/state/agent-manager/wikilink
//   WIKILINK_REGISTRY   the slug registry; default <state dir>/registry.txt
//   WIKILINK_MAP_REPO   the repo folder whose map is checked; default this repo
//   WIKILINK_SKILLS_DIR the skills folder the map's [[skill/...]] links point into; default ~/.claude/skills

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { reachFile } = require('./wiki-index/reach.js');
const { mapStatusFile } = require('./wiki-index/map-status.js');
const { skippedRows } = require('./wiki-index/node-refresh-pending.js');
const { machineCard } = require('./wiki-index/machine-card.js');

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const MAP_REL = path.join('docs', 'agents', 'codebase-map.md');
// Callers in this repo that still read wiki links with their own code: named while the file still holds the old pattern.
const OLD_CALLERS = [
  { name: 'note-graph builder', file: path.join('python', 'build_note_graph.py'), marker: 'WIKILINK_RE' },
  { name: 'wiki-kb links', file: path.join('wiki-kb', 'src', 'wikilinks.js'), marker: 'WIKILINK_RE' },
];

function config(env = process.env) {
  const state = env.WIKILINK_STATE_DIR || path.join(os.homedir(), '.local', 'state', 'agent-manager', 'wikilink');
  return {
    bin: env.WIKILINK_BIN || '',
    state,
    registry: env.WIKILINK_REGISTRY || path.join(state, 'registry.txt'),
    docs: path.join(state, 'docs'),
    skills: path.join(state, 'skills'),
    records: path.join(state, 'records'),
    batches: path.join(state, 'batches'),
    ledger: path.join(state, 'ledger.tsv'),
    reach: reachFile(env),
    maps: mapStatusFile(env),
    repo: env.WIKILINK_MAP_REPO || PACKAGE_ROOT,
    skillsFrom: env.WIKILINK_SKILLS_DIR || path.join(os.homedir(), '.claude', 'skills'),
    env,
  };
}

function oldCallers(root = PACKAGE_ROOT) {
  return OLD_CALLERS.filter((c) => {
    try {
      return fs.readFileSync(path.join(root, c.file), 'utf8').includes(c.marker);
    } catch {
      return false;
    }
  }).map((c) => c.name);
}

// One run of the command. It always answers one JSON object; anything else is a failure said in words.
function run(cfg, args) {
  if (!cfg.bin) return { ok: false, detail: 'the wikilink command is not set up: WIKILINK_BIN is not set' };
  const done = spawnSync(cfg.bin, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (done.error) return { ok: false, detail: `cannot run ${cfg.bin}: ${done.error.message}` };
  try {
    const answer = JSON.parse(String(done.stdout).trim());
    if (answer && typeof answer === 'object') return answer;
  } catch { /* said below */ }
  const said = String(done.stderr || done.stdout || '').trim().slice(0, 300);
  return { ok: false, detail: said || `${cfg.bin} ended with ${done.status === null ? 'a signal' : `exit code ${done.status}`} and said nothing` };
}

const rootArgs = (cfg) => ['--root', `doc=${cfg.docs}`, '--root', `skill=${cfg.skills}`];

// What a check depends on: the map's text, which pages exist, and the command itself. A page added, moved or removed changes it.
function pageStamp(cfg) {
  const hash = crypto.createHash('sha1');
  const add = (value) => hash.update(`${value}\n`);
  try { const bin = fs.statSync(cfg.bin); add(`${bin.size} ${bin.mtimeMs}`); } catch { add('no command'); }
  try { add(fs.readFileSync(path.join(cfg.repo, MAP_REL), 'utf8')); } catch { add('no map'); }
  for (const dir of [path.join(cfg.repo, 'docs'), cfg.skillsFrom]) eachPage(dir, (rel) => add(rel));
  return hash.digest('hex');
}

// The card, checked again first when what it was checked from has changed (the change is the trigger; there is no timer).
function card(cfg = config()) {
  if (cfg.bin) {
    let last = '';
    try { last = fs.readFileSync(path.join(cfg.state, 'pages.stamp'), 'utf8'); } catch { /* never checked */ }
    if (last !== pageStamp(cfg)) check(cfg);
  }
  const answer = readCard(cfg);
  return answer.ok === true ? { ...answer, repos: repoCounts(cfg), maps: mapCounts(cfg), skipped: skippedCopies(cfg), machines: machineCard(cfg.env) } : answer;
}

// The counts per repo that src/wiki-index/reach.js stored: numbers, names and link slugs only, no file text and no file list.
function repoCounts(cfg) {
  let changed = null;
  try {
    changed = fs.statSync(cfg.reach).mtime.toISOString();
    const stored = JSON.parse(fs.readFileSync(cfg.reach, 'utf8')).repos;
    return Object.keys(stored).sort().map((name) => {
      const r = stored[name] || {};
      if (r.state !== 'checked') return { name, state: 'unchecked', since: r.since || changed, reason: r.reason || 'no readable count' };
      const { state, files, reachable, islands, brokenLinks, missingDescriptions, since } = r;
      return { name, state, files, reachable, islands, brokenLinks, missingDescriptions, since };
    });
  } catch (e) {
    // No file yet: nothing has been counted. A file that is there and cannot be read is said, with since when.
    if (e.code === 'ENOENT') return [];
    return [{ name: 'all repos', state: 'unchecked', since: changed, reason: `the stored counts cannot be read: ${e.message.slice(0, 200)}` }];
  }
}

// The repos without a codebase map and the maps with something wrong, as src/wiki-index/map-status.js last recorded them: names,
// dates, cited paths and slugs, no file text.
function mapCounts(cfg) {
  try {
    const { at, repos } = JSON.parse(fs.readFileSync(cfg.maps, 'utf8'));
    const some = (f) => f && (f.files.length || f.ranges.length || f.links.length);
    return {
      state: 'known',
      at,
      missing: repos.filter((r) => r.hasMap === false).map((r) => ({ name: r.name, since: r.missingSince })),
      failing: repos.filter((r) => some(r.failures)).map((r) => ({ name: r.name, ...r.failures })),
      unchecked: repos.filter((r) => r.state === 'unreadable' || r.linksUnchecked).map((r) => ({ name: r.name, reason: r.reason || r.linksUnchecked })),
    };
  } catch (e) {
    return { state: 'unknown', reason: e.code === 'ENOENT' ? 'no map status has been recorded yet' : `the map status cannot be read: ${e.message.slice(0, 200)}` };
  }
}

// The copies the refresh step last recorded as skipped, one { nodeId, repo, reason } per copy, read only. [] when the store cannot be read.
function skippedCopies(cfg) {
  try {
    return skippedRows(cfg.env);
  } catch {
    return [];
  }
}

// Only the map's folder is checked, so only its row is shown; the skills row holds empty pages and would read as a checked folder.
function readCard(cfg) {
  const answer = run(cfg, ['--records', cfg.records, ...rootArgs(cfg), 'card']);
  if (answer.ok !== true || !Array.isArray(answer.folders)) return answer;
  const folders = answer.folders.filter((f) => String(f.folder).startsWith('doc:')).map((f) => ({ ...f, folder: 'Codebase map' }));
  const batch = answer.batch ? { ...answer.batch, folder: 'Codebase map' } : null;
  return { ...answer, folders, batch };
}

// Every markdown page under `from`, as a path relative to it (linked folders followed once, hidden ones left out), in name order.
function eachPage(from, page, rel = '', seen = new Set()) {
  let names;
  try {
    const real = fs.realpathSync(from);
    if (seen.has(real)) return;
    seen.add(real);
    names = fs.readdirSync(from).sort();
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith('.') || name === 'node_modules') continue;
    let stat;
    try { stat = fs.statSync(path.join(from, name)); } catch { continue; }
    if (stat.isDirectory()) eachPage(path.join(from, name), page, path.join(rel, name), seen);
    else if (name.endsWith('.md')) page(path.join(rel, name));
  }
}

// An empty file for each of those pages, at the same place under `to`.
function emptyPages(from, to) {
  eachPage(from, (rel) => {
    fs.mkdirSync(path.join(to, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(to, rel), '');
  });
}

// Rebuilds the two folders from nothing, so a removed page is gone and a stale map is never counted as checked.
function copyMap(cfg) {
  for (const dir of [cfg.docs, cfg.skills]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }
  emptyPages(path.join(cfg.repo, 'docs'), cfg.docs);
  emptyPages(cfg.skillsFrom, cfg.skills);
  const to = path.join(cfg.docs, path.relative('docs', MAP_REL));
  try {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(cfg.repo, MAP_REL), to);
  } catch {
    fs.rmSync(to, { force: true });
    return [cfg.repo];
  }
  return [];
}

// Registry, validate, and a proposal when no batch is waiting. The records are written by the command as each run ends.
function check(cfg = config(), { callers = oldCallers() } = {}) {
  if (!cfg.bin) return run(cfg, []);
  const stamp = pageStamp(cfg);
  const missing = copyMap(cfg);
  if (missing.length) {
    // A registry that cannot be read makes the run mark the folder unchecked since its last good check.
    run(cfg, ['--registry', path.join(cfg.state, 'no-map'), ...rootArgs(cfg), '--records', cfg.records, 'validate']);
    return { ok: false, detail: `${missing[0]} has no readable ${MAP_REL}`, missing };
  }
  fs.mkdirSync(path.dirname(cfg.registry), { recursive: true });
  const earlier = fs.existsSync(cfg.registry) ? ['--registry', cfg.registry] : [];
  const built = run(cfg, [...earlier, ...rootArgs(cfg), '--out', cfg.registry, 'registry-build']);
  // A failed build still goes on to validate: a bad registry is what marks the folder unchecked.
  const keep = ['--registry', cfg.registry, ...rootArgs(cfg), '--records', cfg.records, '--batches', cfg.batches, '--ledger', cfg.ledger,
    '--old-callers', callers.join(',')];
  const checked = run(cfg, [...keep, 'validate']);
  const failed = [built, checked].find((a) => a.ok !== true);
  if (failed) return { ok: false, detail: failed.detail || failed.error, missing };
  let errors = checked.record_errors || [];
  const now = readCard(cfg);
  if (now.ok === true && !now.batch) {
    const proposed = run(cfg, [...keep, 'propose']);
    if (proposed.ok !== true) return { ok: false, detail: proposed.detail || proposed.error, missing };
    errors = errors.concat(proposed.record_errors || []);
  }
  if (errors.length) return { ok: false, detail: `the check records could not be written: ${errors.join('; ')}`, missing };
  fs.writeFileSync(path.join(cfg.state, 'pages.stamp'), stamp);
  return { ok: true, links: checked.links, counts: checked.counts, missing };
}

// Approve or Change. A refusal is written beside the batch by the command, and also handed back here.
function answer({ id, action, note } = {}, cfg = config()) {
  if (action !== 'approve' && action !== 'change') return { ok: false, detail: 'action must be approve or change' };
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) return { ok: false, detail: 'a batch id is needed' };
  const noteArgs = action === 'change' && typeof note === 'string' && note.trim() ? ['--note', note.replace(/\s+/g, ' ').trim()] : [];
  return run(cfg, [...rootArgs(cfg), '--records', cfg.records, '--batches', cfg.batches, '--ledger', cfg.ledger, '--batch', id, ...noteArgs, action]);
}

function main(command) {
  if (command === 'card') return card();
  if (command === 'check') return check();
  if (command === 'answer') {
    let body;
    try {
      body = JSON.parse(fs.readFileSync(0, 'utf8'));
    } catch {
      return { ok: false, detail: 'expected a JSON object on stdin' };
    }
    return answer(body || {});
  }
  return { ok: false, detail: 'usage: wikilink-card.js card|check|answer' };
}

if (require.main === module) {
  const out = main(process.argv[2]);
  process.stdout.write(`${JSON.stringify(out)}\n`);
  process.exitCode = out.ok === true ? 0 : 1;
}

module.exports = { config, oldCallers, card, check, answer };
