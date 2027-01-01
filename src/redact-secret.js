'use strict';

// Replaces every echoed form of a secret in text with [redacted]. Forms: the raw secret,
// its encodeURIComponent form, and its JSON-escaped form (without the surrounding quotes).
// Pure: no I/O, no network, no persisted state.
function redactSecret(text, secret) {
  if (typeof secret !== 'string' || secret === '') return text;

  let out;
  if (text instanceof Error) {
    out = `${text.message}\n${text.stack == null ? '' : text.stack}`;
  } else {
    out = String(text);
  }

  const forms = [secret];
  try {
    forms.push(encodeURIComponent(secret));
  } catch (e) {
    // A lone surrogate makes encodeURIComponent throw; keep only the raw and JSON forms.
  }
  forms.push(JSON.stringify(secret).slice(1, -1));

  for (const form of new Set(forms)) {
    out = out.split(form).join('[redacted]');
  }
  return out;
}

module.exports = { redactSecret };
