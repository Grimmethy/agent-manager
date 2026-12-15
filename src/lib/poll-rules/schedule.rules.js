'use strict';

// schedule.rules.js -- an interval entry written into the schedule registry (schedule.json) is a new poll, so a diff that adds one lists it.
// Severity 'info': listed, never fails a gate. Table shape: see ../poll-detector.js.

const INTERVAL_RE = /"interval"\s*:\s*"P[^"]*"/;

const rules = [
  {
    kind: 'scheduled-interval',
    severity: 'info',
    test(ctx) {
      return /(^|\/)schedule\.json$/.test(String(ctx.path || '')) && INTERVAL_RE.test(ctx.lines[ctx.index]) && ctx.lines[ctx.index].trim();
    },
  },
];

module.exports = { languages: ['config'], rules };
