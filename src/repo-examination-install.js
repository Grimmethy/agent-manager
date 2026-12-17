'use strict';

// repo-examination-install.js: installs a GitHub repo's released version into a
// per-repo scratch root, with every tool cache and home path kept inside that root,
// and reports any telemetry hits in the installed package.
//
// This is a library module. It has no production caller in this piece; the caller
// is the repo-examination flow from a sibling piece (HUB1282).
//
// Principles:
// P-1: The only trigger is a caller invoking installInScratch. No timer, no poll.
// P-2: JavaScript, matching the rest of src/.
// P-3: Invalid input throws an Error, not a silent failure.
// P-4: Failure states are returned as status values; the caller decides the response.
// P-5: No status file, no history event. The returned object is the only output.
// P-6: Telemetry hits are reported; they never change the install status.
// P-7: Tests stub every external call (size probe, installer, grep). No network.
// P-8: The scratch root comes from the caller's config, never a hard-coded machine path.

const path = require('path');

const NAME_RE = /^[A-Za-z0-9._-]+$/;
const MAX_BYTES = 500 * 1024 * 1024;
const TELEMETRY_PATTERNS = ['sentry', 'posthog', 'telemetry'];

/**
 * Install a repo's released version into <root>/<repo>, with TMPDIR, PIP_CACHE_DIR,
 * XDG_STATE_HOME and HOME all redirected under that directory.
 *
 * @param {object} options
 * @param {string} options.repo - Repo slug (letters, digits, '.', '_', '-').
 * @param {string} options.version - Released version to install.
 * @param {string} options.root - Scratch root from the caller's config (absolute path).
 * @param {object} [options.env=process.env] - Base environment; copied, never mutated.
 * @param {function} options.probeSize - (version) => bytes|null. null means unknown.
 * @param {function} options.runInstall - ({version, env, cwd, maxBytes}) => {installDir, bytes?}.
 *   Must throw an Error with code 'OVER_LIMIT' if it stops because maxBytes was passed.
 * @param {function} options.grepPackage - (installDir, patterns) => string[] of hit lines.
 * @returns {{ status: 'installed'|'needs-owner'|'error', repo: string, bytes: number|null,
 *   telemetryHits: string[]|null, env: object, reason?: string, error?: string }}
 * @throws {Error} if repo, version or root is missing or malformed.
 */
function installInScratch(options) {
  const o = options || {};
  const { repo, version, root } = o;
  if (typeof repo !== 'string' || !NAME_RE.test(repo)) {
    throw new Error(`Invalid repo: ${JSON.stringify(repo)}`);
  }
  if (typeof version !== 'string' || version === '') {
    throw new Error('version must be a non-empty string');
  }
  if (typeof root !== 'string' || !path.isAbsolute(root)) {
    throw new Error('root must be an absolute path');
  }
  if (typeof o.probeSize !== 'function' || typeof o.runInstall !== 'function' || typeof o.grepPackage !== 'function') {
    throw new Error('probeSize, runInstall and grepPackage must be functions');
  }

  const base = path.join(root, repo);
  const env = {
    ...(o.env || process.env),
    TMPDIR: path.join(base, 'tmp'),
    PIP_CACHE_DIR: path.join(base, 'pip-cache'),
    XDG_STATE_HOME: path.join(base, 'state'),
    HOME: path.join(base, 'home'),
  };

  const knownBytes = o.probeSize(version);
  if (knownBytes != null && knownBytes > MAX_BYTES) {
    return { status: 'needs-owner', repo, bytes: knownBytes, telemetryHits: null, env, reason: 'download-over-500MB' };
  }

  let installed;
  try {
    installed = o.runInstall({ version, env, cwd: base, maxBytes: knownBytes == null ? MAX_BYTES : undefined });
  } catch (err) {
    if (err && err.code === 'OVER_LIMIT') {
      return { status: 'needs-owner', repo, bytes: null, telemetryHits: null, env, reason: 'download-over-500MB' };
    }
    return { status: 'error', repo, bytes: null, telemetryHits: null, env, error: String(err && err.message || err) };
  }

  const bytes = installed && typeof installed.bytes === 'number' ? installed.bytes : knownBytes;

  let telemetryHits;
  let error;
  try {
    telemetryHits = o.grepPackage(installed && installed.installDir, TELEMETRY_PATTERNS);
  } catch (err) {
    telemetryHits = null;
    error = `telemetry grep failed: ${String(err && err.message || err)}`;
  }

  const result = { status: 'installed', repo, bytes, telemetryHits, env };
  if (error) result.error = error;
  return result;
}

module.exports = { installInScratch, MAX_BYTES, TELEMETRY_PATTERNS };
