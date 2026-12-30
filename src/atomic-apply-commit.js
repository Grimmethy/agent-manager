'use strict';

// Atomic candidate-document write + git commit. Writes the candidate to a temp file,
// atomically renames it over the final path, stages it, and commits with a deterministic
// message. On failure, removes the temp file and unstages any partial git state so the
// working tree is left clean for retry.
//
// Contract:
//   writeCandidateDoc(candidate, outputDir) -> { success: true } on success, throws on failure.
//
// Used by src/apply-worker.js as the single step that turns an in-memory candidate into a
// committed file on disk. The atomic rename (fs.promises.rename) guarantees that no other
// process sees a partially-written file; the deterministic commit message lets downstream
// recovery (src/apply-recovery.js) identify and roll back this step's work if needed.

const fs = require('fs').promises;
const path = require('path');
const { execFile } = require('child_process');

/**
 * Wrap child_process.execFile in a promise. Resolves with { stdout, stderr }; rejects
 * on non-zero exit (the callback's `error` argument is non-null).
 */
function execFilePromise(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      if (error) {
        reject(error);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

/**
 * Stage a single file with `git add`.
 * @param {string} filePath - Absolute or relative path to the file to stage.
 * @param {string} [cwd] - Working directory for the git command.
 */
async function gitAdd(filePath, cwd) {
  await execFilePromise('git', ['add', filePath], cwd ? { cwd } : {});
}

/**
 * Commit all staged changes with the deterministic apply message.
 * @param {string} candidateId - The candidate id, used in the commit message.
 * @param {string} [cwd] - Working directory for the git command.
 */
async function gitCommit(candidateId, cwd) {
  const message = `apply: candidate ${candidateId}`;
  await execFilePromise('git', ['commit', '-m', message], cwd ? { cwd } : {});
}

/**
 * Unstage a file (and remove it from the working tree if it was added but not yet committed).
 * @param {string} filePath - The file to unstage.
 * @param {string} [cwd] - Working directory for the git command.
 */
async function gitUnstage(filePath, cwd) {
  try {
    await execFilePromise('git', ['rm', '--cached', filePath], cwd ? { cwd } : {});
  } catch (err) {
    // Do not swallow: the caller must know when the index still holds the file.
    throw new Error(`git rm --cached ${filePath} failed: ${err.message}`);
  }
}

/**
 * Preflight: verify git is on PATH and user.name/user.email are set in cwd.
 * Only read-only git commands are run here.
 * @param {string} cwd - Repository directory the commit will run in.
 */
async function assertGitPrerequisites(cwd) {
  try {
    await execFilePromise('git', ['--version'], {});
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error('git is not available on PATH');
    }
    throw err;
  }
  for (const key of ['user.name', 'user.email']) {
    let value = '';
    try {
      const { stdout } = await execFilePromise('git', ['config', '--get', key], { cwd });
      value = stdout.trim();
    } catch (err) {
      // git config --get exits 1 when the key is unset.
      if (err.code !== 1) throw err;
    }
    if (!value) {
      throw new Error(`git config ${key} is not set in ${cwd}`);
    }
  }
}

/**
 * Remove a file if it exists, ignoring ENOENT.
 * @param {string} filePath - Path to remove.
 */
async function removeIfExists(filePath) {
  try {
    await fs.unlink(filePath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

/**
 * Write a candidate document atomically and commit it.
 *
 * 1. Write candidate JSON to a temp file in outputDir.
 * 2. Atomically rename temp -> final path via fs.promises.rename().
 * 3. Stage the file with `git add`.
 * 4. Commit with message `apply: candidate <id>`.
 *
 * On any failure after the temp file is created, the temp file is removed. If the final file was
 * renamed into place, it is removed too, and if it was staged it is unstaged via `git rm --cached`
 * first. If that unstage fails, the final file is left in place and the thrown error names it.
 * The working tree is left clean for retry.
 *
 * @param {object} candidate - Candidate object with at least an `id` field.
 * @param {string} outputDir - Directory to write the candidate file into.
 * @returns {{ success: true }}
 * @throws {Error} On any failure (writes, rename, git add, or git commit).
 */
async function writeCandidateDoc(candidate, outputDir) {
  if (!candidate || !candidate.id) {
    throw new Error('Candidate must have an id');
  }

  await assertGitPrerequisites(outputDir);

  const tempPath = path.join(outputDir, `.candidate-${candidate.id}-temp`);
  const finalPath = path.join(outputDir, `candidate-${candidate.id}.json`);

  let renamed = false;
  let staged = false;
  try {
    // 1. Write to temp file.
    const data = JSON.stringify(candidate, null, 2);
    await fs.writeFile(tempPath, data, 'utf8');

    // 2. Atomically rename temp -> final.
    await fs.rename(tempPath, finalPath);
    renamed = true;

    // 3. Stage.
    await gitAdd(finalPath, outputDir);
    staged = true;

    // 4. Commit.
    await gitCommit(candidate.id, outputDir);

    return { success: true };
  } catch (error) {
    // Clean up on failure: remove temp file, unstage the final file only if it was staged
    // (git rm --cached fails on an untracked path), then remove the final file.
    await removeIfExists(tempPath);
    if (staged) {
      try {
        await gitUnstage(finalPath, outputDir);
      } catch (unstageErr) {
        // The index still holds the file, so leave it on disk and say so.
        throw new Error(
          `candidate file ${finalPath} is still in the git index (unstage failed: ${unstageErr.message}); original error: ${error.message}`
        );
      }
    }
    if (renamed) {
      try {
        await removeIfExists(finalPath);
      } catch (unlinkErr) {
        throw new Error(
          `failed to remove ${finalPath} (${unlinkErr.message}); original error: ${error.message}`
        );
      }
    }
    throw error;
  }
}

module.exports = { writeCandidateDoc };
