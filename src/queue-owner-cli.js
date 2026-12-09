'use strict';

// Queue-owner CLI wrapper: the single entry point for moving a task record between queue
// states from the command line. Mirrors the pattern used by other agent-manager CLIs
// (e.g. src/branch-relay-cli.js): pipelineDir comes from AGENT_MANAGER_PIPELINE_DIR, the
// core logic is in a dependency-injectable `run(argv, env, deps)` function, and the file
// self-invokes when loaded as the main module.
//
//   node src/queue-owner-cli.js move <taskId> <toState>
//
// Prints one JSON line {moved, reason} to stdout. Exits 0 for any returned result from
// move(), or 2 on a usage error or thrown exception.

const { move } = require('./queue-owner.js');

function run(argv, env = process.env, deps = {}) {
  const out = deps.out || ((s) => process.stdout.write(`${s}\n`));
  const doMove = deps.move || move;

  if (argv[0] !== 'move' || !argv[1] || !argv[2]) {
    process.stderr.write('usage: node src/queue-owner-cli.js move <taskId> <toState>\n');
    return 2;
  }
  const [, taskId, toState] = argv;
  const pipelineDir = String(env.AGENT_MANAGER_PIPELINE_DIR || '').trim();
  if (!pipelineDir) {
    process.stderr.write('usage: node src/queue-owner-cli.js move <taskId> <toState> (needs AGENT_MANAGER_PIPELINE_DIR)\n');
    return 2;
  }
  try {
    const result = doMove(taskId, toState, { pipelineDir });
    out(JSON.stringify({ moved: Boolean(result.moved), reason: String(result.reason || '') }));
    return 0;
  } catch (e) {
    process.stderr.write(`queue-owner-cli: ${e && e.message || String(e)}\n`);
    return 2;
  }
}

if (require.main === module) process.exitCode = run(process.argv.slice(2));

module.exports = { run };
