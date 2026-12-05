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
  } catch {
    // Ignore errors during cleanup -- we're already in a failure path.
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
 * Assert that git is available on PATH and that user.name / user.email are configured
 * in the repository at `cwd`. Runs only read-only commands (`git --version`,
 * `git config --get user.name`, `git config --get user.email`) via the existing
 * `execFilePromise`.
 *
 * - If `git --version` fails with ENOENT, throws an Error whose message contains 'git'.
 * - If `user.name` is unset or empty, throws an Error whose message contains 'user.name'.
 * - If `user.email` is unset or empty, throws an Error whose message contains 'user.email'.
 *
 * @param {string} cwd - Working directory (the git repo root).
 * @throws {Error} On missing git or missing git identity configuration.
 */
async function assertGitPrerequisites(cwd) {
  // 1. Git must be on PATH.
  let version;
  try {
    const result = await execFilePromise('git', ['--version'], { cwd });
    version = result.stdout;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error('git is not on PATH: git --version failed with ENOENT');
    }
    throw err;
  }
  if (typeof version !== 'string' || !version.trim()) {
    throw new Error('git is not on PATH: git --version produced no output');
  }

  // 2. user.name must be set.
  let userName;
  try {
    const result = await execFilePromise('git', ['config', '--get', 'user.name'], { cwd });
    userName = result.stdout;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error('git is not on PATH: git config --get user.name failed with ENOENT');
    }
  }
  if (typeof userName !== 'string' || !userName.trim()) {
    throw new Error('git identity missing: user.name is not configured in this repository');
  }

  // 3. user.email must be set.
  let userEmail;
  try {
    const result = await execFilePromise('git', ['config', '--get', 'user.email'], { cwd });
    userEmail = result.stdout;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error('git is not on PATH: git config --get user.email failed with ENOENT');
    }
  }
  if (typeof userEmail !== 'string' || !userEmail.trim()) {
    throw new Error('git identity missing: user.email is not configured in this repository');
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
 * On any failure after the temp file is created, the temp file is removed and any staged
 * changes are unstaged via `git rm --cached` so the working tree is left clean.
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

  try {
    // 1. Write to temp file.
    const data = JSON.stringify(candidate, null, 2);
    await fs.writeFile(tempPath, data, 'utf8');

    // 2. Atomically rename temp -> final.
    await fs.rename(tempPath, finalPath);

    // 3. Stage.
    await gitAdd(finalPath, outputDir);

    // 4. Commit.
    await gitCommit(candidate.id, outputDir);

    return { success: true };
  } catch (error) {
    // Clean up on failure: remove temp file and unstage any partial git state.
    await removeIfExists(tempPath);
    await gitUnstage(finalPath, outputDir);
    throw error;
  }
}

module.exports = { writeCandidateDoc };
