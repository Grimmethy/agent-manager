'use strict';

/**
 * Convert any error-like value into a readable failure reason.
 *
 * Guarantees:
 *   - Returns a non-empty string.
 *   - Never contains the literal '[object Object]'.
 *
 * @param {*} value  Any error, string, or object to describe.
 * @returns {string}
 */
function describeError(value) {
  if (value === null || value === undefined) {
    return 'unknown error';
  }

  if (value instanceof Error) {
    let out = value.message || 'unknown error';
    if (value.code) {
      out += ` [${value.code}]`;
    }
    return out;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return 'unknown error';
    }
    // Try to interpret as a JSON body with a reason/error/message field.
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.reason === 'string' && parsed.reason) {
          return parsed.reason;
        }
        if (typeof parsed.error === 'string' && parsed.error) {
          return parsed.error;
        }
        if (parsed.error && typeof parsed.error.message === 'string' && parsed.error.message) {
          return parsed.error.message;
        }
        if (typeof parsed.message === 'string' && parsed.message) {
          return parsed.message;
        }
      }
    } catch {
      // Not JSON — return the trimmed string as-is.
    }
    return trimmed;
  }

  if (typeof value === 'object') {
    // Objects with a direct string field we can extract.
    if (typeof value.message === 'string' && value.message) {
      return value.message;
    }
    if (typeof value.reason === 'string' && value.reason) {
      return value.reason;
    }
    if (value.error && typeof value.error === 'object') {
      if (typeof value.error.message === 'string' && value.error.message) {
        return value.error.message;
      }
      if (typeof value.error === 'string' && value.error) {
        return value.error;
      }
    }

    // Fallback: try JSON.stringify, truncated to 300 chars.
    try {
      const str = JSON.stringify(value);
      if (typeof str === 'string' && str.length > 0) {
        return str.length > 300 ? str.slice(0, 300) + '…' : str;
      }
    } catch {
      // Circular or non-serializable — fall through.
    }
    return 'unknown error';
  }

  // Primitives that aren't strings (numbers, booleans, symbols, functions…).
  try {
    return String(value);
  } catch {
    return 'unknown error';
  }
}

module.exports = { describeError };
