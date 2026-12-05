'use strict';

// pypi.js: adapter that queries the PyPI JSON API for candidate package names derived
// from the input query, and maps each found package to a prior-art row.
//
// Candidate-name approach: the query is slugified (lowercased, non-alphanumeric
// characters replaced with hyphens, consecutive hyphens collapsed, leading/trailing
// hyphens trimmed) to produce a primary candidate name. The primary candidate is
// fetched first. If it returns a 404, a secondary candidate (the query with spaces
// replaced by underscores) is tried. This two-candidate approach covers the two
// most common PyPI naming conventions without requiring a full-text search API.
//
// Endpoint: https://pypi.org/pypi/<name>/json
// Response shape (relevant fields):
//   { info: { name, home_page, license, summary, version, project_url } }
//
// Stars are not available from PyPI, so they are set to 0 for every row.
// License is taken from `info.license`, falling back to null when absent.
//
// The fetch function is injected so tests can stub it without touching the network.
// It must return a Response-like object (with `.json()` and `.status`) or reject
// with an Error on transport failure.
//
// A 429 (rate limit) or transport-level error (network failure) is treated as
// retryable so the prior-art-core pacing layer can back off and retry. A 404 for
// a candidate name is non-fatal and simply means that candidate was not found.

const TRANSPORT_CODES = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNABORTED',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

const PYPI_JSON_BASE = 'https://pypi.org/pypi';

function slugify(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function deriveCandidates(query) {
  const primary = slugify(query);
  if (!primary) return [];
  const secondary = query.replace(/ /g, '_').toLowerCase();
  if (secondary === primary) return [primary];
  return [primary, secondary];
}

function isRetryable(err) {
  if (err === null || typeof err !== 'object') return false;
  if (err.status === 429 || err.statusCode === 429) return true;
  if (err.code && TRANSPORT_CODES.has(err.code)) return true;
  if (err.message && /rate limit/i.test(err.message)) return true;
  return false;
}

function wrapTransportError(err) {
  const wrapped = new Error(`pypi search failed: ${err.message}`);
  wrapped.cause = err;
  return wrapped;
}

function parsePypiJsonResponse(data) {
  if (!data || typeof data !== 'object') {
    throw new Error('pypi: unexpected response shape (expected object)');
  }
  const info = data.info;
  if (!info || typeof info !== 'object') {
    throw new Error('pypi: unexpected response shape (missing info object)');
  }
  const name = info.name || null;
  const license = info.license || null;
  const summary = info.summary || '';
  const homePage = info.home_page || info.project_url || '';
  const version = info.version || '';
  const url = homePage || (name ? `https://pypi.org/project/${name}/` : null);
  return {
    name,
    url,
    license,
    stars: 0,
    description: summary,
    version,
  };
}

async function fetchCandidate(fetchFn, name) {
  const url = `${PYPI_JSON_BASE}/${encodeURIComponent(name)}/json`;
  let response;
  try {
    response = await fetchFn(url);
  } catch (err) {
    throw wrapTransportError(err);
  }
  if (response.status === 404) {
    return null;
  }
  if (response.status === 429) {
    const err = new Error(`pypi rate limited: ${url}`);
    err.status = 429;
    throw err;
  }
  if (response.status >= 400) {
    const err = new Error(`pypi request failed with status ${response.status}: ${url}`);
    err.status = response.status;
    throw err;
  }
  const data = await response.json();
  return parsePypiJsonResponse(data);
}

async function search(query, { fetch: fetchFn } = {}) {
  if (typeof fetchFn !== 'function') {
    throw new Error('pypi adapter requires a fetch function to be injected');
  }
  const candidates = deriveCandidates(query);
  if (candidates.length === 0) {
    return [];
  }
  const rows = [];
  for (const name of candidates) {
    try {
      const row = await fetchCandidate(fetchFn, name);
      if (row) {
        rows.push(row);
        break;
      }
    } catch (err) {
      if (isRetryable(err)) throw err;
      // Non-retryable error on first candidate: do not try secondary.
      throw err;
    }
  }
  return rows;
}

module.exports = { search, deriveCandidates, parsePypiJsonResponse, isRetryable };
