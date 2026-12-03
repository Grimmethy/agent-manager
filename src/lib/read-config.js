'use strict';

/**
 * Shared config-read helper with a single throw-only contract.
 *
 * readRepoRoot(helper) returns the configured `repoRoot` or throws ConfigReadError.
 * It never returns a default or fallback value and never swallows errors.
 */

/**
 * Error thrown when a config read helper cannot resolve its value
 * (e.g. `config.js` is missing or a required field is absent) and no
 * fallback is available to the caller.
 */
class ConfigReadError extends Error {
  constructor(helper, field, message) {
    super(`[${helper}] ${message}${field ? ` (accessing "${field}")` : ''}`);
    this.name = 'ConfigReadError';
    this.helper = helper;
    this.field = field;
  }
}

/**
 * Returns the configured repo root.
 * @param {string} helper Name of the calling helper, used in the error message.
 * @returns {string} The configured `repoRoot`.
 * @throws {ConfigReadError} if `config.js` cannot be read or `repoRoot` is missing.
 */
function readRepoRoot(helper) {
  let config;
  try {
    // Required lazily so loading this module has no side effects.
    config = require('../config.js').getConfig();
  } catch (err) {
    throw new ConfigReadError(helper, 'config.js', err && err.message ? err.message : String(err));
  }
  if (!config || typeof config !== 'object' || !('repoRoot' in config) || config.repoRoot === undefined || config.repoRoot === null) {
    throw new ConfigReadError(helper, 'repoRoot', 'config.js exists but has no repoRoot field');
  }
  return config.repoRoot;
}

module.exports = { ConfigReadError, readRepoRoot };
