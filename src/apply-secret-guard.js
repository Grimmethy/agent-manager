'use strict';

// Literal-credential guard for task payloads (HUB1227). Pure and synchronous: no I/O
// except the CLI entry, which reads the one payload file it is given. Matched values are
// never returned or printed -- only the pattern name and the field path.

const fs = require('fs');

const PLACEHOLDER = '[REDACTED]';

const PATTERNS = [
  { name: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi },
  { name: 'password-assignment', re: /(?<![A-Za-z0-9])password\s*[=:]\s*("[^"]*"|'[^']*'|\S+)/gi },
];

function hasHit(pattern, text) {
  for (const m of text.matchAll(pattern.re)) {
    if (pattern.name === 'password-assignment') {
      const value = m[1].replace(/^["']|["']$/g, '');
      if (value === PLACEHOLDER) continue;
    }
    return true;
  }
  return false;
}

function walk(node, path, out) {
  if (typeof node === 'string') {
    for (const pattern of PATTERNS) {
      if (hasHit(pattern, node)) out.push({ pattern: pattern.name, path: path || '(root)' });
    }
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((value, i) => walk(value, `${path}[${i}]`, out));
    return;
  }
  if (node && typeof node === 'object') {
    for (const key of Object.keys(node)) {
      walk(node[key], path ? `${path}.${key}` : key, out);
    }
  }
}

function findLiteralSecrets(payload) {
  const out = [];
  walk(payload, '', out);
  return out;
}

module.exports = { findLiteralSecrets };

if (require.main === module) {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: node src/apply-secret-guard.js <payloadFile>');
    process.exitCode = 2;
  } else {
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      // Deliberately generic: a parse error message can echo part of the file content.
      console.error(`apply-secret-guard: could not read or parse ${file}`);
      process.exitCode = 2;
    }
    if (payload !== undefined) {
      const hits = findLiteralSecrets(payload);
      for (const hit of hits) console.error(`pattern=${hit.pattern} path=${hit.path}`);
      process.exitCode = hits.length ? 1 : 0;
    }
  }
}
