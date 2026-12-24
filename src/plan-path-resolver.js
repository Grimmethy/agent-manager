'use strict';
// Pure plan-path resolver: no I/O. Inputs are cited paths, create markers and tracked files.

function baseName(p) {
  const i = p.lastIndexOf('/');
  return i < 0 ? p : p.slice(i + 1);
}

function levenshtein(a, b) {
  let prev = [];
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[b.length];
}

function resolvePlanPaths({ citedPaths = [], createMarkers = [], trackedFiles = [] } = {}) {
  const markers = new Set(createMarkers);
  const tracked = new Set(trackedFiles);
  const out = [];
  for (const p of citedPaths) {
    const lower = baseName(p).toLowerCase();
    // R1 create-marked
    if (/*R1*/ markers.has(p)) { out.push({ path: p, action: 'create-marked' }); continue; }
    // R2 existing
    if (/*R2*/ tracked.has(p)) { out.push({ path: p, action: 'existing' }); continue; }
    // R3 corrected: unique case-insensitive basename match; a tie goes to R6
    const r3 = trackedFiles.filter((t) => baseName(t).toLowerCase() === lower);
    if (/*R3*/ r3.length === 1) { out.push({ path: p, action: 'corrected', from: p, to: r3[0] }); continue; }
    if (/*R6*/ r3.length > 1) { out.push({ path: p, action: 'ambiguous', candidates: r3.slice() }); continue; }
    // R4 corrected-typo: unique basename at Levenshtein distance 1; a tie goes to R6
    const r4 = trackedFiles.filter((t) => levenshtein(baseName(t).toLowerCase(), lower) === 1);
    if (/*R4*/ r4.length === 1) { out.push({ path: p, action: 'corrected-typo', from: p, to: r4[0] }); continue; }
    if (/*R6*/ r4.length > 1) { out.push({ path: p, action: 'ambiguous', candidates: r4.slice() }); continue; }
    // R5 created-by-default: no match at any level
    if (/*R5*/ true) out.push({ path: p, action: 'created-by-default' });
  }
  return out;
}

function formatPlanPathLines(resolutions) {
  return resolutions.map((r) => `${r.path} [${r.action}]`);
}

module.exports = { resolvePlanPaths, formatPlanPathLines };
