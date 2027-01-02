'use strict';

// Verifies a diff and its acceptance commands in a throwaway directory outside the repo.
// Never touches the live checkout; never creates a branch or commit.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_EXCERPT_CHARS = 4000;
const MAX_BUFFER = 1024 * 1024 * 32;

function defaultMaterialize(repoRoot, scratchDir) {
  const archive = spawnSync('git', ['-C', repoRoot, 'archive', 'HEAD'], { maxBuffer: MAX_BUFFER * 16 });
  if (archive.status !== 0) {
    throw new Error(`git archive failed: ${String(archive.stderr || '').slice(0, 300)}`);
  }
  const untar = spawnSync('tar', ['-x', '-C', scratchDir], { input: archive.stdout, maxBuffer: MAX_BUFFER * 16 });
  if (untar.status !== 0) {
    throw new Error(`tar extract failed: ${String(untar.stderr || '').slice(0, 300)}`);
  }
}

function defaultRunner({ command, cwd, timeoutMs }) {
  const r = spawnSync(command, { cwd, shell: true, timeout: timeoutMs, encoding: 'utf8', maxBuffer: MAX_BUFFER });
  const timedOut = !!(r.error && r.error.code === 'ETIMEDOUT');
  return { status: r.status, timedOut, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function applyDiff(scratchDir, diffText) {
  const text = typeof diffText === 'string' ? diffText : '';
  if (!text.trim()) return { applied: false, reason: 'empty diff' };
  const file = path.join(os.tmpdir(), `scratch-verify-${process.pid}-${Date.now()}.patch`);
  try {
    fs.writeFileSync(file, text.endsWith('\n') ? text : `${text}\n`);
    const r = spawnSync('git', ['apply', '--binary', '--whitespace=nowarn', file], { cwd: scratchDir, encoding: 'utf8' });
    if (r.status !== 0) {
      return { applied: false, reason: String(r.stderr || (r.error && r.error.message) || 'git apply failed').slice(0, 300) };
    }
    return { applied: true };
  } catch (e) {
    return { applied: false, reason: String((e && e.message) || e).slice(0, 300) };
  } finally {
    try { fs.unlinkSync(file); } catch { /* best-effort */ }
  }
}

function excerptOf(stdout, stderr, excerptChars) {
  const combined = `${stdout || ''}${stderr || ''}`;
  return combined.length > excerptChars ? combined.slice(-excerptChars) : combined;
}

/**
 * Applies `diffText` to a fresh copy of HEAD in a temp dir outside `repoRoot`, then runs each command there.
 * Returns an array of { command, outcome, excerpt } with outcome one of pass | fail | not-applied | timed-out.
 * If the scratch directory cannot be removed, the array gets a `cleanupError` property; outcomes are unchanged.
 */
function verifyDiffInScratch({
  repoRoot,
  diffText,
  commands = [],
  runner = defaultRunner,
  materialize,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  excerptChars = DEFAULT_EXCERPT_CHARS,
} = {}) {
  if (!repoRoot) throw new Error('verifyDiffInScratch: repoRoot is required');
  const root = path.resolve(repoRoot);
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-verify-'));
  const rel = path.relative(root, scratchDir);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    fs.rmSync(scratchDir, { recursive: true, force: true });
    throw new Error('verifyDiffInScratch: scratch directory is inside repoRoot');
  }

  const mat = materialize || ((dir) => defaultMaterialize(root, dir));
  const result = [];
  try {
    try {
      mat(scratchDir);
    } catch (e) {
      const excerpt = String((e && e.message) || e).slice(0, excerptChars);
      for (const command of commands) result.push({ command, outcome: 'fail', excerpt });
      return result;
    }

    const applied = applyDiff(scratchDir, diffText);
    if (!applied.applied) {
      for (const command of commands) {
        result.push({ command, outcome: 'not-applied', excerpt: applied.reason || '' });
      }
      return result;
    }

    for (const command of commands) {
      let r;
      try {
        r = runner({ command, cwd: scratchDir, timeoutMs });
      } catch (e) {
        result.push({ command, outcome: 'fail', excerpt: String((e && e.message) || e).slice(0, excerptChars) });
        continue;
      }
      const excerpt = excerptOf(r.stdout, r.stderr, excerptChars);
      let outcome;
      if (r.timedOut) outcome = 'timed-out';
      else if (r.status === 0) outcome = 'pass';
      else outcome = 'fail';
      result.push({ command, outcome, excerpt });
    }
    return result;
  } finally {
    try {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    } catch (e) {
      result.cleanupError = String((e && e.message) || e);
    }
  }
}

module.exports = { verifyDiffInScratch, DEFAULT_TIMEOUT_MS, DEFAULT_EXCERPT_CHARS };
