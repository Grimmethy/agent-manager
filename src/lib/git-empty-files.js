'use strict';

// git-empty-files.js -- move aside the EMPTY (0-byte) ref and loose-object files a crash leaves in a clone, so the next fetch can work again.
//
// Why: after the 2026-12-07 power cut the core repo had a 0-byte loose ref (.git/refs/remotes/origin/agent/decompose-...) hiding a valid packed-refs entry, and 1613
// 0-byte loose object files. `git fetch` then failed with "bad object ..." / "did not send all necessary objects" / "object file ... is empty", so review's executed
// verification could not create its scratch worktree and every review came back inconclusive until a person moved the files away by hand.
//
// Safety: an empty file under .git/refs or .git/objects/<2 hex>/ holds nothing -- git writes refs through a .lock and objects through a temp file, then renames, so a
// live git never leaves one there. The files are still MOVED (never deleted) into a dated folder, .git/empty-file-quarantine/<YYYY-MM-DD>/, keeping their path under
// .git, and every move is appended to moved.log in that folder. *.lock files are not touched here (src/lib/git-lock-utils.js handles stale locks).
// Cost: the scan reads the refs tree and the loose-object folders, so it runs only after git has reported one of the errors in EMPTY_FILE_ERROR_RE, never per tick.

const fs = require('fs');
const path = require('path');

const EMPTY_FILE_ERROR_RE = /object file \S+ is empty|bad object|did not send all necessary objects|unable to resolve reference|loose object \S+ .*is corrupt/i;
const QUARANTINE_DIRNAME = 'empty-file-quarantine';

// The text git printed for a failed execFileSync call: message plus stderr/stdout when present.
function errorText(err) {
  if (!err) return '';
  return [err.message, err.stderr, err.stdout].filter(Boolean).map(String).join('\n');
}

function isEmptyFileError(err) { return EMPTY_FILE_ERROR_RE.test(errorText(err)); }

// Paths (relative to the .git dir) of every 0-byte file under refs/ (not *.lock) and objects/<2 hex>/.
function findEmptyGitFiles(gitDir) {
  const found = [];
  const isEmptyFile = (full) => { try { const st = fs.statSync(full); return st.isFile() && st.size === 0; } catch { return false; } };
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (!e.name.endsWith('.lock') && isEmptyFile(full)) found.push(path.relative(gitDir, full));
    }
  };
  walk(path.join(gitDir, 'refs'));
  let objDirs = [];
  try { objDirs = fs.readdirSync(path.join(gitDir, 'objects')).filter((n) => /^[0-9a-f]{2}$/.test(n)); } catch { /* no objects dir */ }
  for (const d of objDirs) {
    let names = [];
    try { names = fs.readdirSync(path.join(gitDir, 'objects', d)); } catch { continue; }
    for (const n of names) {
      const full = path.join(gitDir, 'objects', d, n);
      if (isEmptyFile(full)) found.push(path.relative(gitDir, full));
    }
  }
  return found;
}

/**
 * Move every empty ref / loose-object file of `repoRoot` into .git/empty-file-quarantine/<date>/. Never throws, never deletes.
 * @returns {{moved: {from: string, to: string}[], failed: {path: string, reason: string}[], quarantineDir: string|null}}
 */
function healEmptyGitFiles(repoRoot, { now = () => new Date(), log = (line) => console.error(line) } = {}) {
  const out = { moved: [], failed: [], quarantineDir: null };
  const gitDir = path.join(repoRoot, '.git');
  try { if (!fs.statSync(gitDir).isDirectory()) return out; } catch { return out; }
  const empties = findEmptyGitFiles(gitDir);
  if (!empties.length) return out;
  const stamp = now().toISOString();
  const qDir = path.join(gitDir, QUARANTINE_DIRNAME, stamp.slice(0, 10));
  out.quarantineDir = qDir;
  for (const rel of empties) {
    let dest = path.join(qDir, rel);
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (fs.existsSync(dest)) dest = `${dest}.${Date.now()}`;
      fs.renameSync(path.join(gitDir, rel), dest);
      out.moved.push({ from: rel, to: dest });
    } catch (e) { out.failed.push({ path: rel, reason: e.message }); }
  }
  if (out.moved.length) {
    try { fs.appendFileSync(path.join(qDir, 'moved.log'), out.moved.map((m) => JSON.stringify({ at: stamp, from: m.from, to: m.to })).join('\n') + '\n'); } catch { /* the stderr line below still records it */ }
    log(`[git-empty-files] moved ${out.moved.length} empty git file(s) aside in ${repoRoot} to ${qDir}: ${out.moved.slice(0, 5).map((m) => m.from).join(', ')}${out.moved.length > 5 ? ', ...' : ''}`);
  }
  if (out.failed.length) log(`[git-empty-files] could not move ${out.failed.length} empty git file(s) in ${repoRoot}: ${out.failed.slice(0, 3).map((f) => `${f.path} (${f.reason})`).join('; ')}`);
  return out;
}

// Heal only when `err` is one of the empty-file errors; otherwise does nothing (no scan).
function healAfterGitError(repoRoot, err, opts) {
  if (!isEmptyFileError(err)) return { moved: [], failed: [], quarantineDir: null };
  return healEmptyGitFiles(repoRoot, opts);
}

// One short phrase naming what was moved, for a failure reason.
function describeHeal(heal) {
  if (!heal || !heal.moved.length) return '';
  const names = heal.moved.slice(0, 3).map((m) => m.from).join(', ');
  return `moved ${heal.moved.length} empty git file(s) aside to ${heal.quarantineDir} (${names}${heal.moved.length > 3 ? ', ...' : ''})`;
}

module.exports = { EMPTY_FILE_ERROR_RE, QUARANTINE_DIRNAME, isEmptyFileError, findEmptyGitFiles, healEmptyGitFiles, healAfterGitError, describeHeal };
