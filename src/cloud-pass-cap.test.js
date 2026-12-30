'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { overCap, countImplementPasses, parseCap, ENV_VAR, DEFAULT_CAP } = require('./cloud-pass-cap.js');

const CLOUD = { id: 'worker-cloud2', cloud: true };
const LOCAL = { id: 'worker-3090' };
const adhocAttempt = () => ({ attemptNo: 1, tiers: [{ tier: 'local-agentic-write', blocked: true }], outcome: 'blocked' });
const stdAttempt = () => ({ attemptNo: 1, implement: { chars: 10 }, tiers: [], outcome: 'blocked' });
const planOnly = () => ({ attemptNo: 1, plan: { degenerate: true }, tiers: [], outcome: 'blocked' });
const withPasses = (n, make = adhocAttempt) => ({ id: 't', draftAttempts: Array.from({ length: n }, make) });

test('the setting: default 3; 0 and off turn the cap off; junk and negatives fall back to the default; a fraction is floored', () => {
  assert.equal(DEFAULT_CAP, 3);
  assert.deepEqual([undefined, '', '  ', 'abc', '-2'].map((v) => parseCap({ [ENV_VAR]: v })), [3, 3, 3, 3, 3]);
  assert.deepEqual(['0', 'off', ' OFF '].map((v) => parseCap({ [ENV_VAR]: v })), [0, 0, 0]);
  assert.deepEqual(['1', '5', '4.9', 7].map((v) => parseCap({ [ENV_VAR]: v })), [1, 5, 4, 7]);
  assert.equal(parseCap(undefined), 3);
});

test('an implement pass is counted for the adhoc ladder (tiers) and for the standard path (implement), on any lane; a plan-only attempt is not', () => {
  assert.equal(countImplementPasses(withPasses(4)), 4);
  assert.equal(countImplementPasses(withPasses(2, stdAttempt)), 2);
  assert.equal(countImplementPasses(withPasses(3, planOnly)), 0);
  assert.equal(countImplementPasses({ draftAttempts: [adhocAttempt(), planOnly(), stdAttempt(), null, { collapsed: true, tiers: [{ tier: 'x' }] }] }), 3);
  assert.equal(countImplementPasses({}), 0);
  assert.equal(countImplementPasses(null), 0);
  assert.equal(countImplementPasses({ draftAttempts: 'x' }), 0);
});

test('over the cap only for a cloud lane at or past the cap; a local lane is never over; the cap can be changed or switched off', () => {
  assert.deepEqual(overCap({ task: withPasses(2), lane: CLOUD, env: {} }), { over: false, passes: 2, cap: 3 });
  assert.deepEqual(overCap({ task: withPasses(3), lane: CLOUD, env: {} }), { over: true, passes: 3, cap: 3 });
  assert.deepEqual(overCap({ task: withPasses(43), lane: LOCAL, env: {} }), { over: false, passes: 43, cap: 3 });
  assert.equal(overCap({ task: withPasses(43), lane: null, env: {} }).over, false);
  assert.equal(overCap({ task: withPasses(43), lane: { id: 'x', cloud: 'yes' }, env: {} }).over, false, 'only cloud: true');
  assert.deepEqual(overCap({ task: withPasses(9), lane: CLOUD, env: { [ENV_VAR]: 'off' } }), { over: false, passes: 9, cap: 0 });
  assert.equal(overCap({ task: withPasses(1), lane: CLOUD, env: { [ENV_VAR]: '1' } }).over, true);
  assert.equal(overCap({ task: withPasses(4), lane: CLOUD, env: { [ENV_VAR]: '5' } }).over, false);
  assert.equal(overCap({ task: { id: 'fresh' }, lane: CLOUD, env: {} }).over, false);
});

{
const T = (day, hour = 0) => `2026-12-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00.000Z`;
const passesAt = (n, day) => Array.from({ length: n }, (_, i) => ({ ...adhocAttempt(), attemptNo: i + 1, at: T(day, i + 1) }));
const fixedAt = (day, stage = 'needs-clarification-cause-fixed', detail = 'Requeued to adhoc/ for a fresh draft: the cause of the stall is fixed (the merged fix landed).') => ({ stage, at: T(day, 12), detail });
const cloudOver = (draftAttempts, history) => overCap({ task: { id: 't', draftAttempts, history }, lane: CLOUD, env: {} });

test('a cause-fixed fresh start resets the count: passes before it do not count, so a cloud lane is not over', () => {
  assert.deepEqual(cloudOver(passesAt(3, 10), [fixedAt(15)]), { over: false, passes: 0, cap: 3 });
});

test('a needs-clarification-resolved fresh start resets the count too', () => {
  const resolved = fixedAt(15, 'needs-clarification-resolved', 'Answered via Chat -- requeued to adhoc/ for a fresh draft pass.');
  assert.deepEqual(cloudOver(passesAt(3, 10), [resolved]), { over: false, passes: 0, cap: 3 });
});

test('passes made after a fresh start count again: three before plus three after is over', () => {
  assert.deepEqual(cloudOver([...passesAt(3, 10), ...passesAt(3, 16)], [fixedAt(15)]), { over: true, passes: 3, cap: 3 });
});

test('the bulk re-grounded cause-fixed note is not a fresh start', () => {
  const bulk = fixedAt(15, undefined, `Requeued to adhoc/ for a fresh draft: the cause of the stall is fixed (re-grounded by the overseer after 'retries-exhausted').`);
  assert.deepEqual(cloudOver(passesAt(3, 10), [bulk]), { over: true, passes: 3, cap: 3 });
});

test('a plain requeued entry does not reset the count', () => {
  assert.deepEqual(cloudOver(passesAt(3, 10), [{ stage: 'requeued', at: T(15, 12), detail: 'manually requeued' }]), { over: true, passes: 3, cap: 3 });
});

test('a pass with no readable time after a fresh start still counts; missing or malformed history changes nothing', () => {
  assert.equal(cloudOver([...passesAt(3, 10), { ...adhocAttempt(), attemptNo: 4 }], [fixedAt(15)]).passes, 1);
  assert.deepEqual(cloudOver(passesAt(3, 10), [null, 'x', { stage: 'needs-clarification-resolved' }, { stage: 'needs-clarification-cause-fixed', at: 'not a time' }]), { over: true, passes: 3, cap: 3 });
  assert.deepEqual(cloudOver(passesAt(3, 10), 'x'), { over: true, passes: 3, cap: 3 });
  assert.equal(countImplementPasses({ draftAttempts: passesAt(2, 10), history: [{ stage: 'needs-clarification-resolved', at: T(15) }, null] }), 0);
});

}

