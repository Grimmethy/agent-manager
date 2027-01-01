'use strict';
const fs = require('fs');
const path = require('path');

// Product names that look like .js file paths but are libraries, not files in a repo.
const NAMES = ['next.js', 'node.js', 'vue.js', 'react.js', 'nuxt.js', 'express.js', 'three.js', 'rough.js', 'chart.js', 'd3.js', 'alpine.js', 'backbone.js', 'ember.js', 'meteor.js', 'nest.js', 'p5.js', 'anime.js', 'moment.js', 'day.js', 'lodash.js'];

// Frozen Set. Object.freeze alone does not block Set mutators, so add, delete and clear are overridden to throw.
const KNOWN_PRODUCT_NAMES = (() => {
  const set = new Set(NAMES);
  const refuse = () => { throw new TypeError('KNOWN_PRODUCT_NAMES is read-only'); };
  set.add = refuse;
  set.delete = refuse;
  set.clear = refuse;
  return Object.freeze(set);
})();

// -> true when a non-directory entry named `basename` (case-insensitive) exists anywhere under repoRoot or any extraRoots entry.
// -> false when none does. -> 'unknown' on any read error (the caller treats that as existing, so no skip).
// Symlinked directories are not followed (withFileTypes reports them as non-directories).
function findBasenameInRepo(basename, repoRoot, extraRoots = []) {
  try {
    const target = String(basename).toLowerCase();
    const starts = [repoRoot, ...extraRoots.map((r) => path.resolve(repoRoot, String(r)))];
    const stack = starts.slice();
    while (stack.length > 0) {
      const dir = stack.pop();
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) stack.push(path.join(dir, entry.name));
        else if (entry.name.toLowerCase() === target) return true;
      }
    }
    return false;
  } catch (err) {
    return 'unknown';
  }
}

module.exports = { KNOWN_PRODUCT_NAMES, findBasenameInRepo };
