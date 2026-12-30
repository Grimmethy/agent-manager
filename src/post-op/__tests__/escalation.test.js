'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { escalate, setEscalationSink } = require('../escalation.js');
const { buildPostOpRecord } = require('../record-builder.js');

afterEach(() => setEscalationSink(null));

test('escalate records the case with the error object attached', () => {
  const recorded = [];
  setEscalationSink((record) => recorded.push(record));
  const error = new Error('boom');
  escalate({ featureId: 'f1', stage: 'dispatch', role: 'ceo', error });
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].featureId, 'f1');
  assert.equal(recorded[0].stage, 'dispatch');
  assert.equal(recorded[0].role, 'ceo');
  assert.strictEqual(recorded[0].error, error);
  assert.equal(typeof recorded[0].recordedAt, 'string');
});

test('escalate re-throws when its sink fails', () => {
  setEscalationSink(() => { throw new Error('disk full'); });
  assert.throws(
    () => escalate({ featureId: 'f1', stage: 'dispatch', role: 'ceo', error: new Error('x') }),
    /disk full/,
  );
});

test('a record-builder failure is escalated with its error attached', () => {
  const recorded = [];
  setEscalationSink((record) => recorded.push(record));
  let builderError = null;
  try {
    buildPostOpRecord('f1', {});
  } catch (err) {
    builderError = err;
  }
  assert.ok(builderError, 'builder must throw for empty sources');
  escalate({ featureId: 'f1', stage: 'record-build', role: null, error: builderError });
  assert.equal(recorded.length, 1);
  assert.strictEqual(recorded[0].error, builderError);
  assert.match(recorded[0].error.message, /getter triesPerPiece is missing/);
});
