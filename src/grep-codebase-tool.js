'use strict';

// Read-only, dependency-free codebase search for a plan pass to call as a tool (see
// local-tool-client.js). Same style/pattern as a hand-rolled synchronous directory walk:
// no npm packages, hard match cap. repoRoot and the allowed search dirs come from
// config.js (AGENT_MANAGER_REPO_ROOT / AGENT_MANAGER_GREP_DIRS), not hardcoded.

const fs = require('fs');
const path = require('path');
const { getConfig } = require('./config.js');
const { lineMatches } = require('./text-match.js');
const { isArchivedDirName } = require('./lib/archived-dirs.js');

// Was JS/TS-only, silently excluding every file in whichever of AGENT_MANAGER_GREP_DIRS
// happened to hold Python/shell/docs content -- for this project's own real config
// (AGENT_MANAGER_GREP_DIRS=src,python,scripts,docs), that meant python/ and scripts/ were
// entirely unsearchable and every query against them returned 0 hits no matter how good
// the query was. Confirmed live 2026-08-19: 25/27 blocked arch_import tasks had a
// 0-hits/0-files harness-search result. Extended to match this project's own real file
// types rather than assuming every consumer repo is JS/TS.
// Infra/config formats added 2026-09-19: the list was code + markdown only, so a project whose
// deployment lives in docker-compose.yml / Dockerfile / nginx.conf / .env.*.example was
// invisible to grounding -- PF-Client-Portal's `backend-storage` volume (in docker-compose.yml)
// "did not appear in this repo", and a task's premise was declared false. Deliberately NOT
// .json/.html/.css: data and markup files are large-and-noisy and would eat the match budget.
const MATCH_EXTENSIONS = ['.js', '.jsx', '.ts', '.tsx', '.rs', '.py', '.sh', '.ps1', '.md', '.yml', '.yaml', '.toml', '.conf', '.example', '.sql'];
const MATCH_BASENAMES = ['Dockerfile', 'Makefile'];
const MAX_MATCHES = 20;
// With context lines each hit is several lines, so fewer of them before the payload gets
// unwieldy.
const MAX_MATCHES_WITH_CONTEXT = 12;
const MAX_CONTEXT_LINES = 5;

// A model-supplied `dir` for the PRIMARY repo used to require an exact string match against
// grepAllowedDirs (src, python, ...) -- anything else (`python/dashboard`, `.`, `src/`)
// silently returned [], indistinguishable from "no matches", and the prompt never listed
// the valid names. Resolve it leniently instead: exact dir, a subpath of an allowed dir, an
// allowed dir that is itself under the requested dir, or "."/"" meaning "all of them".
// Returns { roots: [absolute paths] } or { error }.
function resolvePrimaryDirs(repoRoot, allowedDirs, dir) {
  const raw = String(dir == null ? '' : dir).trim();
  if (path.isAbsolute(raw) || /^[\\/]/.test(raw) || /^[A-Za-z]:/.test(raw)) {
    return { error: `dir '${dir}' must be a relative path inside the repo, not an absolute path.` };
  }
  if (raw.split(/[\\/]/).includes('..')) {
    return { error: `dir '${dir}' may not contain '..' segments -- use a path inside the repo.` };
  }
  const norm = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (norm === '' || norm === '.') {
    return { roots: allowedDirs.map((d) => path.join(repoRoot, d)) };
  }
  // grepAllowedDirs === ['.'] means the whole repo is searchable, so any relative subfolder
  // (e.g. "web") resolves under the repo root. The absolute and '..' checks above still
  // apply; this containment check is a second guard against escaping the root.
  if (allowedDirs.length === 1 && allowedDirs[0] === '.') {
    const candidate = path.resolve(repoRoot, norm);
    const rel = path.relative(path.resolve(repoRoot), candidate);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      return { error: `dir '${dir}' resolves outside the repo.` };
    }
    return { roots: [candidate] };
  }
  if (allowedDirs.includes(norm)) return { roots: [path.join(repoRoot, norm)] };
  // requested dir is inside an allowed dir, e.g. "python/dashboard" under "python"
  const matchDir = allowedDirs.find((d) => norm === d || norm.startsWith(`${d}/`));
  if (matchDir !== undefined) {
    const candidate = path.resolve(repoRoot, norm);
    const allowedRoot = path.resolve(repoRoot, matchDir);
    const rel = path.relative(allowedRoot, candidate);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      return { error: `dir '${dir}' resolves outside the allowed dir '${matchDir}'.` };
    }
    return { roots: [candidate] };
  }
  // an allowed dir is inside the requested dir, e.g. dir="." handled above, or a parent
  const containedAllowed = allowedDirs.filter((d) => d.startsWith(`${norm}/`));
  if (containedAllowed.length) return { roots: containedAllowed.map((d) => path.join(repoRoot, d)) };
  return { error: `unknown dir '${dir}'. Searchable dirs: ${allowedDirs.join(', ')}. Pass one of those, a subpath of one (e.g. "${allowedDirs[0]}/sub"), or "." for all of them.` };
}

