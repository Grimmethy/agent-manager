'use strict';

const path = require('path');
const fs = require('fs');

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Looks up relPath inside the first named project whose name appears as a
// whole token in the sentence. Returns { repo, absPath } or null.
function findInNamedProject(relPath, sentence, projects) {
  if (typeof relPath !== 'string' || relPath === '') return null;
  if (typeof sentence !== 'string' || !Array.isArray(projects)) return null;
  for (const project of projects) {
    if (!project || typeof project.name !== 'string' || project.name === '') continue;
    if (typeof project.repoRoot !== 'string' || project.repoRoot === '') continue;
    const tokenRe = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(project.name)}(?![A-Za-z0-9_-])`);
    if (!tokenRe.test(sentence)) continue;
    const absPath = path.join(project.repoRoot, relPath);
    let st;
    try {
      st = fs.statSync(absPath);
    } catch (_err) {
      continue;
    }
    if (st.isFile()) return { repo: project.name, absPath };
  }
  return null;
}

module.exports = { findInNamedProject };
