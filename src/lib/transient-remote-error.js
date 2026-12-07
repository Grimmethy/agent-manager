'use strict';

// A remote that cannot be reached (DNS failure, refused or timed-out connection, no route)
// is an environmental, retryable condition, not a defect in the task being applied.
// Only the signatures below are treated as network failures. Auth errors (HTTP 403),
// missing refs and merge conflicts are deliberately NOT matched, so they keep blocking.
const NETWORK_SIGNATURES = [
  'Could not resolve host',
  'Temporary failure in name resolution',
  'Failed to connect to',
  'Network is unreachable',
  'Connection timed out',
];

class TransientRemoteError extends Error {
  constructor(message, { host, gitError, taskIds } = {}) {
    super(message);
    this.name = 'TransientRemoteError';
    this.transient = true;
    this.host = host || null;
    this.gitError = gitError || null;
    this.taskIds = Array.isArray(taskIds) ? taskIds : [];
  }
}

function isNetworkSignature(text) {
  const s = String(text == null ? '' : text);
  return NETWORK_SIGNATURES.some((sig) => s.includes(sig));
}

// Pulls the host out of a git error such as
//   "fatal: unable to access 'https://github.com/x/y/': ..."
//   "ssh: Could not resolve host: github.com"
function hostFromGitError(text) {
  const s = String(text == null ? '' : text);
  const dnsMatch = s.match(/Could not resolve host:\s*([^\s,'"]+)/);
  if (dnsMatch) return dnsMatch[1];
  const urlMatch = s.match(/https?:\/\/([^/\s'"]+)/);
  if (urlMatch) return urlMatch[1].replace(/^[^@]*@/, '');
  return null;
}

module.exports = { TransientRemoteError, isNetworkSignature, hostFromGitError, NETWORK_SIGNATURES };
