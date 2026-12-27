'use strict';

// Runs ensureRepo in a child process, so a slow git call does not block the caller's event loop.
// Script use: node src/node-repo-ensure-child.js '<JSON {spec, reposDir}>' prints one JSON line and exits 0.
// runEnsureRepoChild(spec, {execFile, env}) resolves to the parsed child result and never rejects.
// No timeout is added here; the 120 s git cap in node-repo-ensure.js still applies.

const childProcess = require('node:child_process');
const { promisify } = require('node:util');
const { ensureRepo } = require('./node-repo-ensure.js');

const defaultExecFile = promisify(childProcess.execFile);

function runAsScript(arg) {
  let result;
  try {
    const parsed = JSON.parse(arg);
    result = ensureRepo(parsed.spec, { reposDir: parsed.reposDir, env: process.env });
  } catch (e) {
    result = { ok: false, reason: String((e && e.message) || e) };
  }
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = 0;
}

async function runEnsureRepoChild(spec, { execFile = defaultExecFile, env = process.env } = {}) {
  let stdout;
  try {
    ({ stdout } = await execFile(process.execPath, [__filename, JSON.stringify({ spec })], { env }));
  } catch (e) {
    return { ok: false, reason: `repo child failed: ${e && e.code !== undefined ? e.code : (e && e.message) || e}` };
  }
  const lines = String(stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
  const last = lines.length ? lines[lines.length - 1] : '';
  let parsed;
  try { parsed = JSON.parse(last); } catch (e) { parsed = undefined; }
  if (!parsed || typeof parsed !== 'object') return { ok: false, reason: 'child wrote no JSON' };
  return parsed;
}

if (require.main === module) runAsScript(process.argv[2]);

module.exports = { runEnsureRepoChild };
