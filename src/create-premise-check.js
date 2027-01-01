'use strict';

// Create-premise check for piece intake (ADR-0024, docs/adr/0024-triggers-not-polls.md).
// Runs once per piece when intake receives it. Pure apart from the injected baseHasFile,
// which defaults to a read-only git lookup via execFileSync with an argument array (no shell).

const { execFileSync } = require('node:child_process');

// baseHasFile(base, path) -> boolean. Throws if the base ref does not resolve to a commit,
// so an unknown base is never mistaken for 'file absent'.
function baseHasFile(base, path) {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], { stdio: 'ignore' });
  } catch {
    throw new Error(`base ref does not resolve to a commit: ${base}`);
  }
  try {
    execFileSync('git', ['cat-file', '-e', `${base}:${path}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// piece: a single item { mode, file, base? } or { items: [...], base? }.
// Returns { ok: false, reason } when a mode 'create' item names a file the base already has.
function checkCreatePremise(piece, { baseHasFile: check = baseHasFile } = {}) {
  const items = Array.isArray(piece?.items) ? piece.items : [piece];
  const base = piece?.base || 'HEAD';
  const existing = [];
  for (const item of items) {
    if (!item || item.mode !== 'create' || !item.file) continue;
    if (check(base, item.file)) existing.push(item.file);
  }
  if (existing.length === 0) return { ok: true };
  return {
    ok: false,
    reason: `create target already exists on base ${base}: ${existing.join(', ')}`,
  };
}

module.exports = { checkCreatePremise, baseHasFile };
