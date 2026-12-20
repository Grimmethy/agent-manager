'use strict';

// The files of a repo that the wiki index has to cover (every file within three steps of one system index).
//
// The list is what git tracks. A text file gets its own row on an index page; a binary file, a data file or a submodule is
// covered by the row of the folder that holds it. Every tracked path is in the answer: a record that cannot be read fails the
// whole call with the reason, it is never skipped.

const path = require('path');
const { spawnSync } = require('child_process');

// Files of records rather than prose or code: covered by their folder's row, like binary files.
const DATA_FILE = /\.(jsonl|ndjson|csv|tsv)$/i;
const SUBMODULE_MODE = '160000';
// One `git ls-files --stage --eol` record: mode, blob id, stage, what git sees in the index copy, then the path after a tab.
const RECORD = /^(\d{6}) ([0-9a-f]+) \d+\ti\/(\S*)\s+w\/\S*\s+attr\/[^\t]*\t([\s\S]+)$/;

function kindOf(mode, eol, file) {
  if (mode === SUBMODULE_MODE) return 'submodule';
  if (eol === '-text') return 'binary';
  return DATA_FILE.test(file) ? 'data' : 'text';
}

// -> { ok: true, files: [{ path, folder, kind, sha }] } | { ok: false, reason, files: [] }. kind is text, binary, data or submodule.
function listFiles(repoRoot) {
  const fail = (reason) => ({ ok: false, reason, files: [] });
  const done = spawnSync('git', ['-C', repoRoot, 'ls-files', '-z', '--stage', '--eol'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (done.error) return fail(`git cannot list ${repoRoot}: ${done.error.message}`);
  if (done.status !== 0) return fail(`git cannot list ${repoRoot}: ${String(done.stderr).trim().slice(0, 300)}`);
  const files = new Map();
  for (const record of done.stdout.split('\0')) {
    if (!record) continue;
    const m = RECORD.exec(record);
    if (!m) return fail(`git listed a record that cannot be read: ${record.slice(0, 200)}`);
    const [, mode, sha, eol, file] = m;
    const folder = path.posix.dirname(file);
    // A path in a merge conflict is listed once per stage: one row.
    files.set(file, { path: file, folder: folder === '.' ? '' : folder, kind: kindOf(mode, eol, file), sha });
  }
  return { ok: true, files: [...files.values()] };
}

module.exports = { listFiles };
