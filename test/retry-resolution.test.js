'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildEscalation } = require('../src/lib/escalation-record.js');

test('rejects an empty evidence list', () => {
  assert.throws(
    () => buildEscalation({ decision: 'Pick option A', evidence: [] }),
    /evidence must be a non-empty array/
  );
});

test('rejects a missing decision', () => {
  assert.throws(
    () => buildEscalation({ evidence: ['task HUB0001'] }),
    /decision is required/
  );
});

test('rejects a multi-statement decision', () => {
  assert.throws(
    () => buildEscalation({ decision: 'Pick A. Then pick B.', evidence: ['task HUB0001'] }),
    /single statement/
  );
});

test('accepts a valid escalation', () => {
  const evidence = ['task HUB0001', 'src/lib/escalation-record.js'];
  const record = buildEscalation({ decision: 'Pick option A', evidence });
  assert.deepEqual(record, { decision: 'Pick option A', evidence: ['task HUB0001', 'src/lib/escalation-record.js'] });
  assert.notEqual(record.evidence, evidence);
});
