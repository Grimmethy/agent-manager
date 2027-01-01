'use strict';

// task-record.js -- read-only lookup of a task record by id (docs/agents/task-record-lookup.md).
// Usage: node scripts/task-record.js <taskId>
// For each registered project that holds the task, prints the record path and its stage name. Never opens or prints record contents.
// Exit codes: 0 found, 1 not found (or no usable task id), 2 registry missing or unreadable.

const fs = require('fs');
const path = require('path');

const REGISTRY_PATH = process.env.AGENT_MANAGER_PROJECTS_PATH || path.join(__dirname, '..', 'projects.json');
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

class RegistryError extends Error {}

function readRegistry(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { throw new RegistryError(`cannot read project registry ${file} (${e.code || e.message})`); }
  let list;
  try { list = JSON.parse(raw); } catch { throw new RegistryError(`project registry ${file} is not valid JSON`); }
  if (!Array.isArray(list)) throw new RegistryError(`project registry ${file} is not a list of projects`);
  return list;
}

// Walks queue/<stage>/ of every registered project. Each queue directory is visited once, even when a project is registered under two paths.
function findRecords(taskId, projects) {
  const matches = [];
  const seen = new Set();
  for (const project of projects) {
    if (!project || typeof project.pipelineDir !== 'string' || !project.pipelineDir) continue;
    const queueDir = path.join(project.pipelineDir, 'queue');
    let stages;
    try { stages = fs.readdirSync(queueDir, { withFileTypes: true }); } catch { continue; }
    let key;
    try { key = fs.realpathSync(queueDir); } catch { key = path.resolve(queueDir); }
    if (seen.has(key)) continue;
    seen.add(key);
    for (const stage of stages) {
      if (!stage.isDirectory()) continue;
      const file = path.join(queueDir, stage.name, `${taskId}.json`);
      if (fs.existsSync(file)) matches.push({ file, stage: stage.name });
    }
  }
  return matches;
}

function main(argv) {
  const taskId = argv[0];
  if (!taskId || !TASK_ID_RE.test(taskId)) {
    process.stderr.write('usage: node scripts/task-record.js <taskId>\n');
    return 1;
  }
  let projects;
  try { projects = readRegistry(REGISTRY_PATH); } catch (e) {
    if (!(e instanceof RegistryError)) throw e;
    process.stderr.write(`${e.message}\n`);
    return 2;
  }
  const matches = findRecords(taskId, projects);
  if (matches.length === 0) {
    process.stderr.write(`no task record for ${taskId} in any registered project\n`);
    return 1;
  }
  for (const m of matches) process.stdout.write(`${m.file}\n${m.stage}\n`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { main, findRecords, readRegistry, REGISTRY_PATH };
