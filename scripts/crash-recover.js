'use strict';

// crash-recover runner. Plans with src/crash-recovery-plan.js and runs the 'ensure node grimm' action (FF-2/2g): an SSH call to grimm's
// node-ensure forced command, which starts only missing roles. Event-driven: runs once per invocation (wok boot / node-pull), no timer.
// The observation is read once from the JSON file named by AGENT_MANAGER_CRASH_OBSERVED_FILE (the registry heartbeat as {nodeHeartbeat:{roles:[...]}}).
// Only this action is executed here; every other planned action is reported, not run.

const fs = require('fs');
const { execFile } = require('child_process');
const { planRecovery } = require('../src/crash-recovery-plan.js');

const ENSURE_ACTION = 'ensure node grimm';

function defaultEnsureSsh() {
  return new Promise((resolve) => {
    execFile('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', 'grimm', 'node-ensure'], { timeout: 120000 }, (err) => resolve(!err));
  });
}

async function run(observed, deps = {}) {
  const ensureSsh = deps.ensureSsh || defaultEnsureSsh;
  const plan = planRecovery(observed);
  const results = [];
  for (const a of plan.actions) {
    if (a.action !== ENSURE_ACTION) { results.push({ action: a.action, ran: false }); continue; }
    let ok = false;
    try { ok = (await ensureSsh(a.missing)) === true; } catch (e) { ok = false; }
    results.push({ action: a.action, ran: true, ok, missing: a.missing });
  }
  return { plan, results };
}

async function main() {
  let observed = {};
  const file = process.env.AGENT_MANAGER_CRASH_OBSERVED_FILE;
  if (file) {
    try { observed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { observed = {}; }
  }
  const out = await run(observed);
  process.stdout.write(JSON.stringify(out) + '\n');
  return out.results.some((r) => r.ran && !r.ok) ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}

module.exports = { run, main, ENSURE_ACTION };
