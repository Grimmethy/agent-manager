'use strict';

// src/approved-diff-hash.js (2026-10-31): helper module for verifying an
// approved-diff hash against the current raw diff of a task, and for
// computing per-file sha256 digests over a repo root. Used by the
// adhoc-diff pipeline to stamp approvedDiffSha256 at approval time and
// to verify the hash before the final commit lands.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Return the hex-encoded sha256 of `text` (coerced to string, UTF-8).
function sha256Text(text) {
  return crypto
    .createHash('sha256')
    .update(String(text), 'utf8')
    .digest('hex');
}

// Verify that `task.rawDiff` matches `task.approvedDiffSha256`.
// - If approvedDiffSha256 is absent (undefined / null / ''), return
//   `{ legacy: true }` -- the task predates the stamp.
// - If the hashes match, return `{ legacy: false, verified: true, sha256 }`.
// - On mismatch, throw an Error naming the task id (or title) and the
//   first 12 characters of both hashes.
function verifyApprovedDiffHash(task) {
  const approved = task && task.approvedDiffSha256;
  if (!approved) {
    return { legacy: true };
  }
  const rawDiff = (task && task.rawDiff) || '';
  const actual = sha256Text(rawDiff);
  if (actual === approved) {
    return { legacy: false, verified: true, sha256: actual };
  }
  const id = (task && task.id) || (task && task.title) || '(unknown task)';
  const exp = String(approved).slice(0, 12);
  const act = actual.slice(0, 12);
  throw new Error(
    `approved diff hash mismatch for task ${id}: expected ${exp}…, actual ${act}…`,
  );
}

// Return a plain object mapping each path in `files` to its sha256 hex
// digest over the file's contents on disk, resolved against `repoRoot`.
// - Files that no longer exist are skipped (no key in the result).
// - Paths that escape `repoRoot` are skipped (no key in the result).
// - Other errors (EACCES, etc.) are rethrown.
// - A non-array `files` is treated as empty.
function computeFileHashes(repoRoot, files) {
  if (!repoRoot || typeof repoRoot !== 'string') {
    return {};
  }
  const root = path.resolve(repoRoot);
  const result = {};
  const list = Array.isArray(files) ? files : [];
  for (const rel of list) {
    if (typeof rel !== 'string') continue;
    let abs;
    try {
      abs = path.resolve(root, rel);
    } catch {
      continue;
    }
    if (!abs.startsWith(root + path.sep) && abs !== root) continue;
    if (!fs.existsSync(abs)) continue;
    try {
      const buf = fs.readFileSync(abs);
      result[rel] = crypto.createHash('sha256').update(buf).digest('hex');
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) continue;
      throw err;
    }
  }
  return result;
}

module.exports = { sha256Text, verifyApprovedDiffHash, computeFileHashes };
