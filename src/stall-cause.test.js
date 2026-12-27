'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CAUSES, buildPrompt, parse, check, decide, classify } = require('./stall-cause.js');

const FACTS = 'stopText: the draft at src/widget.js:12 returned the wrong value';
const CODE = '== src/widget.js (base main) lines 10-14 ==\n12: return x + 1;';

test('the closed list has exactly the seven causes', () => {
  assert.deepEqual(CAUSES, [
    'draft wrong',
    'request wrong or contradicts itself',
    'reviewer or gate wrong',
    'missing prerequisite',
    'lane or sandbox fault',
    'needs the owner',
    'cannot tell',
  ]);
});

test('parse accepts one listed cause with a quoted line', () => {
  const r = parse('{"cause": "draft wrong", "quote": "12: return x + 1;"}');
  assert.equal(r.ok, true);
  assert.equal(r.cause, 'draft wrong');
  assert.equal(r.quote, '12: return x + 1;');
});

test('parse fails a cause outside the closed list', () => {
  const r = parse('{"cause": "the moon is wrong", "quote": "12: return x + 1;"}');
  assert.equal(r.ok, false);
  assert.match(r.reason, /closed list/);
});

test('parse fails a reply with no JSON or no quote', () => {
  assert.equal(parse('draft wrong').ok, false);
  assert.equal(parse('{"cause": "draft wrong", "quote": ""}').ok, false);
  assert.equal(parse('{"cause": "draft wrong"}').ok, false);
});

test('check passes when the quote appears in the sent text', () => {
  const { sentText } = buildPrompt(FACTS, CODE, []);
  const c = check({ ok: true, cause: 'draft wrong', quote: '12: return x + 1;' }, sentText);
  assert.equal(c.ok, true);
});

test('check fails an invented quote', () => {
  const { sentText } = buildPrompt(FACTS, CODE, []);
  const c = check({ ok: true, cause: 'draft wrong', quote: 'return y * 99;' }, sentText);
  assert.equal(c.ok, false);
  assert.match(c.reason, /not in the text sent/);
});

test('buildPrompt sends facts and code lines, and at most 12 rule lines', () => {
  const rules = Array.from({ length: 20 }, (_, i) => `rule ${i + 1}`);
  const { prompt, sentText } = buildPrompt(FACTS, CODE, rules);
  assert.ok(sentText.includes(FACTS));
  assert.ok(sentText.includes('12: return x + 1;'));
  assert.ok(sentText.includes('rule 12'));
  assert.ok(!sentText.includes('rule 13'));
  assert.ok(prompt.includes(sentText));
});

test('decide: a real quote gives a decided cause', () => {
  const { sentText } = buildPrompt(FACTS, CODE, []);
  const d = decide('{"cause": "draft wrong", "quote": "12: return x + 1;"}', sentText);
  assert.equal(d.status, 'decided');
  assert.equal(d.cause, 'draft wrong');
});

test('decide: cannot tell reports failed', () => {
  const { sentText } = buildPrompt(FACTS, CODE, []);
  const d = decide('{"cause": "cannot tell", "quote": "12: return x + 1;"}', sentText);
  assert.equal(d.status, 'failed');
});

test('decide: an invented quote reports failed', () => {
  const { sentText } = buildPrompt(FACTS, CODE, []);
  const d = decide('{"cause": "draft wrong", "quote": "made up line"}', sentText);
  assert.equal(d.status, 'failed');
});

test('classify uses the injected client and never a direct model call', async () => {
  let seen = null;
  const fake = async (args) => {
    seen = args;
    return { response: '{"cause": "draft wrong", "quote": "12: return x + 1;"}' };
  };
  const d = await classify(FACTS, CODE, [], { callOnce: fake });
  assert.equal(d.status, 'decided');
  assert.equal(seen.format, 'json');
  assert.equal(seen.source, 'stall-cause');
});

test('classify reports failed when the client throws', async () => {
  const d = await classify(FACTS, CODE, [], {
    callOnce: async () => { throw new Error('connection refused'); },
  });
  assert.equal(d.status, 'failed');
  assert.match(d.reason, /connection refused/);
});
