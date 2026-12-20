'use strict';

// Where the wiki index keeps what is local to this machine, and which repos it knows. The system index and the counts name other
// repos, so they live here, outside every repo, and are never committed.
//
// Settings (environment):
//   WIKI_INDEX                  off | dry-run | on; default dry-run (on only after three clean runs)
//   WIKI_INDEX_ROLLOUT          on = a repo that has no index pages yet may be published to (else dry-run); also "rollout" in the config
//   WIKILINK_BIN                the built wikilink command
// When WIKI_INDEX or WIKILINK_BIN is unset, the local config (WIKI_INDEX_CONFIG, default ~/.config/agent-manager/wiki-index.json under
// the environment's HOME) gives "mode" and "wikilinkBin", so a process started with an older environment still has them. A variable wins.
//   WIKI_INDEX_STATE_DIR        default ~/.local/state/agent-manager/wiki-index
//   WIKI_INDEX_CONFIG           repos stated public, whose descriptions cloud Haiku writes (src/wiki-index/cloud.js); default none
//   AGENT_MANAGER_PROJECTS_PATH the projects list; default this checkout's projects.json
//   WIKI_INDEX_PUSH_CHECK       the privacy checker, push_check.py; nothing is published without it (src/wiki-index/privacy.js)

const fs = require('fs');
const os = require('os');
const path = require('path');
const { namePart } = require('./plan.js');

const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');

// -> the config's text value for `key`, or ''. An environment with no HOME and no WIKI_INDEX_CONFIG reads no config.
function localSetting(env, key) {
  const file = env.WIKI_INDEX_CONFIG || (env.HOME ? path.join(env.HOME, '.config', 'agent-manager', 'wiki-index.json') : '');
  if (!file) return '';
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))[key];
    return typeof value === 'string' ? value.trim() : '';
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`wiki-index: ${file} cannot be read, so its "${key}" is not used: ${e.message}`);
    return '';
  }
}

const wikilinkBin = (env = process.env) => env.WIKILINK_BIN || localSetting(env, 'wikilinkBin');

function indexMode(env = process.env) {
  const mode = String(env.WIKI_INDEX || localSetting(env, 'mode')).trim().toLowerCase();
  return mode === 'off' || mode === 'on' ? mode : 'dry-run';
}

// What the steps that reach a repo for the first time run as (roll-out, registration): publishing only when both switches are on.
function rolloutMode(env = process.env) {
  const mode = indexMode(env);
  if (mode !== 'on') return mode;
  return String(env.WIKI_INDEX_ROLLOUT || localSetting(env, 'rollout')).trim().toLowerCase() === 'on' ? 'on' : 'dry-run';
}

const stateDir = (env = process.env) => env.WIKI_INDEX_STATE_DIR || path.join(os.homedir(), '.local', 'state', 'agent-manager', 'wiki-index');

const realOf = (dir) => { try { return fs.realpathSync(dir); } catch { return path.resolve(dir); } };

// The GPU arbiter keeps its tickets in one instances folder. A run started for another repo (its pipeline folder) stays in this
// checkout's, so two local calls never go to the model unseen by each other.
function pinArbiter(env) {
  if (!String(env.AGENT_MANAGER_INSTANCES_DIR || '').trim()) env.AGENT_MANAGER_INSTANCES_DIR = path.join(PACKAGE_ROOT, 'instances');
  return env;
}

// The name a repo's index pages carry: its folder's own name, so a committed page never takes a name from the local projects list.
const repoNameFor = (repoRoot) => namePart(path.basename(realOf(repoRoot)));

// The registered repos, one per real folder: [{ name, label, repoRoot, copy? }]; copy marks a fork or copy of another project
// ("fork": true or "copy": true in the list); pipelineDir is where its task records go. Throws when the list cannot be read.
function registeredRepos(env = process.env) {
  const file = env.AGENT_MANAGER_PROJECTS_PATH || path.join(PACKAGE_ROOT, 'projects.json');
  const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
  const seen = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry.repoRoot !== 'string') continue;
    const real = realOf(entry.repoRoot);
    const copy = entry.fork === true || entry.copy === true;
    if (!seen.has(real)) seen.set(real, { name: repoNameFor(real), label: entry.label || path.basename(real), repoRoot: real, ...(copy ? { copy } : {}), ...(entry.pipelineDir ? { pipelineDir: entry.pipelineDir } : {}) });
  }
  return [...seen.values()];
}

// -> the file's JSON, or `missing` when there is no file. A file that cannot be read or parsed throws: it is never taken for empty.
function readJson(file, missing) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return missing;
    throw e;
  }
  return JSON.parse(text);
}

// Written through a temporary file, so a reader never sees half of it.
function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

const writeJson = (file, value) => writeText(file, `${JSON.stringify(value, null, 1)}\n`);

module.exports = { indexMode, rolloutMode, pinArbiter, wikilinkBin, stateDir, repoNameFor, registeredRepos, readJson, writeText, writeJson, realOf };
