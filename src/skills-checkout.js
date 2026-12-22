'use strict';

// Shared fast-forward helper for the skills checkout (HUB1331 1/3).
//   fastForwardSkills({dir, sha, exec, log}) -> Promise<{skipped:'unset'} | {skipped:'current'} | {pulled:true} | {pulled:false}>
// dir unset -> {skipped:'unset'} and no git runs.
// HEAD already at sha -> {skipped:'current'} and no pull runs.
// Otherwise `git pull --ff-only` runs in dir. On any failure exactly one log line is written (sha plus a sanitized git summary),
// the checkout is left untouched (no reset, clean or checkout) and {pulled:false} is returned.
// Assumption: a rev-parse failure (not a repo, missing dir) counts as a failure and is logged the same way.
// Calls are serialized through one module-level promise chain. No timeout, retry or timer.
// exec(file, args, {cwd}) must return a promise of {stdout, stderr} and reject on non-zero exit (promisify(execFile) does this).

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const defaultExec = promisify(execFile);
const defaultLog = (line) => console.error(line);

let chain = Promise.resolve();

// First non-empty line of git's error output, with credentials and absolute paths removed.
function summarize(err) {
  const raw = String((err && (err.stderr || err.message)) || 'unknown error');
  const line = raw.split('\n').map((s) => s.trim()).find(Boolean) || 'unknown error';
  return line
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1<redacted>@')
    .replace(/(^|[\s'"(=])[/][^\s'")]*/g, '$1<path>');
}

async function fastForwardOnce({ dir, sha, exec, log }) {
  if (!dir) return { skipped: 'unset' };
  const opts = { cwd: dir };
  try {
    const head = await exec('git', ['rev-parse', 'HEAD'], opts);
    if (String(head.stdout).trim() === sha) return { skipped: 'current' };
    await exec('git', ['pull', '--ff-only'], opts);
    return { pulled: true };
  } catch (err) {
    try {
      log(`skills-checkout: fast-forward to ${sha} failed: ${summarize(err)}`);
    } catch (_) {
      // a broken log must not reject the caller
    }
    return { pulled: false };
  }
}

function fastForwardSkills({ dir, sha, exec = defaultExec, log = defaultLog } = {}) {
  const run = chain.then(() => fastForwardOnce({ dir, sha, exec, log }));
  chain = run.catch(() => {});
  return run;
}

module.exports = { fastForwardSkills };
