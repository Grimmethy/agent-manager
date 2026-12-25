'use strict';
// Job-scoped teardown: runJob runs registered release functions in reverse order
// after the job finishes (or throws); makeJobTempDir creates a temp dir with cleanup().

const fs = require('fs');
const os = require('os');
const path = require('path');

async function runReleases(jobName, releases) {
  for (let i = releases.length - 1; i >= 0; i--) {
    try {
      await releases[i]();
    } catch (err) {
      process.stderr.write(`[runJob:${jobName}] release failed: ${(err && err.stack) || err}\n`);
    }
  }
}

async function runJob(jobName, fn) {
  const releases = [];
  const ctx = {
    onRelease(releaseFn) {
      releases.push(releaseFn);
    },
  };
  try {
    return await fn(ctx);
  } finally {
    await runReleases(jobName, releases);
  }
}

function makeJobTempDir(prefix) {
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    path: dirPath,
    cleanup() {
      fs.rmSync(dirPath, { recursive: true, force: true });
    },
  };
}

module.exports = { runJob, makeJobTempDir };
