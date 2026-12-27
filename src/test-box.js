'use strict';

// Where test commands run drafted code outside the bwrap sandbox (src/sandbox.js): a box that can signal only its own processes.
// Why: 2026-12-13 a drafted change removed a kill helper's pid guard, a unit test then signalled every process the user owns, and the whole login
// session ended, twice. The box is a new PID namespace with its own /proc (unshare), plus a new session (setsid): signal 0 goes to the caller's process
// group, which a PID namespace alone does not contain. A shell is the namespace's first process, so the command is an ordinary child with ordinary signal
// behaviour. When the command ends, or unshare is killed, the kernel ends everything left in the box. unshare holds SIGTERM blocked while it waits, so a
// time limit must use BOXED_SPAWN's killSignal. There is no unboxed fallback: a machine that cannot box runs none of this code and says why.
// Same box as agent-manager-pipeline-ops src/test-box.js. JavaScript, because this repo is JavaScript (P-2).

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const BOX = 'unshare';
const BOX_ARGS = ['--user', '--map-current-user', '--pid', '--fork', '--mount-proc', '--kill-child', '--', 'setsid', '--wait', 'sh', '-c', '"$@"; exit $?', 'test-box'];
const BOXED_SPAWN = { killSignal: 'SIGKILL' };   // spawn options every boxed run needs

const boxed = (cmd, args) => ({ cmd: BOX, args: [...BOX_ARGS, cmd, ...args] });

const ownNamespace = () => fs.readlinkSync('/proc/self/ns/pid');

// null when this machine can box, else the sentence a result records instead of running anything. It proves the isolation by looking from inside (the
// namespace differs, the process group is not an outside one); it never signals anything. `timeoutMs` is the time limit of the run being asked about.
function isolationError(timeoutMs, hostNamespace = ownNamespace) {
  const why = (text) => `no process isolation: ${text}`;
  try {
    const probe = boxed('sh', ['-c', 'readlink /proc/self/ns/pid && cat /proc/self/stat']);
    const r = spawnSync(probe.cmd, probe.args, { encoding: 'utf8', timeout: timeoutMs, ...BOXED_SPAWN });
    if (r.error) return why(`unshare could not run: ${r.error.message}`);
    if (r.status !== 0) return why(`unshare exited ${r.status}: ${String(r.stderr || '').trim().split('\n').pop().slice(0, 200)}`);
    const [ns, stat] = String(r.stdout || '').split('\n');
    if (!/^pid:\[\d+\]$/.test(ns) || ns === hostNamespace()) return why('the probe did not run in its own PID namespace');
    const group = Number(String(stat || '').slice(String(stat || '').lastIndexOf(')') + 2).split(' ')[2]);
    if (!(group > 0)) return why('the probe stayed in a process group from outside the box');
    return null;
  } catch (e) {
    return why(String((e && e.message) || e));
  }
}

module.exports = { boxed, isolationError, BOXED_SPAWN, BOX_ARGS };
