// Pure function: given a `git ls-files` path array, compute the dominant
// source extension per top-level folder, the set of tracked paths, the
// language profile (extensions + source folders), and the files named by
// the parent task.
//
// No I/O, no fs/child_process imports — stays pure so callers can unit-test
// it against synthetic fixtures without touching the filesystem.

function buildRepoProfile(paths, { parentNamedFiles = [] } = {}) {
  if (!Array.isArray(paths)) {
    throw new TypeError('buildRepoProfile expects an array of paths');
  }

  const trackedPaths = [...paths];

  // Per-folder: count extensions, pick the one with the highest count.
  // Ties go to the lexicographically smallest extension (deterministic).
  const folderExtCounts = new Map(); // folder -> Map<ext, count>
  // Global extension counts across all folders.
  const globalExtCounts = new Map(); // ext -> count

  for (const p of trackedPaths) {
    const slashIdx = p.indexOf('/');
    const folder = slashIdx === -1 ? '.' : p.slice(0, slashIdx);
    const rest = slashIdx === -1 ? p : p.slice(slashIdx + 1);
    const dotIdx = rest.lastIndexOf('.');
    const ext = dotIdx === -1 ? '' : rest.slice(dotIdx + 1);
    let inner = folderExtCounts.get(folder);
    if (!inner) {
      inner = new Map();
      folderExtCounts.set(folder, inner);
    }
    inner.set(ext, (inner.get(ext) ?? 0) + 1);
    globalExtCounts.set(ext, (globalExtCounts.get(ext) ?? 0) + 1);
  }

  const dominantExtByFolder = new Map();
  for (const [folder, counts] of folderExtCounts) {
    let bestExt = '';
    let bestCount = 0;
    // Sort keys for deterministic tie-break (lexicographically smallest wins).
    const sorted = [...counts.entries()].sort((a, b) => {
      if (a[1] !== b[1]) return b[1] - a[1]; // descending count
      return a[0].localeCompare(b[0]);       // ascending ext name
    });
    if (sorted.length > 0) {
      bestExt = sorted[0][0];
      bestCount = sorted[0][1];
    }
    dominantExtByFolder.set(folder, bestExt);
  }

  // Language profile: the set of non-empty extensions found in the repo,
  // and the directories that contain files with the dominant extension
  // (i.e. "source folders").
  const allExts = [...globalExtCounts.keys()].filter((e) => e !== '').sort();
  // Find the dominant extension globally (most files, ties broken lex).
  let dominantExt = '';
  if (allExts.length > 0) {
    const sorted = allExts
      .map((e) => [e, globalExtCounts.get(e)])
      .sort((a, b) => {
        if (a[1] !== b[1]) return b[1] - a[1];
        return a[0].localeCompare(b[0]);
      });
    dominantExt = sorted[0][0];
  }

  // Source folders: unique directory prefixes (relative paths) that contain
  // at least one file with the dominant extension. Excludes root (no slash).
  const sourceFolderSet = new Set();
  for (const p of trackedPaths) {
    const lastSlashIdx = p.lastIndexOf('/');
    if (lastSlashIdx === -1) continue; // skip root-level files
    const dir = p.slice(0, lastSlashIdx);
    const dotIdx = p.lastIndexOf('.');
    const ext = dotIdx === -1 ? '' : p.slice(dotIdx + 1);
    if (ext === dominantExt) {
      sourceFolderSet.add(dir + '/');
    }
  }
  const sourceFolders = [...sourceFolderSet].sort();

  return {
    dominantExtByFolder,
    trackedPaths,
    language: {
      extensions: allExts,
      folders: sourceFolders,
    },
    parentNamedFiles: [...parentNamedFiles],
  };
}

module.exports = { buildRepoProfile };
