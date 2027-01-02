'use strict';

// Ground-truth block for prompts: lists the top-level ALL_CAPS assignment lines of each
// target file verbatim, so the model quotes real constant names instead of inventing
// alternatives. Pure and read-only -- no side effects at require time, no model calls.

const fs = require('node:fs');
const path = require('node:path');

const HEADER = 'Ground truth from target file. Do not invent alternative names.';
const CONSTANT_LINE = /^[A-Z][A-Z0-9_]*\s*=/;

// Returns a labelled section for one target file: its column-zero ALL_CAPS assignment
// lines, or a 'not readable' / 'none found' line. Never throws, so one bad target cannot
// break the whole block.
function groundingBlock(filePath, repoRoot) {
  const absolute = path.resolve(repoRoot, filePath);
  let text;
  try {
    text = fs.readFileSync(absolute, 'utf8');
  } catch (_err) {
    return `${filePath}: not readable`;
  }
  const matched = text
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => CONSTANT_LINE.test(line));
  if (matched.length === 0) {
    return `${filePath}: none found`;
  }
  return [`${filePath}:`, ...matched].join('\n');
}

// One string: the header, then one labelled section per target, in order. Makes no model
// call. An empty or missing target list yields an empty string.
function groundingBlockForTask(repoRoot, targetPaths) {
  const targets = Array.isArray(targetPaths) ? targetPaths : [];
  if (targets.length === 0) return '';
  const sections = targets.map((p) => groundingBlock(p, repoRoot));
  return [HEADER, ...sections].join('\n\n');
}

module.exports = { groundingBlock, groundingBlockForTask };
