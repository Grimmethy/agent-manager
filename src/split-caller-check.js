'use strict';

// Split caller check (chain step 3 of 4).
//
// A piece whose Files list names a path that is absent from the repo before the split
// creates a new module. If no LATER piece's text or Files line requires that module,
// nothing in the chain ever calls it, so the split is rejected by assertNoUncalledModules.
//
// Pure: the only I/O is fs.existsSync on paths under repoRoot. Nothing here writes to disk
// or touches the queue. Not wired into the split path in this step.
//
// repoRoot is an optional second argument (default: process.cwd()). The one-argument
// contract call findUncalledModules(pieces) keeps working.

const fs = require('fs');
const path = require('path');

function filesOf(piece, index) {
  const files = piece ? piece.Files : undefined;
  if (files === undefined || files === null) return [];
  if (!Array.isArray(files)) {
    throw new TypeError(`piece ${index}: Files must be an array when present`);
  }
  return files;
}

// A later piece requires module m when its text contains m as a full repo-relative path,
// or one of its Files entries equals m. Full paths, not basenames, to avoid false matches.
function laterPieceRequires(pieces, fromIndex, module) {
  for (let j = fromIndex + 1; j < pieces.length; j++) {
    const piece = pieces[j];
    const text = piece && typeof piece.text === 'string' ? piece.text : '';
    if (text.includes(module)) return true;
    if (filesOf(piece, j).includes(module)) return true;
  }
  return false;
}

// Returns [{module, pieceIndex}] for each new module (a Files entry absent from the repo)
// that no later piece's text or Files line requires.
function findUncalledModules(pieces, repoRoot = process.cwd()) {
  if (!Array.isArray(pieces)) throw new TypeError('pieces must be an array');
  const uncalled = [];
  const declared = new Set(); // a module is reported once, at the first piece that declares it
  pieces.forEach((piece, i) => {
    for (const module of filesOf(piece, i)) {
      if (declared.has(module)) continue;
      declared.add(module);
      if (fs.existsSync(path.resolve(repoRoot, module))) continue;
      if (laterPieceRequires(pieces, i, module)) continue;
      uncalled.push({ module, pieceIndex: i });
    }
  });
  return uncalled;
}

// Rejection rule: throws when the split adds a new module nothing later calls.
// Returns undefined when every new module is required. Does not repair the split.
function assertNoUncalledModules(pieces, repoRoot = process.cwd()) {
  const uncalled = findUncalledModules(pieces, repoRoot);
  if (uncalled.length === 0) return undefined;
  const detail = uncalled
    .map((u) => `${u.module} (piece ${u.pieceIndex})`)
    .join(', ');
  const err = new Error(`split adds new module(s) no later step requires: ${detail}`);
  err.code = 'UNCALLED_NEW_MODULE';
  err.uncalled = uncalled;
  throw err;
}

module.exports = { findUncalledModules, assertNoUncalledModules };
