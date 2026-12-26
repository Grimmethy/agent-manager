import path from 'node:path';
import fs from 'node:fs';

/**
 * Canonicalize a filesystem path for use as a key in Maps, Sets, or object keys.
 * 
 * This function ensures that semantically equivalent paths (e.g., with trailing
 * slashes, backslashes, `.` or `..` segments, or pointing through symlinks)
 * produce the same canonical representation.
 *
 * The canonical form is:
 * 1. Forward slashes only (backslashes converted)
 * 2. `.` and `..` segments resolved via `path.resolve`
 * 3. Trailing separators stripped (except for root `/`)
 * 4. Symlinks resolved via `fs.realpathSync.native` (falls back to resolved path if not exists)
 * 5. Lowercased on case-insensitive filesystems (macOS/Windows), kept as-is on Linux
 *
 * @param {string} p - The path to canonicalize
 * @returns {string} The canonical path string
 */
export function canonicalPath(p) {
  if (typeof p !== 'string' || p.length === 0) {
    throw new TypeError('canonicalPath requires a non-empty string');
  }

  // Step 1: Convert backslashes to forward slashes
  let normalized = p.replace(/\\/g, '/');

  // Step 2: Resolve `.` and `..` segments
  normalized = path.resolve(normalized);

  // Step 3: Strip trailing separators (except for root)
  // path.resolve already strips trailing separators in most cases, but be explicit
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.replace(/\/+$/, '');
  }

  // Step 4: Resolve symlinks
  try {
    const resolved = fs.realpathSync.native(normalized);
    normalized = resolved;
  } catch (err) {
    // If the path doesn't exist or can't be resolved, use the resolved string
    // This handles the case where the path is a key for a cache entry that
    // hasn't been created yet
  }

  // Step 5: Lowercase on case-insensitive filesystems
  // Detect case-insensitive by checking if the current platform is Windows or macOS
  // For Linux, we keep case as-is (case-sensitive)
  if (process.platform === 'win32' || process.platform === 'darwin') {
    normalized = normalized.toLowerCase();
  }

  return normalized;
}

/**
 * Check if a path is case-insensitive on the current platform
 * @returns {boolean}
 */
export function isCaseInsensitive() {
  return process.platform === 'win32' || process.platform === 'darwin';
}

/**
 * Get the canonical form of a path, suitable for use as a cache key
 * @param {string} p - The path to canonicalize
 * @returns {string}
 */
export function canonicalKey(p) {
  return canonicalPath(p);
}
