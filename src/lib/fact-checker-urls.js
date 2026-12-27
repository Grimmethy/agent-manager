'use strict';

// fact-checker-urls.js -- extracted from src/fact-checker.js ([[hub-task-integration]] node-module decompose).

const { extractDomainRoot } = require('./fact-checker-url-utils.js');

function isNamedServiceUrl(url, sourceText) {
  const root = extractDomainRoot(url);
  if (!root || root.length < 3) return false;
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\b${escaped}\\b`, 'i').test(sourceText);
}

module.exports = { isNamedServiceUrl };
