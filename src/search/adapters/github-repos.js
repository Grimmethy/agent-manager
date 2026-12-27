'use strict';

// github-repos.js: adapter that runs `gh search repos` and maps the output to contract rows.
//
// Field names (name, url, license, stargazersCount, updatedAt) were verified against
// `gh search repos --help` (gh v2.45.0) and the `--json` flag's documented field list.
// The gh CLI serialises these as camelCase JSON keys on each result object.
//
// The execGh function is injected so tests can stub it without touching the network
// or requiring a real gh binary. It must return a promise that resolves to a string
// (the command's stdout) or rejects with an Error on non-zero exit / transport failure.
//
// A rate-limit or network failure (status 429, or a transport-level error code such
// as ECONNRESET) throws a retryable error so the prior-art-core pacing layer can
// back off and retry. Any other failure is surfaced directly.

// fullName, description, size and pushedAt added for FF-2 (feature_search): the labelling model reads the
// description and size, and pushedAt is the last push (the contract's "last commit"); all are in the list above.
const GH_SEARCH_REPOS_FIELDS = 'name,fullName,url,description,license,size,stargazersCount,updatedAt,pushedAt';

function parseReposOutput(stdout) {
  const parsed = JSON.parse(stdout);
  if (!Array.isArray(parsed)) {
    throw new Error(`gh search repos: unexpected output shape (expected array, got ${typeof parsed})`);
  }
  return parsed.map((item) => {
    const license = item.license && item.license.spdxId ? item.license.spdxId : null;
    return {
      name: item.name || null,
      url: item.url || null,
      license,
      stars: item.stargazersCount !== undefined ? item.stargazersCount : null,
      updatedAt: item.updatedAt || null,
      fullName: item.fullName || null,
      description: item.description || '',
      size: item.size !== undefined ? item.size : null,
      pushedAt: item.pushedAt || null,
    };
  });
}

function isRetryable(err) {
  if (err === null || typeof err !== 'object') return false;
  if (err.status === 429 || err.statusCode === 429) return true;
  if (err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' || err.code === 'ECONNREFUSED') return true;
  if (err.message && /rate limit/i.test(err.message)) return true;
  return false;
}

function wrapTransportError(err) {
  const wrapped = new Error(`gh search repos failed: ${err.message}`);
  wrapped.cause = err;
  return wrapped;
}

async function search(query, { execGh, extraArgs = [] } = {}) {
  if (typeof execGh !== 'function') {
    throw new Error('github-repos adapter requires an execGh function to be injected');
  }
  const args = ['search', 'repos', query, ...extraArgs, '--json', GH_SEARCH_REPOS_FIELDS];
  let stdout;
  try {
    stdout = await execGh(args);
  } catch (err) {
    throw wrapTransportError(err);
  }
  return parseReposOutput(stdout);
}

module.exports = { search, parseReposOutput, isRetryable, GH_SEARCH_REPOS_FIELDS };
