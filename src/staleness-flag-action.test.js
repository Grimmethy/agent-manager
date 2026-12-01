'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { applyAlreadyImplementedClose, trigger } = require('./staleness-flag-action.js');

test('valid evidence closes with evidence preserved', () => {
  const evidence = 'already-implemented: some-record-id';
  const closeRecordMock = { called: false, arg: null };
  const mockCloseRecord = (recordId) => {
    closeRecordMock.called = true;
    closeRecordMock.arg = recordId;
  };
  const result = applyAlreadyImplementedClose(evidence, 'apply', mockCloseRecord);
  assert.equal(result.status, 'closed');
  assert.equal(result.evidence, evidence);
  assert.equal(closeRecordMock.called, true);
  assert.equal(closeRecordMock.arg, 'some-record-id');
});

test('invalid premise returns rejected status', () => {
  const evidence = 'some other prefix: data';
  const result = applyAlreadyImplementedClose(evidence);
  assert.equal(result.status, 'rejected');
  assert.ok(result.reason);
  assert.equal(result.evidence, evidence);
});

test('dryRun does not call closeRecord', () => {
  const evidence = 'already-implemented: some-record-id';
  const closeRecordMock = { called: false, arg: null };
  const mockCloseRecord = (recordId) => {
    closeRecordMock.called = true;
    closeRecordMock.arg = recordId;
  };
  const result = applyAlreadyImplementedClose(evidence, 'dryRun', mockCloseRecord);
  assert.equal(result.status, 'closed');
  assert.equal(result.evidence, evidence);
  assert.equal(closeRecordMock.called, false, 'closeRecord should not be called in dryRun mode');
});

test('trigger hook invokes callback once per registration', () => {
  let callCount = 0;
  let receivedEvidence = null;

  trigger.onEvidenceWrite((evidence) => {
    callCount++;
    receivedEvidence = evidence;
  });

  const evidence = 'already-implemented: test-record';
  const closeRecordMock = () => {};
  applyAlreadyImplementedClose(evidence, 'apply', closeRecordMock);

  assert.equal(callCount, 1);
  assert.equal(receivedEvidence, evidence);
});
