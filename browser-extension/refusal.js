// Pure refusal and send-policy checks for the browser extension.
// No DOM, no I/O, no requires: plain descriptor objects in, booleans out.

'use strict';

const PASSWORD_AUTOCOMPLETE = new Set(['current-password', 'new-password']);
const FORBIDDEN_WORDS = /\b(buy|pay|checkout|delete)\b/i;
const SEND_ACTIONS = new Set(['send', 'submit']);

// Pure.
function isPasswordField(descriptor) {
  if (!descriptor || typeof descriptor !== 'object') return false;
  if (descriptor.type === 'password') return true;
  return PASSWORD_AUTOCOMPLETE.has(descriptor.autocomplete);
}

// Pure.
function isForbiddenControl(descriptor) {
  if (!descriptor || typeof descriptor !== 'object') return false;
  const text = typeof descriptor.text === 'string' ? descriptor.text : '';
  const formText = typeof descriptor.formText === 'string' ? descriptor.formText : '';
  return FORBIDDEN_WORDS.test(text) || FORBIDDEN_WORDS.test(formText);
}

// Pure. Fail-closed: only an explicit send/submit entry in policy.allow permits sending.
function isSendAllowed(job) {
  if (!job || typeof job !== 'object') return false;
  const policy = job.policy;
  if (!policy || typeof policy !== 'object') return false;
  const allow = policy.allow;
  if (!Array.isArray(allow)) return false;
  return allow.some((action) => typeof action === 'string' && SEND_ACTIONS.has(action));
}

module.exports = { isPasswordField, isForbiddenControl, isSendAllowed };
