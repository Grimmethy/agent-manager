'use strict';

// repo-examination-facts.js: pure parser that turns gh api JSON (repo + commits)
// into a facts record, plus a MIT-compatibility check and a git clone helper.
//
// This is a library module. It has no production caller in this piece; the
// caller is the repo-examination task from a sibling piece (HUB1282 · 2/8).
//
// Principles:
// P-1: The only event that triggers cloning is a caller invoking cloneRepo.
// P-2: JavaScript is used because the existing codebase is JavaScript.
// P-3: Invalid input throws an Error, not a silent failure.
// P-4: All external values come from parameters or config.
// P-5: No UI, no status file, no visible state beyond the returned object.
// P-6: The parser handles any valid GitHub repo JSON.
// P-7: Tests use fixture JSON only and make no network calls.

const path = require('path');

const NAME_RE = /^[A-Za-z0-9._-]+$/;

// Permissive SPDX identifiers that are MIT-compatible.
const MIT_COMPATIBLE_IDS = new Set([
  'MIT',
  'ISC',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'Apache-2.0',
  'Unlicense',
  'CC0-1.0',
]);

/**
 * Check whether a SPDX identifier is in the MIT-compatible allowlist.
 *
 * @param {string|null|undefined} spdxId
 * @returns {boolean}
 */
function isMITCompatible(spdxId) {
  if (spdxId == null) return false;
  return MIT_COMPATIBLE_IDS.has(spdxId);
}

/**
 * Parse a GitHub repo JSON object and a commits array into a facts record.
 *
 * @param {object} repoJson - A decoded gh api repos/{owner}/{repo} response.
 * @param {Array} commitsJson - An array of commit objects from
 *   gh api repos/{owner}/{repo}/commits?since=<14 days ago>.
 * @returns {{ stars: number|null, forks: number|null, openIssues: number|null,
 *   pushedAt: string|null, licenseSpdxId: string|null,
 *   commitsLast14Days: number, isMITCompatible: boolean }}
 * @throws {Error} if repoJson is not an object or commitsJson is not an array.
 */
function parseRepoFacts(repoJson, commitsJson) {
  if (repoJson === null || typeof repoJson !== 'object' || Array.isArray(repoJson)) {
    throw new Error('repoJson must be an object');
  }
  if (!Array.isArray(commitsJson)) {
    throw new Error('commitsJson must be an array');
  }

  const license = repoJson.license;
  let licenseSpdxId = null;
  if (license && typeof license === 'object' && license.spdx_id) {
    licenseSpdxId = license.spdx_id;
  }

  return {
    stars: repoJson.stargazers_count ?? null,
    forks: repoJson.forks_count ?? null,
    openIssues: repoJson.open_issues_count ?? null,
    pushedAt: repoJson.pushed_at ?? null,
    licenseSpdxId,
    commitsLast14Days: commitsJson.length,
    isMITCompatible: isMITCompatible(licenseSpdxId),
  };
}

/**
 * Clone a GitHub repository into the analysis clones directory.
 *
 * @param {string} owner - Repository owner (GitHub login).
 * @param {string} repo - Repository name (slug).
 * @param {string} clonesDir - Absolute path to the clones directory.
 * @param {function} [run=execFileSync] - Injected process runner for testability.
 *   Called as run(cmd, args).
 * @returns {string} The absolute path to the cloned directory.
 * @throws {Error} if owner or repo does not match the allowed character set.
 */
function cloneRepo(owner, repo, clonesDir, run) {
  if (typeof owner !== 'string' || !NAME_RE.test(owner)) {
    throw new Error(`Invalid owner: ${JSON.stringify(owner)}`);
  }
  if (typeof repo !== 'string' || !NAME_RE.test(repo)) {
    throw new Error(`Invalid repo: ${JSON.stringify(repo)}`);
  }

  const dest = path.join(clonesDir, `${owner}-${repo}`);
  const url = `https://github.com/${owner}/${repo}.git`;

  const runner = run || require('child_process').execFileSync;
  runner('git', ['clone', '--depth', '50', url, dest]);

  return dest;
}

module.exports = { parseRepoFacts, isMITCompatible, cloneRepo };
