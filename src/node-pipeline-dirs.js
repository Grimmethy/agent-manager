'use strict';

// Which pipelines the node registry serves to nodes (owner 2026-12-10: "I want Grimm to be able to work on all the repos").
// AGENT_MANAGER_NODE_PIPELINE_DIRS is a comma list. A path names one pipeline directory. The word `all` (or `*`) stands for the pipeline of EVERY
// project in projects.json, read each time this is called, so a project added later is served without a restart of the registry.
// AGENT_MANAGER_NODE_PIPELINE_DENY is a comma list of project labels or pipeline directories that stay on wok; it takes away from the list, `all` or not.
// An unset or empty list defaults to `all` (every registered project); an explicit list overrides. `all` skips a registered project whose pipeline directory does not exist on this machine.
// The node-side clone check is separate: a task of a repo without a github remote is given back by the claim (node-claim.js, requireRemote);
// `describeNodeProjects` lists, per project, whether it is served and whether a node can clone it.
// The registry (src/node-registry-server.js) and the overseer (agent-manager-pipeline-ops overseer-backlog-carry.js) both call resolveNodePipelineDirs, so the
// two never disagree about what the node can claim.

const fs = require('fs');
const path = require('path');
const { listProjects } = require('./chat-projects.js');
const { readRemoteUrl } = require('./remote-url.js');

const ALL_TOKENS = new Set(['all', '*']);
const CLONEABLE_URL = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?(\.git)?$/; // the same shape node-repo-ensure.js accepts

function real(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(String(p)); }
}

function splitList(value) {
  return String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function projectsOf({ registryPath, projects } = {}) {
  return Array.isArray(projects) ? projects : listProjects({ registryPath });
}

// The deny list as a set of real pipeline directories: a label (any case) means that project's pipeline, anything else is taken as a directory.
function deniedDirs(env, projects) {
  const out = new Set();
  for (const item of splitList(env && env.AGENT_MANAGER_NODE_PIPELINE_DENY)) {
    const byLabel = projects.find((p) => p.label.toLowerCase() === item.toLowerCase());
    out.add(real(byLabel ? byLabel.pipelineDir : item));
  }
  return out;
}

// -> array of pipeline directories (first spelling kept, duplicates by realpath dropped, deny list removed).
// When AGENT_MANAGER_NODE_PIPELINE_DIRS is unset or empty, defaults to every registered project (filtered by the deny list). An explicit list still overrides.
function resolveNodePipelineDirs({ env = process.env, registryPath, projects } = {}) {
  const tokens = splitList(env.AGENT_MANAGER_NODE_PIPELINE_DIRS);
  if (tokens.length === 0) tokens.push('all');
  const hasAll = tokens.some((t) => ALL_TOKENS.has(t.toLowerCase()));
  const list = hasAll || splitList(env.AGENT_MANAGER_NODE_PIPELINE_DENY).length > 0 ? projectsOf({ registryPath, projects }) : [];
  const deny = deniedDirs(env, list);
  const seen = new Set();
  const out = [];
  const add = (dir) => {
    const r = real(dir);
    if (seen.has(r) || deny.has(r)) return;
    seen.add(r);
    out.push(dir);
  };
  for (const t of tokens) {
    if (!ALL_TOKENS.has(t.toLowerCase())) { add(t); continue; }
    for (const p of list) if (fs.existsSync(p.pipelineDir)) add(p.pipelineDir);
  }
  return out;
}

// One row per registered project: { label, repoRoot, pipelineDir, served, remote, cloneable, why }. `remote` is read from the checkout on THIS machine.
function describeNodePipelines({ env = process.env, registryPath, projects, readRemote = readRemoteUrl } = {}) {
  const list = projectsOf({ registryPath, projects });
  const served = new Set(resolveNodePipelineDirs({ env, registryPath, projects: list }).map(real));
  return list.map((p) => {
    const remote = readRemote(p.repoRoot);
    const cloneable = CLONEABLE_URL.test(remote);
    const isServed = served.has(real(p.pipelineDir));
    const why = !isServed ? 'not served (deny list, or not in the list)' : !remote ? 'no origin remote: the claim gives its tasks back' : !cloneable ? `remote is not a github https url a node can clone (${remote})` : 'ok';
    return { label: p.label, repoRoot: p.repoRoot, pipelineDir: p.pipelineDir, served: isServed, remote, cloneable, why };
  });
}

module.exports = { resolveNodePipelineDirs, describeNodePipelines, ALL_TOKENS, CLONEABLE_URL };

if (require.main === module) {
  const rows = describeNodePipelines();
  for (const r of rows) process.stdout.write(`${r.served ? 'served    ' : 'NOT served'} ${r.cloneable ? 'cloneable ' : 'NOT clone '} ${r.label.padEnd(36)} ${r.why}\n`);
  const bad = rows.filter((r) => r.served && !r.cloneable);
  process.stdout.write(`\n${rows.length} projects, ${rows.filter((r) => r.served).length} served, ${bad.length} served but not cloneable\n`);
}
