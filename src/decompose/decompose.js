// Extract file paths from sub-task descriptions for the filesToCreate field on
// decomposition records. Used by the staleness check to know which files are planned
// for creation, so missing-file findings can be suppressed for them.

// Regex to match file paths in sub-task descriptions. Matches common "create" keywords
// followed by a repository-relative file path (with optional backticks or quotes).
// Rejects absolute paths and paths containing '..' segments.
const CREATE_FILE_RE = /(?:create|add|new file|new module|make|write)\s+(`?|['"]?)([a-zA-Z][a-zA-Z0-9_./-]*\.[a-zA-Z]{1,10})\1/g;

// Regex to match file paths in "Files:" scope lines (e.g. "Files: src/foo.js")
const FILES_SCOPE_RE = /^Files:\s*(.+)$/mi;

// Regex to validate a relative file path (no absolute paths, no '..' segments)
const VALID_RELATIVE_PATH_RE = /^[a-zA-Z][a-zA-Z0-9_./-]*\.[a-zA-Z]{1,10}$/;

function isValidRelativePath(path) {
  if (typeof path !== 'string') return false;
  if (path.startsWith('/') || path.startsWith('\\')) return false;
  if (path.includes('..')) return false;
  return VALID_RELATIVE_PATH_RE.test(path);
}

function extractFilesFromDescription(rawText) {
  const files = new Set();
  const text = String(rawText || '');

  // Extract from "Files:" scope line if present
  const filesMatch = FILES_SCOPE_RE.exec(text);
  if (filesMatch) {
    const scopePaths = filesMatch[1].split(',').map((p) => p.trim()).filter(Boolean);
    for (const p of scopePaths) {
      if (isValidRelativePath(p)) {
        files.add(p);
      }
    }
  }

  // Extract from create/add/new file keywords
  let match;
  CREATE_FILE_RE.lastIndex = 0;
  while ((match = CREATE_FILE_RE.exec(text))) {
    const filePath = match[2];
    if (isValidRelativePath(filePath)) {
      files.add(filePath);
    }
  }

  return [...files];
}

function extractFilesToCreate(subTasks) {
  // Collect files from all sub-tasks, de-duplicated, preserving order
  const files = new Map(); // path -> first index (for stable ordering)

  (Array.isArray(subTasks) ? subTasks : []).forEach((sub, i) => {
    const rawText = sub && (sub.rawText || sub.title || '');
    const extracted = extractFilesFromDescription(rawText);
    for (const path of extracted) {
      if (!files.has(path)) {
        files.set(path, i);
      }
    }
  });

  // Return in order of first appearance
  return [...files.keys()];
}

module.exports = {
  extractFilesToCreate,
  extractFilesFromDescription,
  isValidRelativePath,
  CREATE_FILE_RE,
  FILES_SCOPE_RE,
  VALID_RELATIVE_PATH_RE,
};
