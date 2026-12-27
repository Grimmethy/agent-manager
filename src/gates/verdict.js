'use strict';

// verdict.js: one uniform verdict record shape for review gates.
//
//   pass(id, fields) / fail(id, fields) / skip(id, fields) -> record
//   record = { id, status, severity, weight, category, remediation, reason }
//     status is 'pass' | 'fail' | 'skipped'
//   isCounted(record) -> false for 'skipped', so an inapplicable gate never inflates a score.
//
//   class Gate({ id, severity, weight, category, remediation })
//     appliesTo(ctx) -> default true; override to gate on context
//     check(ctx)     -> must be overridden; returns { ok: boolean, reason?: string }
//     run(ctx)       -> record: 'skipped' if not applicable, 'fail' if check throws or returns ok:false,
//                       otherwise 'pass'. Every record carries the gate's own fields.
//
// Pure: no I/O and no requires.

const STATUS_PASS = 'pass';
const STATUS_FAIL = 'fail';
const STATUS_SKIPPED = 'skipped';

function makeRecord(status, id, fields) {
  const f = fields || {};
  return {
    id,
    status,
    severity: f.severity ?? null,
    weight: f.weight ?? null,
    category: f.category ?? null,
    remediation: f.remediation ?? null,
    reason: f.reason ?? null,
  };
}

function pass(id, fields) {
  return makeRecord(STATUS_PASS, id, fields);
}

function fail(id, fields) {
  return makeRecord(STATUS_FAIL, id, fields);
}

function skip(id, fields) {
  return makeRecord(STATUS_SKIPPED, id, fields);
}

function isCounted(record) {
  return Boolean(record) && record.status !== STATUS_SKIPPED;
}

class Gate {
  constructor(opts) {
    const o = opts || {};
    this.id = o.id;
    this.severity = o.severity ?? null;
    this.weight = o.weight ?? null;
    this.category = o.category ?? null;
    this.remediation = o.remediation ?? null;
  }

  appliesTo(ctx) { // eslint-disable-line no-unused-vars
    return true;
  }

  check(ctx) { // eslint-disable-line no-unused-vars
    throw new Error(`Gate ${this.id}: check() is not implemented`);
  }

  fields(extra) {
    return {
      severity: this.severity,
      weight: this.weight,
      category: this.category,
      remediation: this.remediation,
      ...(extra || {}),
    };
  }

  run(ctx) {
    let applies;
    try {
      applies = this.appliesTo(ctx);
    } catch (err) {
      return fail(this.id, this.fields({ reason: messageOf(err) }));
    }
    if (!applies) {
      return skip(this.id, this.fields({ reason: 'not applicable' }));
    }

    let result;
    try {
      result = this.check(ctx);
    } catch (err) {
      return fail(this.id, this.fields({ reason: messageOf(err) }));
    }
    const ok = Boolean(result) && result.ok === true;
    const reason = result && typeof result.reason === 'string' ? result.reason : null;
    return ok
      ? pass(this.id, this.fields({ reason }))
      : fail(this.id, this.fields({ reason }));
  }
}

function messageOf(err) {
  return err && err.message ? String(err.message) : String(err);
}

module.exports = { pass, fail, skip, isCounted, Gate };
