'use strict';
// Attempt blocker classifier and attempt fingerprint. Pure: no file, network, or model access.
const crypto = require('crypto');

const LAYOUT_MISMATCH_RE = /not on this branch|neither .{0,80}exists|does not exist|doesn't exist|does not produce|doesn't produce|do not produce/i;
const MISSING_DATA_SOURCE_RE = /not in this checkout|point to where|data source|not available to the pipeline|someone needs to (?:supply|point)|must supply/i;
const UNRESOLVED_DESIGN_RE = /human decision|design decision|conflicts? with|open question|choose the approach/i;

const STOPWORDS = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'are', 'was', 'its', 'not', 'from', 'into', 'but', 'which', 'when', 'where', 'there', 'their', 'they', 'does', 'did', 'will', 'would', 'should', 'can', 'all', 'any', 'one', 'also', 'only', 'than', 'then', 'them', 'these', 'those', 'been', 'being', 'about', 'over', 'under', 'have', 'has', 'had']);

function significantWords(text) {
  const out = new Set();
  for (const w of String(text).toLowerCase().match(/[a-z0-9_]+/g) || []) {
    if (w.length > 2 && !STOPWORDS.has(w)) out.add(w);
  }
  return out;
}

// The criterion line sharing the most backticked names and words with the stop text, or null when none shares any.
function bestCriterion(stopText, criteria) {
  const symbols = [...stopText.matchAll(/`([^`]{3,})`/g)].map((m) => m[1].trim()).filter(Boolean);
  const words = significantWords(stopText);
  let best = null;
  let bestScore = 0;
  for (const line of criteria) {
    if (typeof line !== 'string') continue;
    let score = 0;
    for (const s of symbols) if (line.includes(s)) score += 2;
    for (const w of significantWords(line)) if (words.has(w)) score += 1;
    if (score > bestScore) { best = line; bestScore = score; }
  }
  return best;
}

function classifyBlocker(stopText, criteria) {
  const text = typeof stopText === 'string' ? stopText : '';
  const list = Array.isArray(criteria) ? criteria : [];
  let category = 'other';
  if (LAYOUT_MISMATCH_RE.test(text)) category = 'layout-mismatch';
  else if (MISSING_DATA_SOURCE_RE.test(text)) category = 'missing-data-source';
  else if (UNRESOLVED_DESIGN_RE.test(text)) category = 'unresolved-design';
  if (category === 'other') return { category, conflictingCriterion: null };
  return { category, conflictingCriterion: bestCriterion(text, list) };
}

// sha256 hex of the spec and repo head. A null head mixes in fresh random bytes, so every call differs.
function attemptFingerprint(specText, repoHead) {
  if (typeof specText !== 'string') throw new TypeError('specText must be a string');
  const hash = crypto.createHash('sha256');
  if (typeof repoHead === 'string') {
    hash.update(specText, 'utf8');
    hash.update('\u0000');
    hash.update(repoHead, 'utf8');
  } else {
    hash.update(crypto.randomBytes(32));
    hash.update('\u0000');
    hash.update(specText, 'utf8');
  }
  return hash.digest('hex');
}

module.exports = { classifyBlocker, attemptFingerprint };
