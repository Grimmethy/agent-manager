'use strict';

// npm.js: adapter that queries the npm public registry search API and maps results
// to the prior-art row contract.
//
// Endpoint: https://registry.npmjs.org/-/v1/search?text=<query>
// The registry returns `{ objects: [{ package: { name, version, license, description },
// score: {...} }, ...] }`. Stars are not available from the registry, so they are
// set to 0 for every row (this matches the contract's requirement that `stars` be a
// number). License is taken from `package.license`, falling back to null when absent.
//
// The fetch function is injected so tests can stub it without touching the network.
// It must return a Response-like object (with `.json()` and `.status`) or reject with
// an Error on transport failure.
//
// A 429 (rate limit) or transport-level error (network failure) is treated as
// retryable so the prior-art-core pacing layer can back off and retry.

const TRANSPORT_CODES = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNABORTED',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

const NPM_SEARCH_URL = 'https://registry.npmjs.org/-/v1/search';

function isRetryable(err) {
  if (err === null || typeof err !== 'object') return false;
  if (err.status === 429 || err.statusCode === 429) return true;
  if (err.code && TRANSPORT_CODES.has(err.code)) return true;
  if (err.message && /rate limit/i.test(err.message)) return true;
  return false;
}

function wrapTransportError(err) {
  const wrapped = new Error(`npm search failed: ${err.message}`);
  wrapped.cause = err;
  return wrapped;
}

function parseNpmSearchOutput(data) {
  if (!data || typeof data !== 'object') {
    throw new Error('npm search: unexpected response shape (expected object)');
  }
  const objects = data.objects;
  if (!Array.isArray(objects)) {
    throw new Error('npm search: unexpected response shape (expected { objects: [...] })');
  }
  return objects.map((entry) => {
    const pkg = entry && entry.package ? entry.package : null;
    const name = (pkg && pkg.name) || null;
    const license = (pkg && pkg.license) || null;
    const description = (pkg && pkg.description) || '';
    const version = (pkg && pkg.version) || '';
    const url = name ? `https://www.npmjs.com/package/${name}` : null;
    return {
      name,
      url,
      license,
      stars: 0,
      description,
      version,
    };
  });
}

async function search(query, { fetch: fetchFn } = {}) {
  if (typeof fetchFn !== 'function') {
    throw new Error('npm adapter requires a fetch function to be injected');
  }
  const encoded = encodeURIComponent(query);
  const url = `${NPM_SEARCH_URL}?text=${encoded}`;
  let response;
  try {
    response = await fetchFn(url);
  } catch (err) {
    throw wrapTransportError(err);
  }
  if (response.status === 429) {
    const err = new Error(`npm search rate limited: ${url}`);
    err.status = 429;
    throw err;
  }
  if (response.status >= 400) {
    const err = new Error(`npm search failed with status ${response.status}: ${url}`);
    err.status = response.status;
    throw err;
  }
  let data;
  try {
    data = await response.json();
  } catch (err) {
    throw wrapTransportError(err);
  }
  return parseNpmSearchOutput(data);
}

module.exports = { search, parseNpmSearchOutput, isRetryable };