// Fresh-start reset: passes before the latest real fresh start do not count.
const passAt = (iso) => ({ attemptNo: 1, implement: { chars: 10 }, tiers: [], outcome: 'blocked', at: iso });
const passesAt = (...isos) => ({ id: 't', draftAttempts: isos.map(passAt) });
const entry = (stage, iso, detail = 'Cause fixed by a merged fix.') => ({ stage, at: iso, detail });
const BEFORE = ['2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z', '2026-12-03T00:00:00Z'];
const AFTER = ['2026-12-11T00:00:00Z', '2026-12-12T00:00:00Z', '2026-12-13T00:00:00Z'];
const FRESH_AT = '2026-12-10T00:00:00Z';

test('acceptance 1: three passes then a cause-fixed entry naming a merged fix -> passes 0, over false for a cloud lane', () => {
  const task = { ...passesAt(...BEFORE), history: [entry('needs-clarification-cause-fixed', FRESH_AT, 'Cause fixed by merged fix X.')] };
  assert.deepEqual(overCap({ task, lane: CLOUD, env: {} }), { over: false, passes: 0, cap: 3 });
});

test('acceptance 2: three passes then a needs-clarification-resolved entry -> passes 0, over false for a cloud lane', () => {
  const task = { ...passesAt(...BEFORE), history: [entry('needs-clarification-resolved', FRESH_AT, 'Answered via Chat.')] };
  assert.deepEqual(overCap({ task, lane: CLOUD, env: {} }), { over: false, passes: 0, cap: 3 });
});

test('acceptance 3: after a fresh start, three more passes count and the cloud lane is over', () => {
  const task = { ...passesAt(...BEFORE, ...AFTER), history: [entry('needs-clarification-cause-fixed', FRESH_AT)] };
  assert.deepEqual(overCap({ task, lane: CLOUD, env: {} }), { over: true, passes: 3, cap: 3 });
});

test('acceptance 4: a cause-fixed entry with the re-grounded bulk note is not a fresh start -> passes 3, over true', () => {
  const detail = "Requeued to adhoc/ for a fresh draft: the cause of the stall is fixed (re-grounded by the overseer after 'retries-exhausted').";
  const task = { ...passesAt(...BEFORE), history: [entry('needs-clarification-cause-fixed', FRESH_AT, detail)] };
  assert.deepEqual(overCap({ task, lane: CLOUD, env: {} }), { over: true, passes: 3, cap: 3 });
});

test('acceptance 5: a plain requeued entry does not reset the count -> passes 3, over true', () => {
  const task = { ...passesAt(...BEFORE), history: [entry('requeued', FRESH_AT, 'Manually requeued.')] };
  assert.deepEqual(overCap({ task, lane: CLOUD, env: {} }), { over: true, passes: 3, cap: 3 });
});

test('acceptance 6: a pass with no readable time after a fresh start still counts; malformed history changes nothing', () => {
  const noTime = { attemptNo: 4, implement: { chars: 1 }, tiers: [] };
  const withNoTime = { id: 't', draftAttempts: [...BEFORE.map(passAt), noTime], history: [entry('needs-clarification-cause-fixed', FRESH_AT)] };
  assert.equal(countImplementPasses(withNoTime), 1);
  const malformed = { id: 't', draftAttempts: BEFORE.map(passAt), history: ['x', null, { stage: 'needs-clarification-resolved' }, { stage: 'needs-clarification-cause-fixed', at: 'not a date', detail: 'x' }, 'junk'] };
  assert.deepEqual(overCap({ task: malformed, lane: CLOUD, env: {} }), { over: true, passes: 3, cap: 3 });
  assert.equal(countImplementPasses({ draftAttempts: BEFORE.map(passAt), history: 'x' }), 3);
});
