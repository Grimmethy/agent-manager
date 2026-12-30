'use strict';

// Context-is-current: does a diff change cited code without carrying its map row?
//
// The codebase map (docs/agents/codebase-map.md) cites files and symbols. A diff that adds,
// moves or removes a cited file, removes a cited symbol, or adds a new source file must
// carry the matching map row in the same diff. This module answers that question and names
// the exact row to add or change. It is a pure function plus a small command line: it only
// reads (git show, git diff) and never edits the map, never files a task and never touches
// a queue. The merge checker (agent-manager-pipeline-ops) calls the command line.
//
//   node src/context-current.js --base <ref> --head <ref> [--repo <dir>]
//   prints one JSON line {ok, misses:[{kind, file, action, rowText}]}, or {ok:false, reason}
//   exit 0: the check ran (ok says whether the diff is current); exit 2: it could not run.

const { execFileSync } = require('child_process');

const MAP_REL = 'docs/agents/codebase-map.md';
const SOURCE_EXT = /\.(?:js|mjs|cjs|ts|tsx|py|sh|rs)$/;
const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|fixtures)\/|\.test\.[a-z]+$|_test\.[a-z]+$|(?:^|\/)test_[^/]*\.py$/;

function isSourceFile(rel) {
  return SOURCE_EXT.test(rel) && !TEST_PATH.test(rel);
}

// The map's own shorthand (its header): a bare app.py is python/dashboard/app.py and a bare
// *.js name is python/dashboard/static/js/<name>.js. Anything else without a folder is
// not a path the map can be checked against.
function expandShorthand(ref) {
  if (ref.includes('/')) return ref;
  if (ref === 'app.py') return 'python/dashboard/app.py';
  if (/\.js$/.test(ref)) return `python/dashboard/static/js/${ref}`;
  return null;
}

