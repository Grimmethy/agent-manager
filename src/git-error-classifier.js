'use strict';

// Classifies git clone/fetch stderr into a failure kind.
// Pure function: no I/O, timers, or imports.

const RULES = [
  { kind: 'network-dns', phrases: [
    'could not resolve host',
    'temporary failure in name resolution',
    'name or service not known',
    'nodename nor servname provided',
  ] },
  { kind: 'network-unreachable', phrases: [
    'network is unreachable',
    'connection timed out',
    'operation timed out',
    'connection refused',
    'connection reset',
    'failed to connect',
    'could not connect',
  ] },
  { kind: 'auth', phrases: [
    'authentication failed',
    'permission denied',
    'could not read username',
    'could not read password',
    'invalid username or password',
    'http 401',
    'http 403',
  ] },
  { kind: 'not-found', phrases: [
    'not a git repository',
    'does not appear to be a git repository',
    'no such file or directory',
    'does not exist',
    'repository not found',
  ] },
];

function classifyGitError(stderr, exitCode) {
  const text = (stderr === null || stderr === undefined ? '' : String(stderr)).toLowerCase();
  if (exitCode === 0) {
    return { kind: 'other', message: 'git exited 0; nothing to classify' };
  }
  for (const rule of RULES) {
    const hit = rule.phrases.find((p) => text.includes(p));
    if (hit) {
      return { kind: rule.kind, message: `git exited ${exitCode}: ${hit}` };
    }
  }
  return { kind: 'other', message: `git exited ${exitCode}: unclassified failure` };
}

module.exports = { classifyGitError };
