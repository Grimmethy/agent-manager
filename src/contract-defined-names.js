'use strict';

// Contract-defined names: identifiers that the task text declares as being created or
// defined by another piece of a multi-subtask plan. Recognised shapes (case-insensitive):
//   - "NAME ... DEFINED BY SUBTASK <n>"
//   - "DEFINED BY SUBTASK <n> ... NAME"
//   - "created by subtask/piece <n>"
//   - "new module NAME"
//   - "subtask <n> defines NAME"
//
// An identifier is [A-Za-z_][A-Za-z0-9_]* with at least one lowercase and one uppercase
// letter OR an underscore (so pure lowercase words like "isHubBlocked" alone would not
// count -- they need the DECLARATION pattern above to be recognised).
//
// Used by: adhoc-diff-sanity.js `adhocNoChangesClaimProblem` to drop tokens that the
// request names but that are legitimately not in the repo yet (they are created by a
// later subtask in the same plan).

const IDENTIFIER_VALID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isValidIdentifier(s) {
  if (!IDENTIFIER_VALID_RE.test(s)) return false;
  if (s.includes('_')) return true;
  return /[a-z]/.test(s) && /[A-Z]/.test(s);
}

function extractIdentifiers(text) {
  const ids = [];
  const re = /[A-Za-z_][A-Za-z0-9_]*/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (isValidIdentifier(m[0])) ids.push(m[0]);
  }
  return ids;
}

// -> Set<string> of identifiers declared as defined/created by another piece.
function definedLaterNames(taskText) {
  const names = new Set();
  const text = String(taskText || '');

  // Pattern 1: "NAME ... DEFINED BY SUBTASK <n>"
  // Split by "DEFINED BY SUBTASK <n>" and find the LAST valid identifier in each
  // preceding segment.
  const parts1 = text.split(/\bdefined\s+by\s+subtask\s+\d+/i);
  for (let i = 0; i < parts1.length - 1; i++) {
    const ids = extractIdentifiers(parts1[i]);
    if (ids.length > 0) names.add(ids[ids.length - 1]);
  }

  // Pattern 2: "DEFINED BY SUBTASK <n> ... NAME"
  // Split by "DEFINED BY SUBTASK <n>" and find the FIRST valid identifier in each
  // succeeding segment.
  for (let i = 1; i < parts1.length; i++) {
    const ids = extractIdentifiers(parts1[i]);
    if (ids.length > 0) names.add(ids[0]);
  }

  // Pattern 3: "NAME ... created by subtask/piece <n>"
  // The NAME is the LAST valid identifier before "created by subtask/piece <n>".
  const PATTERN_CREATED = /\bcreated\s+by\s+(?:subtask|piece)\s+\d+/i;
  const parts3 = text.split(PATTERN_CREATED);
  for (let i = 0; i < parts3.length - 1; i++) {
    const ids = extractIdentifiers(parts3[i]);
    if (ids.length > 0) names.add(ids[ids.length - 1]);
  }

  // Pattern 4: "new module NAME"
  const PATTERN_NEW_MODULE = /\bnew\s+module\s+([A-Za-z_][A-Za-z0-9_]*)/gi;
  let m;
  while ((m = PATTERN_NEW_MODULE.exec(text)) !== null) {
    if (isValidIdentifier(m[1])) names.add(m[1]);
  }

  // Pattern 5: "subtask <n> defines NAME"
  const PATTERN_SUBTASK_DEFINES = /\bsubtask\s+\d+\s+defines\s+([A-Za-z_][A-Za-z0-9_]*)/gi;
  while ((m = PATTERN_SUBTASK_DEFINES.exec(text)) !== null) {
    if (isValidIdentifier(m[1])) names.add(m[1]);
  }

  return names;
}

module.exports = { definedLaterNames };
