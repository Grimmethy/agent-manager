'use strict';

// query-relax.js: pure query relaxation for prior-art search. No I/O, no module-level mutable state.

const STOPWORDS = new Set(['a', 'an', 'the', 'of', 'for', 'and', 'or', 'to', 'in', 'on', 'with', 'by', 'is', 'our', 'my', 'your']);
const GENERIC_TERMS = new Set(['open', 'source', 'api', 'management', 'contact', 'tool', 'tools', 'app', 'software', 'system', 'platform']);

// Lowercase, split on whitespace, strip leading and trailing punctuation. Internal hyphens are kept (self-hosted stays one token).
function tokenize(query) {
  return query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter(Boolean);
}

// Returns [original query, shorter candidate]. The original is always first. The candidate keeps the first maxWords
// distinctive terms (stopwords and generic terms dropped), in their original order. It is omitted when empty or duplicate.
function relaxQuery(query, maxWords = 3) {
  if (typeof query !== 'string') throw new TypeError('relaxQuery: query must be a string');
  if (!Number.isInteger(maxWords) || maxWords < 1) throw new RangeError('relaxQuery: maxWords must be a positive integer');
  const out = [query];
  const distinctive = tokenize(query).filter((t) => !STOPWORDS.has(t) && !GENERIC_TERMS.has(t));
  if (distinctive.length === 0) return out;
  const candidate = distinctive.slice(0, maxWords).join(' ');
  if (!out.includes(candidate)) out.push(candidate);
  return out;
}

module.exports = { relaxQuery };
