'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { decideVerdictWrite, isHeldForHead } = require('./verdict-hold-guard.js');

const at = '2026-01-01T00:00:00Z';
const chatHold = (sha = 'aaa') => ({ sha, verdict: 'merge', reasons: ['ok'], source: 'chat', verifiedAt: at });
const manualHold = (sha = 'aaa') => ({ sha, verdict: 'merge', reasons: ['ok'], source: 'manual', verifiedAt: at });
const automatic = (sha = 'aaa') => ({ sha, verdict: 'needs-work', reasons: ['x'], source: 'deterministic', verifiedAt: at });
const worker = (sha = 'aaa') => ({ sha, verdict: 'merge', reasons: ['ok'], source: 'worker', verifiedAt: at });

test('chat hold + automatic incoming on same sha: write refused, hold kept', () => {
  const existing = chatHold('aaa');
  const out = decideVerdictWrite(existing, automatic('aaa'));
  assert.deepStrictEqual(out, { write: false, keep: existing, reason: 'hold-standing' });
});

test('manual hold + worker incoming on same sha: write refused, hold kept', () => {
  const existing = manualHold('aaa');
  const out = decideVerdictWrite(existing, worker('aaa'));
  assert.deepStrictEqual(out, { write: false, keep: existing, reason: 'hold-standing' });
});

test('chat hold + non-automatic (chat) incoming: write allowed', () => {
  assert.deepStrictEqual(decideVerdictWrite(chatHold('aaa'), manualHold('aaa')), { write: true });
});

test('hold on a different sha: write allowed', () => {
  assert.deepStrictEqual(decideVerdictWrite(chatHold('aaa'), automatic('bbb')), { write: true });
});

test('malformed existing + automatic incoming: write refused, malformed kept', () => {
  const bad = { verdict: 'merge', source: 'bogus', sha: 'aaa' };
  const out = decideVerdictWrite(bad, automatic('aaa'));
  assert.deepStrictEqual(out, { write: false, keep: bad, reason: 'malformed-existing' });
});

test('malformed existing (not an object) + automatic incoming: write refused', () => {
  const out = decideVerdictWrite('not-a-record', automatic('aaa'));
  assert.strictEqual(out.write, false);
  assert.strictEqual(out.reason, 'malformed-existing');
});

test('malformed existing + non-automatic incoming: write allowed', () => {
  assert.deepStrictEqual(decideVerdictWrite({ source: 'bogus' }, chatHold('aaa')), { write: true });
});

test('null or undefined existing: write allowed, no throw', () => {
  assert.deepStrictEqual(decideVerdictWrite(null, automatic('aaa')), { write: true });
  assert.deepStrictEqual(decideVerdictWrite(undefined, automatic('aaa')), { write: true });
});

test('bad incoming input does not throw', () => {
  assert.doesNotThrow(() => decideVerdictWrite(chatHold('aaa'), null));
  assert.deepStrictEqual(decideVerdictWrite(chatHold('aaa'), null), { write: true });
});

test('isHeldForHead: true only for a person (chat or manual) hold', () => {
  assert.strictEqual(isHeldForHead(chatHold()), true);
  assert.strictEqual(isHeldForHead(manualHold()), true);
  assert.strictEqual(isHeldForHead(automatic()), false);
  assert.strictEqual(isHeldForHead(worker()), false);
  assert.strictEqual(isHeldForHead({ verdict: 'merge', source: 'bogus' }), false);
  assert.strictEqual(isHeldForHead('chat'), false);
  assert.strictEqual(isHeldForHead(null), false);
  assert.strictEqual(isHeldForHead(undefined), false);
});

test('module source has no require() calls (pure: no fs, child_process, net, or clients)', () => {
  const src = fs.readFileSync(path.join(__dirname, 'verdict-hold-guard.js'), 'utf8');
  assert.doesNotMatch(src, /require\(/);
});
