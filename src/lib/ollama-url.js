'use strict';

// ollama-url.js -- extracted from src/ollama-http.js ([[hub-task-integration]] node-module decompose).

function extractModelFromUrl(urlString) {
  // Extract model name from URL if present (e.g., /api/generate?model=xxx). Returns null
  // if no model param, so the arbiter uses the default serialization key.
  try {
    const u = new URL(urlString);
    return u.searchParams.get('model') || null;
  } catch {
    return null;
  }
}

module.exports = { extractModelFromUrl };
