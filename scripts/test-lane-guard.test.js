'use strict';
// guardLane: a lane started by a test runner that is then killed with SIGKILL does not outlive it (friction 2486).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

// A killed process whose parent is gone can stay a zombie when nothing reaps it (the test box's pid 1 does not): a zombie counts as gone.
const alive = (pid) => {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !/^\d+ \(.*\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; }
};
const until = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 250)); } return fn(); };

async function runnerKilledMidRun(guarded) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-guard-'));
  const runner = path.join(dir, 'runner.js');
  fs.writeFileSync(runner, `
    const { spawn } = require('node:child_process');
    const { guardLane } = require(${JSON.stringify(path.join(__dirname, 'test-lane-guard.js'))});
    const lane = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
    ${guarded ? 'guardLane(lane);' : ''}
    console.log(lane.pid);   // the running lane (a child handle) keeps this runner alive until it is killed
  `);
  const child = spawn(process.execPath, [runner], { stdio: ['ignore', 'pipe', 'ignore'] });
  const lanePid = await new Promise((resolve) => child.stdout.once('data', (d) => resolve(Number(String(d).trim()))));
  assert.ok(alive(lanePid), 'the lane is running');
  process.kill(child.pid, 'SIGKILL');
  const gone = await until(() => !alive(lanePid), 15000);
  try { process.kill(-lanePid, 'SIGKILL'); } catch { /* already gone */ }
  fs.rmSync(dir, { recursive: true, force: true });
  return gone;
}

test('a guarded lane is killed within 15 s when its runner is killed', async () => {
  assert.equal(await runnerKilledMidRun(true), true);
});

test('without the guard the lane outlives its killed runner (the bug this guards against)', async () => {
  assert.equal(await runnerKilledMidRun(false), false);
});
