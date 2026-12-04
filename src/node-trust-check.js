'use strict';
// Low-trust node check (Feature Forge 'grimm-as-a-node' FF-8, owner's design grill 2026-12-04 D16, D21): a node runs as its own restricted user that holds no
// wok secrets beyond its own node token. trustCheck lists every file under the node user's home and every environment variable that holds a secret the node
// user can read, so provisioning (scripts/provision-node.sh) fails loudly instead of leaving a node that can read the owner's keys or the payment service's files.
//
// What counts as a secret:
//   files      a name ending in .token (except the node's own token file), a .env file (named .env, .env.<something> or <something>.env; the node's own node.env
//              is passed in ownFiles and skipped), a private key named id_* (not id_*.pub)
//   folders    a folder whose name contains 'wallet' or 'btcpay' (case ignored) and that the node user can open: reported once, not walked
//   env        a non-empty variable whose name contains API_KEY, SECRET, TOKEN, PASSWORD or ACCESS_KEY (case ignored), except names ending in _FILE, _PATH or _DIR
//              (those hold a path, such as AGENT_MANAGER_NODE_TOKEN_FILE, not the secret itself)
// Only what the node user can read counts: a file it cannot read is not a finding. Symlinks are judged by their own name and never followed; the folders
// node_modules, .cache, .git and .npm are not walked (package and cache trees, not secrets).
//
// CLI: node src/node-trust-check.js [--home <dir>] [--own <file>]...   (home defaults to $HOME; env is this process's environment)
//   Prints 'trust check: ok' and exits 0, or prints one line per finding and exits 1.
const fs = require('node:fs');
const path = require('node:path');

const SKIP_DIRS = new Set(['node_modules', '.cache', '.git', '.npm']);
const SECRET_ENV = /API_KEY|SECRET|TOKEN|PASSWORD|ACCESS_KEY/i;
const PATH_ENV = /_(FILE|PATH|DIR)$/i;
const SECRET_DIR = /wallet|btcpay/i;

function canRead(p, mode) {
  try { fs.accessSync(p, mode); return true; } catch { return false; }
}

function realOrSelf(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

// Why a file name is a secret, or null.
function fileReason(name) {
  if (name.endsWith('.token')) return 'a token file that is not the node\'s own';
  if (name === '.env' || name.startsWith('.env.') || name.endsWith('.env')) return 'a .env file';
  if (name.startsWith('id_') && !name.endsWith('.pub')) return 'a private key (id_*)';
  return null;
}

function walk(dir, own, findings) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SECRET_DIR.test(e.name)) {
        if (canRead(p, fs.constants.R_OK | fs.constants.X_OK)) findings.push({ path: p, why: 'a wallet or btcpay folder the node user can open' });
        continue;
      }
      if (SKIP_DIRS.has(e.name)) continue;
      walk(p, own, findings);
      continue;
    }
    const why = fileReason(e.name);
    if (!why || own.has(realOrSelf(p))) continue;
    if (canRead(p, fs.constants.R_OK)) findings.push({ path: p, why });
  }
}

// trustCheck({ home, env, ownFiles }) -> { ok, findings: [{ path, why } | { env, why }] }
//   home      the node user's home folder (walked)
//   env       the environment to judge (an object of name -> value)
//   ownFiles  the node's own files that are allowed: its node token file and its node.env
function trustCheck({ home, env = {}, ownFiles = [] } = {}) {
  const findings = [];
  const own = new Set(ownFiles.filter(Boolean).map(realOrSelf));
  if (home) walk(home, own, findings);
  for (const [name, value] of Object.entries(env)) {
    if (!value || PATH_ENV.test(name) || !SECRET_ENV.test(name)) continue;
    findings.push({ env: name, why: 'an environment variable that holds a secret' });
  }
  return { ok: findings.length === 0, findings };
}

function parseArgs(argv) {
  const out = { home: process.env.HOME, ownFiles: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--home') out.home = argv[++i];
    else if (argv[i] === '--own') out.ownFiles.push(argv[++i]);
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return out;
}

function main(argv, env, write) {
  const args = parseArgs(argv);
  const result = trustCheck({ home: args.home, env, ownFiles: args.ownFiles });
  if (result.ok) { write('trust check: ok\n'); return 0; }
  for (const f of result.findings) write(`trust check: ${f.path ? f.path : `env ${f.env}`}: ${f.why}\n`);
  return 1;
}

module.exports = { trustCheck, fileReason, main };

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2), process.env, (s) => process.stdout.write(s)); }
  catch (err) { process.stderr.write(`node-trust-check: ${err.message}\n`); process.exitCode = 2; }
}
