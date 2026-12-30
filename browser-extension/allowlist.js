'use strict';

// Pure URL allowlist matcher. No network, filesystem or timer use.
//
// A pattern is an origin such as "https://example.com". A pattern ending in
// "/*" (for example "https://example.com/*") matches any path on that origin.
// A pattern without "/*" matches only the exact origin and path.
// Scheme, hostname and port are compared exactly; URL normalises default ports.

function parsePattern(pattern) {
  if (typeof pattern !== 'string') return null;
  let base = pattern;
  let pathWildcard = false;
  if (base.endsWith('/*')) {
    pathWildcard = true;
    base = base.slice(0, -2);
  }
  let parsed;
  try {
    parsed = new URL(base);
  } catch (_err) {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  return {
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    port: parsed.port,
    pathname: parsed.pathname,
    pathWildcard,
  };
}

function isUrlAllowed(url, allowlist) {
  if (typeof url !== 'string' || !Array.isArray(allowlist)) return false;

  let parsed;
  try {
    parsed = new URL(url);
  } catch (_err) {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;

  for (const pattern of allowlist) {
    const pat = parsePattern(pattern);
    if (!pat) continue;
    if (parsed.protocol !== pat.protocol) continue;
    if (parsed.hostname !== pat.hostname) continue;
    if (parsed.port !== pat.port) continue;
    if (pat.pathWildcard) return true;
    if (parsed.pathname === pat.pathname) return true;
  }
  return false;
}

module.exports = { isUrlAllowed };
