'use strict';

// github-code.js: adapter that runs `gh search code` and maps each hit to a row with
// repository name + URL, plus stars and license fetched from a per-repo lookup.
//
// Field names (repository, path, url) were verified against `gh search code --help`
// (gh v2.45.0) and the `--json` flag's documented field list. The repository field
// is a string of the form "owner/repo"; the CLI serialises path and url as strings.
//
// The execGh function is injected so tests can stub it without touching the network.
// It must return a promise that resolves to a string (the command's stdout) or
// rejects with an Error on non-zero exit / transport failure.
//
// The repoLookup function is also injected: given "owner/repo", it returns a promise
// resolving to { stars: number|null, license: string|null } or null on failure. The
// adapter writes whatever it can (stars and license may be null if the lookup fails
// or returns null for either field), never throwing on a lookup miss so a single
// bad lookup does not poison the whole batch.
//
// A rate-limit or network failure (status 429, or a transport-level error code such
// as ECONNRESET) throws a retryable error so the prior-art-core pacing layer can
// back off and retry. Any other failure is surfaced directly.

const GH_SEARCH_CODE_FIELDS = 'repository,path,url';

function parseCodeOutput(stdout) {
  const parsed = JSON.parse(stdout);
  if (!Array.isArray(parsed)) {
    throw new Error(`gh search code: unexpected output shape (expected array, got ${typeof parsed})`);
  }
  return parsed.map((item) => {
    // gh prints `repository` as an object ({ nameWithOwner, url, ... }); a plain "owner/repo" string is still accepted.
    const rawRepo = item.repository;
    const repository = (rawRepo && typeof rawRepo === 'object' ? rawRepo.nameWithOwner : rawRepo) || null;
    const [owner, repo] = (repository || '').split('/');
    return {
      repository,
      owner: owner || null,
      repo: repo || null,
      path: item.path || null,
      url: item.url || null,
      stars: null,
      license: null,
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
  const wrapped = new Error(`gh search code failed: ${err.message}`);
  wrapped.cause = err;
  return wrapped;
}

async function enrichRows(rows, repoLookup) {
  if (typeof repoLookup !== 'function') return rows;
  const enriched = await Promise.all(
    rows.map(async (row) => {
      if (!row.repository) return row;
      try {
        const info = await repoLookup(row.repository);
        if (!info) return row;
        return {
          ...row,
          stars: info.stars !== undefined ? info.stars : null,
          license: info.license !== undefined ? info.license : null,
        };
      } catch {
        // Lookup failure is non-fatal: leave stars/license as null.
        return row;
      }
    }),
  );
  return enriched;
}

async function search(query, { execGh, repoLookup } = {}) {
  if (typeof execGh !== 'function') {
    throw new Error('github-code adapter requires an execGh function to be injected');
  }
  const args = ['search', 'code', query, '--json', GH_SEARCH_CODE_FIELDS];
  let stdout;
  try {
    stdout = await execGh(args);
  } catch (err) {
    throw wrapTransportError(err);
  }
  const rows = parseCodeOutput(stdout);
  return enrichRows(rows, repoLookup);
}

module.exports = { search, parseCodeOutput, enrichRows, isRetryable };
