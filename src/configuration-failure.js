'use strict';

// Configuration errors raised by the code itself (for example an unapproved currentPass that
// heartbeat.js throws). Such a draft fails the same way on every retry, so the draft-failure
// classifier must block it at once with its own label instead of requeueing it.
// Matches the message text only, the same way src/content-policy.js does.
// Pure: no I/O, no timers.

const CONFIGURATION_MESSAGES = [
  'writeHeartbeatFile: unapproved currentPass',
];

function isConfigurationFailure(...texts) {
  const text = texts.filter((t) => typeof t === 'string').join('\n');
  return CONFIGURATION_MESSAGES.some((m) => text.includes(m));
}

module.exports = { isConfigurationFailure };
