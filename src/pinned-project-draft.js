'use strict';

// FF-1/1b: the argv a lane worker runs to draft a task pinned to a different registered project, in that project's own pipeline.
// draftArgv returns null when there is no pin or the pin is in the lane's own project. Otherwise it asks pool-projects.js for the
// env tokens of the pin's project and returns: env <tokens> bash scripts/local-worker.sh <lane> --once

const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.join(__dirname, '..');

function defaultSpawn(file, args) {
  const r = spawnSync(file, args, { cwd: REPO_ROOT, encoding: 'utf8', env: process.env });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || (r.error ? String(r.error.message) : '') };
}

function draftArgv(pin, lane, pipelineDir, instancesDir, spawn = defaultSpawn) {
  if (!pin || !pin.pipelineDir) return null;
  if (path.resolve(pin.pipelineDir) === path.resolve(pipelineDir)) return null;
  const r = spawn(process.execPath, ['src/pool-projects.js', '--env-args', pin.pipelineDir, instancesDir]);
  if (r.status !== 0) {
    throw new Error(`pinned-project-draft: --env-args for ${pin.pipelineDir} failed (exit ${r.status}): ${String(r.stderr).trim()}`);
  }
  const tokens = String(r.stdout).split('\n').filter((t) => t.length > 0);
  return ['env', ...tokens, 'bash', 'scripts/local-worker.sh', lane, '--once'];
}

module.exports = { draftArgv };
