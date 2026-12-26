#!/usr/bin/env node
'use strict';

// pinned-lane-cli.js -- the command line of src/pinned-lane.js. One JSON line on stdout; exit 1 when the call is refused, exit 2 on a usage or internal error; the body is {"error": "...", "refusal": true|false}.
//   node src/pinned-lane-cli.js pin <taskId> <laneId> [--pipeline-dir <dir>]   pin a pending task to an off cloud lane
//   node src/pinned-lane-cli.js unpin <laneId>                                 take the pin back
//   node src/pinned-lane-cli.js settle                                         switch off every lane whose pinned task has left it (the watchdog calls this)
//   node src/pinned-lane-cli.js status                                         the pin records and where each task is
// The pipeline dir defaults to AGENT_MANAGER_PIPELINE_DIR; its queue/ holds pending/ and drafting/.

const path = require('path');
const pl = require('./pinned-lane.js');
const hook = require('./task-state-hook.js');

function flag(args, name) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; }

function main(argv = process.argv.slice(2), env = process.env) {
  const [cmd, a, b] = argv;
  if (cmd === 'pin') {
    const project = flag(argv, '--project');
    if (project) return pl.pinTaskToLane(a, b, { env, project });
    const dir = flag(argv, '--pipeline-dir') || env.AGENT_MANAGER_PIPELINE_DIR;
    if (!dir) throw new Error('--pipeline-dir (or AGENT_MANAGER_PIPELINE_DIR) is required');
    return pl.pinTaskToLane(a, b, { env, queueDir: path.join(dir, 'queue') });
  }
  if (cmd === 'assign') {
    const dir = flag(argv, '--pipeline-dir') || env.AGENT_MANAGER_PIPELINE_DIR;
    if (!dir) throw new Error('--pipeline-dir (or AGENT_MANAGER_PIPELINE_DIR) is required');
    const r = pl.assignRunningLane(a, b, { env, queueDir: path.join(dir, 'queue'), checkOnly: argv.includes('--check') });
    if (!r.ok) throw new Error(r.reason);
    return { ok: true, taskId: a, laneId: b, checked: r.checked === true };
  }
  if (cmd === 'unpin') return pl.unpinLane(a, { env });
  if (cmd === 'settle') return { settled: pl.settlePins({ env, onSettled: hook.onTaskLeftLane }) };
  if (cmd === 'status') return { pins: pl.listPins(env).map((p) => ({ ...p, position: pl.taskPosition(p) })) };
  throw new Error('usage: pinned-lane-cli.js pin <taskId> <laneId> [--pipeline-dir D] | unpin <laneId> | settle | status');
}

if (require.main === module) {
  try { process.stdout.write(`${JSON.stringify(main())}\n`); } catch (e) { const refused = e.refusal === true; process.stdout.write(`${JSON.stringify({ error: e.message, refusal: refused })}\n`); process.exit(refused ? 1 : 2); }
}

module.exports = { main };