// Both call sites' own plan prompts explicitly invite "a few-word phrase" as a valid
// query (see archImportPlanPrompt/projectSearchPlanPrompt in prompts.js), but a full
// English phrase like "draft create review gate" almost never appears as a literal
// substring in real code -- an exact-substring-only match was silently guaranteed to
// return 0 hits for exactly the query shape the prompt asks for (same 2026-08-19 finding
// as the extension gap above: this is why single-token queries worked but multi-word ones
// never did). `lineMatches` itself now lives in text-match.js (2026-09-07) so
// local-tool-client.js's search_tasks tool can reuse the identical matcher instead of a
// second, possibly-inconsistent implementation.

// `root` (2026-08-31, system-wide Chat panel): an explicit absolute repo root to search
// instead of config.js's single repoRoot. When a caller passes it AND it isn't the
// configured repoRoot, the AGENT_MANAGER_GREP_DIRS allowlist is skipped -- that list is
// this project's own source layout and means nothing for a sibling plugin/project repo
// that has no per-repo grep-dirs config -- and an omitted / "." dir walks the whole root.
// Every existing caller (arch-import-fetch.js, the pipeline's read-only tool loop) passes
// no `root` and hits the unchanged path below.
// Directories never worth grepping: dependency trees, VCS metadata, the pipeline's own queue,
// and build output / caches. A whole-repo walk (a project with no grep-dirs allowlist, or an
// alternate root) used to descend into .venv/site-packages and build bundles (2026-09-19,
// PF-Client-Portal: plan grounding cited hits from a .venv), burning the match budget on noise.
const GREP_SKIP_DIRS = new Set([
  'node_modules', '.git', 'queue',
  '.venv', 'venv', '__pycache__', 'dist', 'build', 'coverage', '.next', '.agent-manager-cache', 'graphify-out', 'target',
]);

function grepCodebase({ query, dir, root, contextLines }) {
  const { repoRoot, grepAllowedDirs } = getConfig();
  if (!query) return [];

  const altRoot = root && path.resolve(root) !== path.resolve(repoRoot) ? path.resolve(root) : null;
  const base = altRoot || repoRoot;

  let searchRoots;
  if (altRoot) {
    searchRoots = [!dir || dir === '.' ? altRoot : path.join(altRoot, dir)];
  } else {
    const resolved = resolvePrimaryDirs(repoRoot, grepAllowedDirs, dir);
    if (resolved.error) return { error: resolved.error };
    searchRoots = resolved.roots;
  }

  // Every search root must really lie inside the repo: `dir` is the model's own text.
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const realBase = real(base);
  // A folder that is not there holds nothing and is skipped below, as before; refusing it would fail every search of a repo reached through a link.
  if (searchRoots.filter((sr) => fs.existsSync(sr)).some((sr) => { const r = real(sr); return r !== realBase && !r.startsWith(realBase + path.sep); })) {
    return { error: `dir '${dir}' resolves outside the repo.` };
  }

  const ctx = Math.max(0, Math.min(MAX_CONTEXT_LINES, Number(contextLines) || 0));
  const maxMatches = ctx > 0 ? MAX_MATCHES_WITH_CONTEXT : MAX_MATCHES;
  const hits = [];

  // Scan one file's lines for the query. `force` bypasses the extension allowlist -- used
  // when the caller (or the model) named a specific file, so e.g. an index.html or a
  // .yaml the model explicitly points at is still searched.
  function grepOneFile(fullPath, force) {
    if (!force && !MATCH_EXTENSIONS.includes(path.extname(fullPath)) && !MATCH_BASENAMES.includes(path.basename(fullPath))) return;
    let text;
    try {
      text = fs.readFileSync(fullPath, 'utf8');
    } catch {
      return;
    }
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (hits.length >= maxMatches) return;
      if (!lineMatches(lines[i], query)) continue;
      const hit = {
        file: path.relative(base, fullPath).replace(/\\/g, '/'),
        line: i + 1,
        text: lines[i].trim(),
        // Which root `file` is relative to -- lets a multi-root caller round-trip a hit
        // into read_file with an absolute path. Only set for an alternate root so
        // existing single-root callers see a byte-identical shape.
        ...(altRoot ? { root: altRoot } : {}),
      };
      if (ctx > 0) {
        hit.before = lines.slice(Math.max(0, i - ctx), i);
        hit.after = lines.slice(i + 1, i + 1 + ctx);
      }
      hits.push(hit);
    }
  }

  function walk(current) {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (err) {
      console.warn(`grep-codebase: skipped ${current}: ${err.message}`);
      return;
    }
    for (const entry of entries) {
      if (hits.length >= maxMatches) return;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (GREP_SKIP_DIRS.has(entry.name) || isArchivedDirName(entry.name)) continue;
        walk(fullPath);
      } else if (entry.isFile()) {
        grepOneFile(fullPath, false);
      }
    }
  }

  for (const sr of searchRoots) {
    if (hits.length >= maxMatches) break;
    // A search root can be a FILE, not a directory -- resolvePrimaryDirs happily returns
    // "src/task-sources.js" for a model that passed a file as `dir` (it starts with an
    // allowed dir). Grep it directly instead of readdirSync'ing it into an ENOTDIR skip.
    let stat;
    try {
      stat = fs.statSync(sr);
    } catch (err) {
      console.warn(`grep-codebase: skipped ${sr}: ${err.message}`);
      continue;
    }
    if (stat.isFile()) grepOneFile(sr, true);
    else walk(sr);
  }
  return hits;
}

module.exports = { grepCodebase, resolvePrimaryDirs };
