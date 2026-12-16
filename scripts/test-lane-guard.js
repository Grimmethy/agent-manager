'use strict';
// guardLane(child): a test that starts a lane (or any sandbox process) with spawn(..., {detached: true}) calls this right after, so the lane cannot outlive
// the test runner. The tests kill the lane's process group in a finally block, but a runner killed from outside (the verifier's timeout, SIGKILL) never runs it
// and the lane stayed behind idle (2026-12-08, friction 2486). The guard is a separate small process in its own group: it polls the runner and the lane every
// second and kills the lane's group when the runner is gone; it ends by itself when the lane ends. The lane stays the test's direct child (its pid is checked by tests).
const { spawn } = require('node:child_process');

// poll-ok: a process cannot be told that another process was killed from outside (SIGKILL cannot be caught), so the guard looks once a second; it ends with the lane or the runner.
const GUARD = 'R=$1; L=$2; while kill -0 "$R" 2>/dev/null && kill -0 "$L" 2>/dev/null; do sleep 1; done; kill -KILL -- "-$L" 2>/dev/null; exit 0';

function guardLane(child, runnerPid = process.pid) {
  if (!child || !child.pid) return child;
  const guard = spawn('bash', ['-c', GUARD, 'lane-guard', String(runnerPid), String(child.pid)], { detached: true, stdio: 'ignore' });
  guard.unref();
  return child;
}

module.exports = { guardLane };
