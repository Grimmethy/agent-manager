'use strict';

const { createHash } = require('node:crypto');

// Derive a stable identifier from a project-relative path plus an ordinal.
// Pure: no clock, no randomness. Same inputs always yield the same output.
function deterministicId({ relPath, ordinal, prefix }) {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw new TypeError('deterministicId: relPath must be a non-empty string');
  }
  if (relPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(relPath)) {
    throw new TypeError(`deterministicId: relPath must be project-relative, got ${relPath}`);
  }
  const normalized = relPath.replace(/\\/g, '/');
  if (normalized.split('/').some((seg) => seg === '..')) {
    throw new TypeError(`deterministicId: relPath must not contain '..' segments, got ${relPath}`);
  }
  if (!Number.isSafeInteger(ordinal) || ordinal < 0) {
    throw new TypeError(`deterministicId: ordinal must be a non-negative safe integer, got ${ordinal}`);
  }
  if (typeof prefix !== 'string' || prefix.length === 0) {
    throw new TypeError('deterministicId: prefix must be a non-empty string');
  }
  const hex = createHash('sha256').update(`${normalized}\n${ordinal}`).digest('hex').slice(0, 16);
  return `${prefix}-${hex}`;
}

module.exports = { deterministicId };
