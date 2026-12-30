// review-file-digest.js
//
// Pure helper for producing a bounded digest of a unified diff for inclusion
// in an LLM prompt.
//
// `renderDiffForPrompt(text, { limit, budget })` returns a string that fits
// within `budget` characters and contains at most `limit` full sections.
// Sections beyond the limit or budget are replaced by a short marker.
//
// `splitSections(text)` splits a diff at each `diff --git` header, preserving
// headers, paths, and byte order exactly. Invariant: splitSections(x).join('')
// === x for any input.
//
// `digestSection(section, firstLines)` returns { lineCount, byteCount, sha256,
// firstAdded } for a single section. `firstAdded` contains up to `firstLines`
// lines that begin with '+' (not '+++'), excluding any FIND text from
// edit-form blocks.

const crypto = require('crypto');

const SECTION_HEADER_RE = /^diff --git /m;

/**
 * Split a unified diff at each `diff --git` section header.
 * Returns an array of strings, each starting with `diff --git`.
 * The concatenation of all returned strings equals the input exactly.
 * @param {string} text
 * @returns {string[]}
 */
function splitSections(text) {
  if (typeof text !== 'string') {
    throw new TypeError('splitSections requires a string');
  }
  if (text.length === 0) {
    return [];
  }
  // Use a capturing group to keep the separator in the split result
  const PARTITION_RE = /(^diff --git .*$)/m;
  const parts = text.split(PARTITION_RE);
  // split with capturing group produces: [before, sep1, after1, sep2, after2, ...]
  const result = [];
  let i = 0;
  // If text starts with a header, parts[0] is '' and parts[1] is the first header.
  if (parts[0] === '') {
    i = 1;
  } else {
    // preamble first
    if (parts[0].length > 0) {
      result.push(parts[0]);
    }
    i = 1;
  }
  while (i < parts.length) {
    const header = parts[i]; // e.g. "diff --git a/foo b/bar"
    const body = i + 1 < parts.length ? parts[i + 1] : '';
    result.push(header + body);
    i += 2;
  }
  return result;
}

/**
 * Digest a single diff section.
 * @param {string} section - a single diff section (starts with "diff --git")
 * @param {number} firstLines - max number of added lines to include in firstAdded
 * @returns {{ lineCount: number, byteCount: number, sha256: string, firstAdded: string[] }}
 */
function digestSection(section, firstLines) {
  if (typeof section !== 'string') {
    throw new TypeError('digestSection requires a string section');
  }
  if (typeof firstLines !== 'number' || firstLines < 0) {
    throw new RangeError('firstLines must be a non-negative number');
  }

  const lineCount = section.split('\n').length;
  const byteCount = Buffer.byteLength(section, 'utf8');
  const sha256 = crypto.createHash('sha256').update(section).digest('hex');

  const lines = section.split('\n');
  const firstAdded = [];
  let inFindBlock = false;

  for (const line of lines) {
    if (line.startsWith('FIND:')) {
      inFindBlock = true;
      continue;
    }
    if (inFindBlock && line.startsWith('=====')) {
      // End of the FIND block separator
      inFindBlock = false;
      continue;
    }
    if (inFindBlock) {
      // Skip lines inside the FIND block
      continue;
    }
    // Only collect added lines (begin with '+', not '+++')
    if (line.startsWith('+') && !line.startsWith('+++')) {
      if (firstAdded.length < firstLines) {
        firstAdded.push(line.slice(1)); // strip the leading '+'
      }
    }
  }

  return { lineCount, byteCount, sha256, firstAdded };
}

/**
 * Render a bounded digest of a diff for inclusion in a prompt.
 * @param {string} text - the full diff text
 * @param {{ limit: number, budget: number }} options
 * @returns {string}
 */
function renderDiffForPrompt(text, options) {
  if (typeof text !== 'string') {
    throw new TypeError('renderDiffForPrompt requires a string text');
  }
  if (!options || typeof options !== 'object') {
    throw new TypeError('renderDiffForPrompt requires an options object with limit and budget');
  }
  const { limit, budget } = options;
  if (typeof limit !== 'number' || limit < 0) {
    throw new RangeError('limit must be a non-negative number');
  }
  if (typeof budget !== 'number' || budget < 0) {
    throw new RangeError('budget must be a non-negative number');
  }

  const sections = splitSections(text);
  const rendered = [];
  let totalBytes = 0;
  let sectionCount = 0;

  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    const sectionByteLen = Buffer.byteLength(section, 'utf8');

    // Check if adding this section would exceed budget
    if (totalBytes + sectionByteLen > budget && totalBytes > 0) {
      // Add a marker and stop
      const marker = `\n<!-- ... ${sections.length - i} more sections omitted ... -->\n`;
      if (totalBytes + Buffer.byteLength(marker, 'utf8') <= budget) {
        rendered.push(marker);
      }
      break;
    }

    // Check if we've hit the section limit
    if (sectionCount >= limit) {
      const remaining = sections.length - i;
      const marker = `\n<!-- ... ${remaining} more sections omitted ... -->\n`;
      if (totalBytes + Buffer.byteLength(marker, 'utf8') <= budget) {
        rendered.push(marker);
      }
      break;
    }

    rendered.push(section);
    totalBytes += sectionByteLen;
    sectionCount++;
  }

  return rendered.join('');
}

module.exports = { splitSections, digestSection, renderDiffForPrompt };
