'use strict';

// Microsoft Recall Precedent (2024-05): Microsoft Recall's ambient screen-capture
// triggered massive backlash even in a single-user, local (non-SaaS) context. The
// feature captured full-screen snapshots to build a searchable local index, but users
// objected because their screens contained passwords, banking data, confidential files
// -- the privacy violation was about WHAT MIGHT BE ON SCREEN at the moment of capture,
// not about who else could see it. This precedent informs our design: any ambient
// capture or indexing of task context must actively detect and redact sensitive content
// (API keys, tokens, passwords, file contents with secrets) before storage or
// transmission, regardless of whether the system is local-only or multi-tenant.
// The principle: privacy is about the content itself, not the audience.

const SECRET_PATTERNS = [
  // API keys and tokens
  { name: 'Bearer Token', pattern: /Bearer\s+[A-Za-z0-9\-._~+\/]+=*/gi },
  { name: 'API Key', pattern: /(?:api[_-]?key|apikey)\s*[:=]\s*["']?([A-Za-z0-9\-._~+\/]{16,})["']?/gi },
  { name: 'AWS Access Key', pattern: /AKIA[0-9A-Z]{16}/g },
  { name: 'GitHub Token', pattern: /gh[pousr]_[A-Za-z0-9_]{36,}/g },
  { name: 'Generic Secret', pattern: /(?:secret|token|password|passwd|pwd)\s*[:=]\s*["']?([^\s"'`]{8,})["']?/gi },

  // Connection strings
  { name: 'Connection String', pattern: /(?:mongodb|postgres|mysql|redis):\/\/[^\s"'`]+/gi },

  // Private keys
  { name: 'Private Key', pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },

  // Base64-encoded secrets (long enough to be suspicious)
  { name: 'Base64 Secret', pattern: /(?:eyJ|eyJc)/g }, // JWT-like prefix
];

function detectSecrets(text) {
  if (!text || typeof text !== 'string') return [];
  const findings = [];
  for (const { name, pattern } of SECRET_PATTERNS) {
    const regex = new RegExp(pattern.source, pattern.flags);
    let match;
    while ((match = regex.exec(text)) !== null) {
      findings.push({
        type: name,
        index: match.index,
        match: match[0],
      });
    }
  }
  return findings;
}

function redactSecrets(text, replacement = '***REDACTED***') {
  if (!text || typeof text !== 'string') return text;
  let result = text;
  for (const { pattern } of SECRET_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

function hasSecrets(text) {
  return detectSecrets(text).length > 0;
}

module.exports = { detectSecrets, redactSecrets, hasSecrets, SECRET_PATTERNS };
