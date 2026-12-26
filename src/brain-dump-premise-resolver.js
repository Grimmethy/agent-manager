'use strict';

// brain-dump-premise-resolver.js -- maps a brain-dump entry's stated intent to existing
// repo paths (no model call), and checks drafted targets against the filesystem.
// Both functions take an injectable `exists(absPath)` so callers and tests control I/O.

const fs = require('fs');
const path = require('path');
const { resolveAnchors } = require('./path-prefetch.js');

function defaultExists(absPath) {
  return fs.existsSync(absPath);
}

// Returns { targets: string[] } -- repo-relative paths that the intent resolves to and that
// exist. Greenfield or ambiguous results yield no targets.
function resolveExistingTargets({ intent, repoRoot, exists }) {
  const text = String(intent || '');
  if (!text.trim() || !repoRoot) return { targets: [] };
  const check = typeof exists === 'function' ? exists : defaultExists;
  const anchors = resolveAnchors({ repoRoot, title: text, rawText: text });
  if (!anchors || anchors.status !== 'matched') return { targets: [] };
  const targets = anchors.paths.filter((p) => check(path.join(repoRoot, p)));
  return { targets };
}

// Returns { ok, missing } -- `missing` lists each repo-relative target the injected exists
// function rejects. ok is true only when nothing is missing.
function validateDraftTargets({ targets, repoRoot, exists }) {
  const check = typeof exists === 'function' ? exists : defaultExists;
  const missing = (Array.isArray(targets) ? targets : []).filter((t) => !check(path.join(repoRoot, t)));
  return { ok: missing.length === 0, missing };
}

module.exports = { resolveExistingTargets, validateDraftTargets };
