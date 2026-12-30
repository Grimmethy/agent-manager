'use strict';

/**
 * Return the set of repo-relative paths that a unified diff creates.
 * A file counts as added when its 'diff --git' section contains a
 * 'new file mode' line or a '--- /dev/null' line before the first hunk.
 */
function addedPaths(patchText) {
  const result = new Set();
  if (typeof patchText !== 'string' || patchText === '') return result;
  const sections = patchText.split(/^(?=diff --git )/m);
  for (const section of sections) {
    const header = section.match(/^diff --git a\/(\S+) b\/(\S+)/);
    if (!header) continue;
    const firstHunk = section.search(/^@@/m);
    const preamble = firstHunk === -1 ? section : section.slice(0, firstHunk);
    if (/^new file mode /m.test(preamble) || /^--- \/dev\/null$/m.test(preamble)) {
      result.add(header[2]);
    }
  }
  return result;
}

module.exports = { addedPaths };
