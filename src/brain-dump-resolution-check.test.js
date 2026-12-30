'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseVerdictResponse } = require('./brain-dump-resolution-check.js');

test('parseVerdictResponse returns yes for an allowed yes token', () => {
  const r = parseVerdictResponse('{"resolved":"yes","evidence":"abc123"}');
  assert.equal(r.resolved, 'yes');
});

test('parseVerdictResponse returns no for an allowed no token', () => {
  const r = parseVerdictResponse('{"resolved":"no","evidence":"abc123"}');
  assert.equal(r.resolved, 'no');
});

test('parseVerdictResponse returns unclear for an allowed unclear token', () => {
  const r = parseVerdictResponse('{"resolved":"unclear","evidence":""}');
  assert.equal(r.resolved, 'unclear');
});

for (const bad of ['maybe', 'true', 'Yes']) {
  test(`parseVerdictResponse rejects resolved="${bad}" as unclear, never yes`, () => {
    const r = parseVerdictResponse(`{"resolved":"${bad}","evidence":"x"}`);
    assert.equal(r.resolved, 'unclear');
    assert.notEqual(r.resolved, 'yes');
    assert.equal(r.evidence, `invalid verdict token: ${bad}`);
  });
}

test('parseVerdictResponse falls back to unparsable model output for non-JSON text', () => {
  const r = parseVerdictResponse('I think it is probably fixed, no JSON here.');
  assert.deepEqual(r, { resolved: 'unclear', evidence: 'unparsable model output' });
});
