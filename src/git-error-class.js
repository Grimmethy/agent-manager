'use strict';

/**
 * Classify a git stderr string as either 'network' or 'other'.
 *
 * Returns 'network' when the stderr contains any of the known network
 * failure indicators, 'other' otherwise.
 *
 * @param {string} stderr - The git command's stderr output.
 * @returns {'network' | 'other'}
 */
function classifyGitError(stderr) {
  if (
    stderr.includes('Could not resolve host') ||
    stderr.includes('Connection timed out') ||
    stderr.includes('Connection refused') ||
    stderr.includes('Temporary failure in name resolution')
  ) {
    return 'network';
  }
  return 'other';
}

module.exports = { classifyGitError };
