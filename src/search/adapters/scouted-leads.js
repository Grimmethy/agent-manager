'use strict';

// scouted-leads.js: adapter that reads a JSON leads file and validates its format.
//
// Expected format: an array of objects, each with `name` (string) and `url` (string).
//
// The function returns:
//   - { status: 'ok', results: [...] } on success
//   - { status: 'failed', error: 'Leads file not found' } when the file does not exist
//   - { status: 'failed', error: 'Invalid leads format' } when the JSON is malformed
//     or the array does not contain objects with the required fields
//
// fs is injected via a default parameter so tests can stub it without touching the
// filesystem. The injected fs must expose a `readFileSync` that behaves like
// node:fs.readFileSync.

const DEFAULT_FS = require('node:fs');

function validateLead(entry, index) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`Invalid leads format: entry at index ${index} is not an object`);
  }
  if (typeof entry.name !== 'string' || entry.name.length === 0) {
    throw new Error(`Invalid leads format: entry at index ${index} missing string name`);
  }
  if (typeof entry.url !== 'string' || entry.url.length === 0) {
    throw new Error(`Invalid leads format: entry at index ${index} missing string url`);
  }
  return { name: entry.name, url: entry.url };
}

function scoutedLeads(leadsPath, { fs: fsImpl } = {}) {
  fsImpl = fsImpl || DEFAULT_FS;
  if (typeof fsImpl.readFileSync !== 'function') {
    return { status: 'failed', error: 'Invalid fs implementation' };
  }
  if (typeof leadsPath !== 'string' || leadsPath.length === 0) {
    return { status: 'failed', error: 'leadsPath argument is required' };
  }

  let raw;
  try {
    raw = fsImpl.readFileSync(leadsPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { status: 'failed', error: 'Leads file not found' };
    }
    return { status: 'failed', error: err.message };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { status: 'failed', error: 'Invalid leads format' };
  }

  if (!Array.isArray(parsed)) {
    return { status: 'failed', error: 'Invalid leads format' };
  }

  const results = [];
  for (let i = 0; i < parsed.length; i++) {
    try {
      results.push(validateLead(parsed[i], i));
    } catch (err) {
      return { status: 'failed', error: err.message };
    }
  }

  return { status: 'ok', results };
}

module.exports = { scoutedLeads, validateLead };
