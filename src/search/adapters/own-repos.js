'use strict';

// own-repos.js: adapter that introspects local repositories under a directory
// and emits prior-art rows from each repo's LICENSE and last-commit date.
//
// For each subdirectory under `reposRoot`, the adapter:
//   1. Reads the repo's LICENSE file and extracts an SPDX identifier via regex.
//   2. Runs `git log -1 --format=%cs` (read-only) through an injected execFile
//      to obtain the last commit date.
//   3. Sets `stars` to 0 because GitHub API access is not used.
//
// The `execFile` function is injected so tests can stub it without invoking git.
// It must accept (cmd, args, options, callback) and invoke callback(null, stdout, stderr)
// on success or callback(err) on failure.

const fs = require('node:fs');
const path = require('node:path');
const { execFile: defaultExecFile } = require('node:child_process');

function extractSpdxFromLicense(content) {
  if (!content || typeof content !== 'string') return null;
  // Pattern 1: "License: MIT", "Licensed under the MIT", "SPDX-License-Identifier: Apache-2.0"
  let m = content.match(
    /(?:License(?:d)?\s*:\s*|Licensed under the\s+|SPDX-License-Identifier:\s*)([A-Z][A-Za-z0-9._-]{2,})/,
  );
  if (m) return m[1];
  // Pattern 2: "MIT License" or "The Apache-2.0 License" at start of line
  m = content.match(/(?:^|\n)\s*(?:The\s+)?([A-Z][A-Za-z0-9._-]{2,})\s+License\b/i);
  if (m) return m[1];
  return null;
}

function readLastCommitDate(repoPath, execFileFn) {
  return new Promise((resolve, reject) => {
    execFileFn(
      'git',
      ['log', '-1', '--format=%cs'],
      { cwd: repoPath, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        const date = stdout && stdout.trim();
        resolve(date || null);
      },
    );
  });
}

async function readLicense(repoPath) {
  const licensePath = path.join(repoPath, 'LICENSE');
  try {
    const content = await fs.promises.readFile(licensePath, 'utf8');
    return content;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function ownRepos(reposRoot, { execFile: execFileFn } = {}) {
  if (typeof reposRoot !== 'string' || reposRoot.length === 0) {
    return { status: 'failed', error: 'reposRoot argument is required' };
  }
  if (execFileFn === undefined) {
    execFileFn = defaultExecFile;
  }
  if (typeof execFileFn !== 'function') {
    return { status: 'failed', error: 'execFile must be a function' };
  }

  let entries;
  try {
    entries = await fs.promises.readdir(reposRoot, { withFileTypes: true });
  } catch (err) {
    return { status: 'failed', error: err.message };
  }

  const results = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const repoPath = path.join(reposRoot, entry.name);

    let licenseContent;
    try {
      licenseContent = await readLicense(repoPath);
    } catch (err) {
      results.push({
        name: entry.name,
        url: null,
        license: null,
        stars: 0,
        lastCommitDate: null,
        error: err.message,
      });
      continue;
    }

    const spdx = extractSpdxFromLicense(licenseContent);
    let lastCommitDate = null;
    try {
      lastCommitDate = await readLastCommitDate(repoPath, execFileFn);
    } catch (err) {
      lastCommitDate = null;
    }

    results.push({
      name: entry.name,
      url: null,
      license: spdx,
      stars: 0,
      lastCommitDate,
    });
  }

  return { status: 'ok', results };
}

module.exports = { ownRepos, extractSpdxFromLicense, readLicense, readLastCommitDate };