// Every backticked citation in a table row or a bullet of the map: { path, symbol, line }.
function parseMapCitations(mapText) {
  const out = [];
  for (const line of String(mapText || '').split('\n')) {
    if (!/^\s*\|/.test(line) && !/^\s*[-*]\s+`/.test(line)) continue;
    for (const m of line.matchAll(/`([^`]+)`/g)) {
      const raw = m[1].trim();
      const symbolMatch = raw.match(/#([A-Za-z_$][\w$.]*)/);
      let ref = raw.replace(/#.*$/, '').replace(/:\d+(?:-\d+)?$/, '').replace(/^\.\//, '');
      if (!ref || /\s/.test(ref) || !/\.[A-Za-z0-9]{1,5}$/.test(ref)) continue;
      const rel = expandShorthand(ref);
      if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) continue;
      out.push({ path: rel, symbol: symbolMatch ? symbolMatch[1] : null, line });
    }
  }
  return out;
}

function groupByPath(citations) {
  const map = new Map();
  for (const c of citations) {
    if (!map.has(c.path)) map.set(c.path, []);
    map.get(c.path).push(c);
  }
  return map;
}

function titleFromPath(rel) {
  const base = rel.split('/').pop().replace(/\.[^.]+$/, '');
  const words = base.replace(/[-_.]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// The exact row proposed for a new source file: the map's own table style, one citation.
function proposeRow(rel) {
  return `| ${titleFromPath(rel)} | \`${rel}\` | | |`;
}

function rewriteLine(line, from, to) {
  return line.split(from).join(to);
}

/**
 * changes: [{ status: 'A'|'M'|'D'|'R', path, oldPath? }] (what git diff --name-status -M shows)
 * baseMapText / headMapText: the map before and after the diff
 * readHead(path): the file's text after the diff, or null when it is not there
 * Returns { ok, misses: [{ kind, file, action, rowText }] }.
 */
function checkContextCurrent({ changes, baseMapText, headMapText, readHead }) {
  const baseCites = groupByPath(parseMapCitations(baseMapText));
  const headCites = groupByPath(parseMapCitations(headMapText));
  const misses = [];
  for (const ch of changes || []) {
    if (ch.status === 'D') {
      if (baseCites.has(ch.path) && headCites.has(ch.path)) {
        misses.push({ kind: 'removed-file-still-cited', file: ch.path, action: 'remove-or-update-row', rowText: headCites.get(ch.path)[0].line.trim() });
      }
    } else if (ch.status === 'R') {
      if (!baseCites.has(ch.oldPath)) {
        if (isSourceFile(ch.path) && !headCites.has(ch.path)) {
          misses.push({ kind: 'new-file-uncited', file: ch.path, action: 'add-row', rowText: proposeRow(ch.path) });
        }
        continue;
      }
      if (headCites.has(ch.oldPath) || !headCites.has(ch.path)) {
        const source = (headCites.get(ch.oldPath) || baseCites.get(ch.oldPath))[0].line.trim();
        misses.push({ kind: 'moved-file-row-not-updated', file: ch.path, action: 'update-row', rowText: rewriteLine(source, ch.oldPath, ch.path) });
      }
    } else if (ch.status === 'A') {
      if (isSourceFile(ch.path) && !headCites.has(ch.path)) {
        misses.push({ kind: 'new-file-uncited', file: ch.path, action: 'add-row', rowText: proposeRow(ch.path) });
      }
    } else if (ch.status === 'M') {
      for (const c of headCites.get(ch.path) || []) {
        if (!c.symbol) continue;
        const content = readHead(ch.path);
        if (content !== null && !content.includes(c.symbol)) {
          misses.push({ kind: 'cited-symbol-gone', file: ch.path, action: 'update-row', rowText: c.line.trim() });
        }
      }
    }
  }
  return { ok: misses.length === 0, misses };
}

// ---- command line: git is the only input ----

function git(repo, args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

function gitShowOrNull(repo, ref, rel) {
  try {
    return git(repo, ['show', `${ref}:${rel}`]);
  } catch {
    return null;
  }
}

// git diff --name-status -M -z: "S\0path\0" and for renames "R100\0old\0new\0".
function parseNameStatus(out) {
  const parts = out.split('\0');
  const changes = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++];
    if (!status) continue;
    if (status[0] === 'R' || status[0] === 'C') {
      const oldPath = parts[i++];
      const newPath = parts[i++];
      changes.push({ status: status[0] === 'R' ? 'R' : 'A', path: newPath, oldPath });
    } else {
      changes.push({ status: status[0], path: parts[i++] });
    }
  }
  return changes;
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base' || a === '--head' || a === '--repo') opts[a.slice(2)] = argv[++i];
  }
  return opts;
}

// Returns { code, result }. Never throws: a check that cannot run says why and exits 2.
function run({ argv = process.argv.slice(2), cwd = process.cwd() } = {}) {
  const opts = parseArgs(argv);
  if (!opts.base || !opts.head) return { code: 2, result: { ok: false, reason: 'usage: --base <ref> --head <ref> [--repo <dir>]' } };
  const repo = opts.repo || cwd;
  try {
    const headMapText = gitShowOrNull(repo, opts.head, MAP_REL);
    if (headMapText === null) return { code: 2, result: { ok: false, reason: `${MAP_REL} is not readable at ${opts.head}` } };
    const baseMapText = gitShowOrNull(repo, opts.base, MAP_REL) || '';
    const changes = parseNameStatus(git(repo, ['diff', '--name-status', '-M', '-z', `${opts.base}...${opts.head}`]));
    const result = checkContextCurrent({ changes, baseMapText, headMapText, readHead: (rel) => gitShowOrNull(repo, opts.head, rel) });
    return { code: 0, result };
  } catch (e) {
    return { code: 2, result: { ok: false, reason: `git could not answer: ${String(e.stderr || e.message).trim().split('\n')[0]}` } };
  }
}

if (require.main === module) {
  const { code, result } = run();
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(code);
}

module.exports = { MAP_REL, isSourceFile, expandShorthand, parseMapCitations, proposeRow, checkContextCurrent, parseNameStatus, run };
