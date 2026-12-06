'use strict';

const fs = require('fs');
const path = require('path');

// A repo is a Rust repo when a Cargo.toml sits at its root. This is a single
// filesystem check, made once per prompt build; nothing here polls or watches.
function isRustRepo(repoRoot) {
  if (!repoRoot || typeof repoRoot !== 'string') return false;
  try {
    return fs.statSync(path.join(repoRoot, 'Cargo.toml')).isFile();
  } catch {
    return false;
  }
}

module.exports = { isRustRepo };
