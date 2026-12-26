'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const concerns = require('./concern.js');
const { handleConcern, skillSections, parseDecision, takeHand } = require('./concern-handler.js');
const { getScriptHandler } = require('./script-handler-registry.js');
const { resolveSourceName, getRegisteredSource } = require('./task-source-registry.js');

const SKILL = '# CEO\n## Purpose\np\n## Goals\nG-1 local\n## Weights\nSECRETWEIGHT\n## How the owner decides\nno hand-holding\n## Learned\nOLDLESSON\n';

function env() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ceo-skill-'));
  const file = path.join(dir, 'SKILL.md');
  fs.writeFileSync(file, SKILL);
  return { CEO_SKILL_PATH: file };
}

const task = () => concerns.newRecord({ id: 'concern-x-1', title: 'X', body: 'facts', now: '2026-01-01T00:00:00Z' });
const provider = (response, seen) => ({ call: async (opts) => { if (seen) seen.push(opts); return { response }; } });

test('the source is registered with a script handler and generates nothing', () => {
  assert.strictEqual(resolveSourceName(task()), 'ceo_concern');
  assert.strictEqual(getRegisteredSource('ceo_concern').next(), null);
  assert.strictEqual(getScriptHandler('ceo_concern'), handleConcern);
});

test('the ceo decides by the goals and the owner sections, not the whole skill', () => {
  const s = skillSections(SKILL);
  assert.match(s, /G-1 local/);
  assert.match(s, /no hand-holding/);
  assert.doesNotMatch(s, /SECRETWEIGHT|OLDLESSON/);
});

test('one model call, and its decision lands on the record', async () => {
  const seen = [];
  const t = task();
  const res = await handleConcern(t, { env: env(), label: 'local-model', provider: provider('sure {"action":"hand","role":"developer","reason":"code"} done', seen) });
  assert.strictEqual(seen.length, 1);
  assert.match(seen[0].prompt, /no hand-holding/);
  assert.match(seen[0].prompt, /facts/);
  assert.strictEqual(res.outcome, 'hand');
  assert.strictEqual(t.concern.role, 'developer');
  assert.strictEqual(t.concern.log[0].by, 'ceo (local-model)');
});

test('an unusable answer throws and leaves the concern as it was', async () => {
  for (const bad of ['no json here', '{"action":"note","note":"hm"}', '{"action":"hand","role":"wizard","reason":"x"}', '{"action":"refile","reason":"later"}']) {
    const t = task();
    await assert.rejects(handleConcern(t, { env: env(), label: 'm', provider: provider(bad) }));
    assert.strictEqual(t.concern.log.length, 0);
    assert.strictEqual(t.concern.state, 'waiting');
  }
});

test('takeHand: a function worker takes the hand and the concern is not waiting', () => {
  const c = { state: 'new', log: [] };
  let got = null;
  const r = takeHand(c, 'dev', { dev: (x) => { got = x; } });
  assert.deepStrictEqual(r, { consumed: true });
  assert.strictEqual(got, c);
  assert.notStrictEqual(c.state, 'waiting');
  assert.strictEqual(c.waitingSince, undefined);
  assert.strictEqual(c.log.length, 0);
});

test('takeHand: no worker for the role waits and logs the waiting action', () => {
  const c = { state: 'new', log: [] };
  const r = takeHand(c, 'dev', {});
  assert.deepStrictEqual(r, { consumed: false });
  assert.strictEqual(c.state, 'waiting');
  assert.ok(c.waitingSince);
  assert.strictEqual(c.log.length, 1);
  assert.strictEqual(c.log[0].action, 'waiting');
  assert.strictEqual(c.log[0].note, 'no worker for role dev');
});

test('takeHand: a worker that throws an Error waits with its message recorded', () => {
  const c = { state: 'new', log: [] };
  const r = takeHand(c, 'dev', { dev: () => { throw new Error('bad'); } });
  assert.deepStrictEqual(r, { consumed: false });
  assert.strictEqual(c.state, 'waiting');
  assert.strictEqual(c.log.length, 1);
  assert.strictEqual(c.log[0].action, 'hand-failed');
  assert.strictEqual(c.log[0].note, 'the dev worker threw: bad');
});

test('takeHand: a worker that throws a plain string records the string, not undefined', () => {
  const c = { state: 'new', log: [] };
  const r = takeHand(c, 'dev', { dev: () => { throw 'boom'; } });
  assert.deepStrictEqual(r, { consumed: false });
  assert.strictEqual(c.state, 'waiting');
  assert.strictEqual(c.log[0].action, 'hand-failed');
  assert.strictEqual(c.log[0].note, 'the dev worker threw: boom');
  assert.doesNotMatch(c.log[0].note, /undefined/);
});

test('parseDecision takes the object out of surrounding words', () => {
  assert.deepStrictEqual(parseDecision('a {"action":"drop"} b'), { action: 'drop' });
});
