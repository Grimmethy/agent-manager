'use strict';

// SearXNG client: talks to a local SearXNG instance at 127.0.0.1.
//
// This module defines its own error codes (SEARXNG_*) rather than importing
// from ollama-http.js's OLLAMA_ERROR_CODES. Each code names a distinct failure
// class the caller can branch on without guessing at string messages.
//
// The host is locked to 127.0.0.1: SearXNG is a local-only search backend and
// must never be pointed at an external endpoint. The isLocalHost() guard
// rejects any host that isn't 127.0.0.1 or localhost.

const http = require('http');
const { taggedError } = require('../ollama-http.js');

// Error codes -- defined here, exported, tested in searxng-client.test.js.
const SEARXNG_ERROR_CODES = {
  STATUS_NOT_OK: 'SEARXNG_STATUS_NOT_OK',
  INVALID_BODY: 'SEARXNG_INVALID_BODY',
  TIMEOUT: 'SEARXNG_TIMEOUT',
  CONNECTION_ERROR: 'SEARXNG_CONNECTION_ERROR',
  NON_LOCAL_HOST: 'SEARXNG_NON_LOCAL_HOST',
};

// Host guard: SearXNG must run on 127.0.0.1 or localhost only.
function isLocalHost(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost';
}

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Search the local SearXNG instance.
 *
 * @param {string} query - Search query string.
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs] - Socket timeout in ms (default 15_000).
 * @param {string} [opts.host] - Override host (default '127.0.0.1'). Mainly for testing.
 * @param {number} [opts.port] - Override port (default 8080). Mainly for testing.
 * @param {function} [opts.httpRequest] - Injected http.request for testing.
 * @returns {Promise<object>} Parsed SearXNG response JSON.
 */
async function searchSearxng(query, opts = {}) {
  if (typeof query !== 'string' || query.trim().length === 0) {
    throw taggedError('searchSearxng: query must be a non-empty string', SEARXNG_ERROR_CODES.INVALID_BODY, { reason: 'empty_query' });
  }

  const host = opts.host || '127.0.0.1';
  const port = opts.port || 8080;
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;

  if (!isLocalHost(host)) {
    throw taggedError(
      `searchSearxng: host must be 127.0.0.1 or localhost, got "${host}"`,
      SEARXNG_ERROR_CODES.NON_LOCAL_HOST,
      { host }
    );
  }

  const path = '/search?q=' + encodeURIComponent(query) + '&format=json';
  const httpRequest = opts.httpRequest || http.request;

  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: host,
        port,
        path,
        method: 'GET',
        headers: { Accept: 'application/json' },
        timeout: timeoutMs,
        agent: false,
      },
      (res) => {
        if (res.statusCode !== 200) {
          let data = '';
          res.on('data', (c) => { data += c; });
          res.on('end', () => {
            reject(taggedError(
              `SearXNG HTTP ${res.statusCode}: ${data.slice(0, 500)}`,
              SEARXNG_ERROR_CODES.STATUS_NOT_OK,
              { statusCode: res.statusCode }
            ));
          });
          res.on('error', (e) => {
            reject(taggedError(e.message, SEARXNG_ERROR_CODES.STATUS_NOT_OK, { statusCode: res.statusCode }));
          });
          return;
        }

        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            if (!parsed || typeof parsed !== 'object') {
              reject(taggedError(
                'SearXNG returned non-object JSON body',
                SEARXNG_ERROR_CODES.INVALID_BODY,
                { bodyPreview: body.slice(0, 200) }
              ));
              return;
            }
            resolve(parsed);
          } catch (e) {
            reject(taggedError(
              `SearXNG returned unparseable JSON: ${e.message}`,
              SEARXNG_ERROR_CODES.INVALID_BODY,
              { bodyPreview: body.slice(0, 200) }
            ));
          }
        });
        res.on('error', (e) => {
          reject(taggedError(e.message, SEARXNG_ERROR_CODES.INVALID_BODY, { nodeCode: e.code }));
        });
      }
    );

    req.on('timeout', () => {
      const timeoutErr = taggedError(
        `SearXNG request timed out after ${timeoutMs}ms`,
        SEARXNG_ERROR_CODES.TIMEOUT,
        { timeoutMs }
      );
      req.destroy(timeoutErr);
    });

    req.on('error', (e) => {
      // If the error was already tagged (e.g., from a timeout destroy), pass it through unchanged.
      // Without this check, a TIMEOUT error would be re-wrapped as CONNECTION_ERROR, losing its code.
      if (e && e.code && Object.values(SEARXNG_ERROR_CODES).includes(e.code)) {
        reject(e);
      } else {
        reject(taggedError(e.message, SEARXNG_ERROR_CODES.CONNECTION_ERROR, { nodeCode: e.code }));
      }
    });

    req.end();
  });
}

module.exports = {
  searchSearxng,
  SEARXNG_ERROR_CODES,
  isLocalHost,
};
