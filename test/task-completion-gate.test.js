'use strict';

// task-completion-gate tests: decompose and question drafts may reach done/ only
// when applied or resolved. Contract under test (src/task-completion-gate.js):
//   gateCompletion({draftType, applied, resolved}) ->
//     { allowDone, blocker, reason }
//   Refused paths: allowDone false, blocker and reason non-empty strings.

const test = require('node:test');
const assert = require('node:assert/strict');

const { gateCompletion } = require('../src/task-completion-gate.js');

const GATED = ['decompose', 'question'];

for (const draftType of GATED) {
  test(`(A) ${draftType} not applied and not resolved is refused with blocker and reason`, () => {
    const out = gateCompletion({ draftType, applied: false, resolved: false });
    assert.equal(out.allowDone, false, 'must not allow done');
    assert.equal(typeof out.blocker, 'string');
    assert.ok(out.blocker.length > 0, 'blocker must be non-empty');
    assert.equal(typeof out.reason, 'string');
    assert.ok(out.reason.length > 0, 'reason must be non-empty');
  });

  test(`(B) ${draftType} applied or resolved is allowed`, () => {
    assert.equal(gateCompletion({ draftType, applied: true, resolved: false }).allowDone, true);
    assert.equal(gateCompletion({ draftType, applied: false, resolved: true }).allowDone, true);
    assert.equal(gateCompletion({ draftType, applied: true, resolved: true }).allowDone, true);
  });

  test(`(C) ${draftType} refused result never sets allowDone true`, () => {
    for (const applied of [false, undefined]) {
      for (const resolved of [false, undefined]) {
        const out = gateCompletion({ draftType, applied, resolved });
        assert.equal(out.allowDone, false);
        assert.ok(out.blocker && out.reason, 'refused path must carry blocker and reason');
      }
    }
  });
}
