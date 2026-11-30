'use strict';
// Two narrow exemptions for the deterministic grounded-values gate (src/fact-checker.js checkGroundedValues), which hard-blocks a draft that cites a URL or an
// ALLCAPS_UNDERSCORE name found nowhere in its grounding. Both shapes below are CODE, not cited facts, so no grounding can ever contain them; each one stopped real,
// correct work before any review vote:
//   2026-10-31  gpu-broker B1: an f-string health address with a {port} placeholder on the loopback host, and os.SEEK_END / os.X_OK / stat.S_IXUSR
//   2026-11-29  the Ollama proxy: a JavaScript template literal that builds the upstream address from a parsed URL (the gate reported the literal's opening as a URL)
// Pure functions, no I/O. Nothing here exempts a URL with a real external host or a bare ALLCAPS name: an invented service address and an invented data field are
// still flagged.

// The host part of a matched URL: what follows the scheme, up to the first '/', '?', '#' or the end, without a userinfo part or a port.
function hostOf(url) {
  const m = /^https?:\/\/([^/?#]*)/i.exec(String(url || ''));
  if (!m) return null;
  const authority = m[1].replace(/^[^@]*@/, '');
  if (authority.startsWith('[')) { const end = authority.indexOf(']'); return end === -1 ? authority : authority.slice(0, end + 1); }
  return authority.replace(/:[^:]*$/, '');
}

// A URL whose HOST is a format placeholder is a template the code fills in at run time: `${...}` (JavaScript, shell), `{name}` (Python f-string / str.format),
// `%s` / `%d` (printf style), `$NAME` (shell). The gate's URL pattern stops at a closing brace, so the placeholder usually arrives without it.
// A placeholder only in the PATH of a URL with a real host is not exempt: the host is still a cited fact.
const HOST_PLACEHOLDER_RE = /^(?:\$\{[^}]*\}?|\{[^}]*\}?|%[sd]|\$[A-Za-z_][A-Za-z0-9_]*)/;
function isTemplateHostUrl(url) {
  const m = /^https?:\/\/([^/?#]*)/i.exec(String(url || ''));
  return !!m && HOST_PLACEHOLDER_RE.test(m[1]);
}

// A URL on this machine's own loopback address names no outside service: 127.x.x.x, localhost, [::1], 0.0.0.0. Any other host, private ranges included, is still checked
// (a made-up 10.x or 100.x address has been a real invented value).
const LOOPBACK_HOST_RE = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])$/i;
function isLoopbackUrl(url) {
  const host = hostOf(url);
  return !!host && LOOPBACK_HOST_RE.test(host);
}

function isCodeAddressUrl(url) {
  return isTemplateHostUrl(url) || isLoopbackUrl(url);
}

// ALLCAPS_UNDERSCORE names the draft attributes to a standard-library module, on an ADDED line: `os.SEEK_END`, `stat.S_IXUSR`, `fcntl.LOCK_EX`, Node's
// `fs.constants.O_RDONLY`, or `from os import SEEK_END, X_OK`. The language defines these, so they are in no repo and no task text. A bare name with no module in front
// is not exempt, and neither is a name attributed to anything outside this list.
const STDLIB_MODULES = ['os', 'stat', 'signal', 'socket', 'errno', 'fcntl', 'select', 'resource', 'termios', 'mmap', 'ssl', 'sqlite3', 'zlib', 'tty', 'posix', 'fs', 'crypto', 'constants'];
const MODS = STDLIB_MODULES.join('|');
const ATTRIBUTED_RE = new RegExp(`(?<![\\w.$])(?:${MODS})\\.(?:constants\\.)?([A-Z][A-Z0-9]*_[A-Z0-9_]+)\\b`, 'g');
const FROM_IMPORT_RE = new RegExp(`^\\+\\s*from\\s+(?:${MODS})\\s+import\\s+(.+)$`);
const NAME_RE = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g;
function extractStdlibConstants(text) {
  const out = new Set();
  for (const line of String(text || '').split('\n')) {
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    for (const m of line.matchAll(ATTRIBUTED_RE)) out.add(m[1]);
    const imp = FROM_IMPORT_RE.exec(line);
    if (imp) for (const m of imp[1].matchAll(NAME_RE)) out.add(m[0]);
  }
  return out;
}

module.exports = { hostOf, isTemplateHostUrl, isLoopbackUrl, isCodeAddressUrl, extractStdlibConstants, STDLIB_MODULES };
