'use strict';

// Parses the UNVERIFIED premise line from a reviewer vote text.
// Returns { state, premise }:
//   state 'reported'   -- an UNVERIFIED line names a premise (anything other than 'none')
//   state 'none'       -- the UNVERIFIED line's value is 'none' (case-insensitive, trimmed)
//   state 'unreported' -- no UNVERIFIED line exists, or its value is empty
// premise is the trimmed text after the colon, or null.
function parseUnverifiedPremise(text) {
  const source = typeof text === 'string' ? text : '';
  const lines = source.split(/\r?\n/);
  for (const line of lines) {
    const trimmedLine = line.trimStart();
    if (!trimmedLine.startsWith('UNVERIFIED:')) continue;
    const value = trimmedLine.slice('UNVERIFIED:'.length).trim();
    if (value === '') return { state: 'unreported', premise: null };
    if (value.toLowerCase() === 'none') return { state: 'none', premise: null };
    return { state: 'reported', premise: value };
  }
  return { state: 'unreported', premise: null };
}

module.exports = { parseUnverifiedPremise };
