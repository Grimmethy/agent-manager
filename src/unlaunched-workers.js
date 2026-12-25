'use strict';

// Unlaunched-trigger detector (step 1 of 5). Read-only. For each plugin it lists <pluginRoot>/bin/*-trigger.js and reports the triggers the
// watchdog does not launch ('unlaunched') or that are deliberately off ('off'). Nothing here runs on a clock: it runs only when a caller
// invokes findUnlaunchedTriggers or the CLI (ADR-0024: no timers, no watchers).
//
// CLI: node src/unlaunched-workers.js --json [--plugins <path>]   prints {items, error?}

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { listWatchdogScripts } = require('./plugin-watchdog-scripts.js');
const { readPluginsManifestResult, PLUGINS_MANIFEST_PATH } = require('./plugins-manifest.js');

const TRIGGER_RE = /-trigger\.js$/;
const TEST_RE = /\.test\.js$/;

// Same option shape as defaultGit in src/review-content-overlap.js: repoRoot -> (args) => stdout.
function defaultGit(repoRoot) {
  return (args) => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', timeout: 20_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
}

// The commit that added the script. Never throws: a failure is reported as since:null plus sinceError.
function sinceOf(git, pluginRoot, rel) {
  try {
    const out = String(git(pluginRoot)(['log', '--diff-filter=A', '--format=%cI', '-1', '--', rel]) || '').trim();
    return { since: out || null };
  } catch (e) {
    return { since: null, sinceError: String((e && e.message) || e) };
  }
}

// Trigger file names in <pluginRoot>/bin. A missing or unreadable bin/ yields nothing.
function builtTriggers(fsImpl, pluginRoot) {
  let names;
  try { names = fsImpl.readdirSync(path.join(pluginRoot, 'bin')); } catch { return []; }
  return names.map(String).filter((n) => TRIGGER_RE.test(n) && !TEST_RE.test(n)).sort();
}

// entries: the parsed plugins.json array. Returns [{plugin, script, state, since, reason?, sinceError?}] ordered by plugin, then script.
function findUnlaunchedTriggers({ entries, fs: fsImpl = fs, git = defaultGit } = {}) {
  const manifest = Array.isArray(entries) ? entries : [];
  const launched = new Set(listWatchdogScripts(manifest).scripts.map((s) => s.abs));
  const items = [];
  for (const entry of manifest) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.registerPath !== 'string' || !entry.registerPath.trim()) continue;
    const plugin = typeof entry.name === 'string' ? entry.name : '';
    const pluginRoot = path.dirname(entry.registerPath.trim());
    const disabled = entry.enabled === false;
    const offMap = entry.watchdogScriptsOff && typeof entry.watchdogScriptsOff === 'object' && !Array.isArray(entry.watchdogScriptsOff) ? entry.watchdogScriptsOff : {};
    const offByAbs = new Map();
    for (const [key, info] of Object.entries(offMap)) {
      if (!key || !String(key).trim()) continue;
      offByAbs.set(path.resolve(pluginRoot, String(key).trim()), info && typeof info === 'object' ? info : {});
    }
    for (const name of builtTriggers(fsImpl, pluginRoot)) {
      const abs = path.resolve(pluginRoot, 'bin', name);
      const rel = path.join('bin', name);
      const off = offByAbs.get(abs);
      let state;
      let reason;
      let since;
      if (disabled) { state = 'off'; reason = 'plugin disabled'; }
      else if (off) {
        state = 'off';
        reason = typeof off.reason === 'string' ? off.reason : 'watchdog script off';
        since = typeof off.since === 'string' ? off.since : undefined;
      } else if (!launched.has(abs)) state = 'unlaunched';
      else continue;
      const item = { plugin, script: name, state };
      if (since === undefined) {
        const found = sinceOf(git, pluginRoot, rel);
        item.since = found.since;
        if (found.sinceError) item.sinceError = found.sinceError;
      } else item.since = since;
      if (reason !== undefined) item.reason = reason;
      items.push(item);
    }
  }
  return items.sort((a, b) => (a.plugin < b.plugin ? -1 : a.plugin > b.plugin ? 1 : a.script < b.script ? -1 : a.script > b.script ? 1 : 0));
}

function parseArgs(argv) {
  const out = { json: false, plugins: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--plugins') out.plugins = argv[++i] || null;
    else if (a.startsWith('--plugins=')) out.plugins = a.slice('--plugins='.length) || null;
  }
  return out;
}

function main(argv) {
  const opts = parseArgs(argv);
  const { manifest, error } = readPluginsManifestResult(opts.plugins || PLUGINS_MANIFEST_PATH);
  const payload = error ? { items: [], error } : { items: findUnlaunchedTriggers({ entries: manifest }) };
  if (opts.json) process.stdout.write(JSON.stringify(payload) + '\n');
  else {
    if (error) process.stderr.write(`[unlaunched-workers] ${error}\n`);
    for (const it of payload.items) process.stdout.write(`${it.plugin}\t${it.script}\t${it.state}\n`);
  }
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { findUnlaunchedTriggers, defaultGit };
