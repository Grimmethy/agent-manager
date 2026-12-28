'use strict';

// Cited-path verifier: classifies each path a draft cites into exactly one of four buckets.
//   found    - the path appears in the harness search results (no disk check)
//   create   - the path is not searched, and the same line labels it as a file to be created (no disk check)
//   onDisk   - the path is not searched, resolves inside repoRoot, and exists on disk (one stat call)
//   unverified - everything else: a path escaping repoRoot, a filesystem error, or a missing path
//
// Pure apart from the single injected stat call per path. No logging, no writes, no network.

const fs = require('fs');
const path = require('path');

const CREATE_LABEL_RE = /\(create\)|to be created/i;

// True when the resolved absolute path stays inside the resolved root (separator-aware, so '/root-evil' is not inside '/root').
function isInsideRoot(root, abs) {
  const rel = path.relative(root, abs);
  if (rel === '' || rel === '..') return false;
  if (rel.startsWith('..' + path.sep)) return false;
  if (path.isAbsolute(rel)) return false;
  return true;
}

// citations: [{ path, line }], searchResults: iterable of paths, repoRoot: absolute root.
// statFn is injectable for tests; it must throw when the path is absent.
function classifyCitedPaths({ citations, searchResults, repoRoot, statFn = (p) => fs.statSync(p) }) {
  const found = [];
  const create = [];
  const onDisk = [];
  const unverified = [];
  const searched = new Set(searchResults || []);
  const root = path.resolve(repoRoot);

  for (const cite of citations || []) {
    const citedPath = cite.path;
    if (searched.has(citedPath)) {
      found.push(citedPath);
      continue;
    }
    const abs = path.resolve(root, citedPath);
    if (!isInsideRoot(root, abs)) {
      unverified.push(citedPath);
      continue;
    }
    if (CREATE_LABEL_RE.test(String(cite.line || ''))) {
      create.push(citedPath);
      continue;
    }
    try {
      statFn(abs);
      onDisk.push(citedPath);
    } catch {
      unverified.push(citedPath);
    }
  }
  return { found, create, onDisk, unverified };
}

// Builds the blocked message listing unverified paths and the revision-attempt count. Returns null when nothing is unverified.
function buildBlockedMessage({ unverified, attempts }) {
  if (!unverified || unverified.length === 0) return null;
  const lines = [
    `Draft cites ${unverified.length} path(s) that could not be verified against the repo or the search results:`,
    ...unverified.map((p) => `- ${p}`),
    `Revision attempts so far: ${attempts}`,
  ];
  return lines.join('\n');
}

module.exports = { classifyCitedPaths, buildBlockedMessage, CREATE_LABEL_RE };
