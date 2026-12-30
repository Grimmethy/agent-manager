'use strict';

// Ensures each project's pipeline task-domains.json lists every standard task domain.
// The per-pipeline repair is done by scripts/ensure-task-domains.sh; this module decides
// which projects get it and records outcomes in memory only (nothing is written here).

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DOMAINS_FILE = 'task-domains.json';

// Set of top-level keys. A missing file is an empty set; any other read or parse error throws.
function readKeys(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return new Set();
    throw err;
  }
  const parsed = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${file} top level is not an object`);
  }
  return new Set(Object.keys(parsed));
}

function isExistingDir(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * @param {{ projects: Array<{name?: string, pipelineDir?: string}>, scriptPath: string,
 *           fileFriction: (event: object) => void }} opts
 * @returns {{ results: object[], counts: Record<string, number> }}
 */
function ensureProjectPipelines({ projects = [], scriptPath, fileFriction } = {}) {
  const results = [];
  const counts = {};

  const record = (entry) => {
    const full = { added: [], ...entry, at: new Date().toISOString() };
    results.push(full);
    counts[full.status] = (counts[full.status] || 0) + 1;
  };

  for (const project of projects) {
    const name = project.name ?? null;
    const dir = project.pipelineDir;

    if (!dir) {
      record({ project: name, pipeline: null, status: 'failed',
        message: `no pipeline dir configured for project ${name}` });
      continue;
    }

    if (!isExistingDir(dir)) {
      record({ project: name, pipeline: dir, status: 'no-folder' });
      continue;
    }

    const file = path.join(dir, DOMAINS_FILE);
    let before = null;
    try {
      before = readKeys(file);
    } catch {
      before = null; // invalid JSON is decided by the script's exit code below
    }

    let outcome;
    try {
      execFileSync('bash', [scriptPath, dir], { stdio: 'pipe' });
    } catch (err) {
      if (err.status === 1) {
        outcome = { status: 'invalid' };
        try {
          fileFriction({ project: name, pipeline: dir, status: 'invalid', at: new Date().toISOString() });
        } catch (fErr) {
          outcome = { status: 'failed', message: `fileFriction threw: ${fErr.message}` };
        }
      } else {
        outcome = { status: 'failed', message: err.message };
      }
    }

    if (!outcome) {
      try {
        const after = readKeys(file);
        const base = before ?? new Set();
        const added = [...after].filter((k) => !base.has(k));
        outcome = { status: added.length > 0 ? 'added' : 'ok', added };
      } catch (err) {
        outcome = { status: 'failed', message: err.message };
      }
    }

    record({ project: name, pipeline: dir, ...outcome });
  }

  return { results, counts };
}

module.exports = { ensureProjectPipelines };
