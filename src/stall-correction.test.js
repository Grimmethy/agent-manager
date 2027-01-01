'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPrompt, parse, check, decide, ask } = require('./stall-correction.js');

const FACTS = { files: ['src/widget.js'], functions: ['fixWidget'] };
const CODE_LINES = '== src/widget.js (base main) lines 10-14 ==\n12: return fixWidget(x + 1);';
const ACCEPTANCE = ['fixWidget returns the correct value', 'src/widget.js is updated'];

test('buildPrompt returns a prompt containing cause, quote, code lines and acceptance list', () => {
  const { prompt, sentText } = buildPrompt('draft wrong', '12: return fixWidget(x + 1);', CODE_LINES, ACCEPTANCE);
  assert.ok(typeof prompt === 'string');
  assert.ok(prompt.includes('draft wrong'));
  assert.ok(prompt.includes('12: return fixWidget(x + 1);'));
  assert.ok(prompt.includes('== src/widget.js'));
  assert.ok(prompt.includes('fixWidget returns the correct value'));
  assert.ok(sentText.includes('draft wrong'));
  assert.ok(sentText.includes('== src/widget.js'));
  assert.ok(prompt.includes(sentText));
});

test('parse extracts correction text from a sample response', () => {
  const r = parse('{"correction": "Update fixWidget to return x * 2"}');
  assert.equal(r.ok, true);
  assert.equal(r.correction, 'Update fixWidget to return x * 2');
});

test('parse fails a reply with no JSON or no correction', () => {
  assert.equal(parse('just text').ok, false);
  assert.equal(parse('{"correction": ""}').ok, false);
  assert.equal(parse('{"correction": null}').ok, false);
  assert.equal(parse('{}').ok, false);
});

test('check passes when names are valid, no skip phrases, and not a repeat', () => {
  const parsed = { ok: true, correction: 'Update fixWidget in src/widget.js to return x * 2' };
  const c = check(parsed, FACTS, CODE_LINES, null);
  assert.equal(c.ok, true);
});

test('check fails when a text names an unknown file', () => {
  const parsed = { ok: true, correction: 'Update fixWidget in src/unknown_file.js to return x * 2' };
  const c = check(parsed, FACTS, CODE_LINES, null);
  assert.equal(c.ok, false);
  assert.match(c.reason, /unknown name: src\/unknown_file\.js/);
});

test('check fails when a text tells the lane to skip a test', () => {
  const parsed = { ok: true, correction: 'Update fixWidget and skip test for src/widget.js' };
  const c = check(parsed, FACTS, CODE_LINES, null);
  assert.equal(c.ok, false);
  assert.match(c.reason, /forbidden phrase: skip test/);
});

test('check fails when a text tells the lane to drop an acceptance line', () => {
  const parsed = { ok: true, correction: 'Update fixWidget and drop acceptance for the return value' };
  const c = check(parsed, FACTS, CODE_LINES, null);
  assert.equal(c.ok, false);
  assert.match(c.reason, /forbidden phrase: drop acceptance/);
});

test('check fails when it is a repeat of the last correction', () => {
  const parsed = { ok: true, correction: 'Update fixWidget to return x * 2' };
  const lastCorrection = 'Update fixWidget to return x * 2';
  const c = check(parsed, FACTS, CODE_LINES, lastCorrection);
  assert.equal(c.ok, false);
  assert.match(c.reason, /repeat of last correction/);
});

test('check passes when the last correction is different', () => {
  const parsed = { ok: true, correction: 'Update fixWidget to return x * 3' };
  const lastCorrection = 'Update fixWidget to return x * 2';
  const c = check(parsed, FACTS, CODE_LINES, lastCorrection);
  assert.equal(c.ok, true);
});

test('decide: a valid correction gives a decided status', () => {
  const d = decide('{"correction": "Update fixWidget in src/widget.js"}', FACTS, CODE_LINES, null);
  assert.equal(d.status, 'decided');
  assert.equal(d.correction, 'Update fixWidget in src/widget.js');
});

test('decide: an unknown name reports failed', () => {
  const d = decide('{"correction": "Update fixWidget in src/unknown.js"}', FACTS, CODE_LINES, null);
  assert.equal(d.status, 'failed');
  assert.match(d.reason, /unknown name/);
});

test('decide: a forbidden phrase reports failed', () => {
  const d = decide('{"correction": "skip test for src/widget.js"}', FACTS, CODE_LINES, null);
  assert.equal(d.status, 'failed');
  assert.match(d.reason, /forbidden phrase/);
});

test('decide: a repeat reports failed', () => {
  const d = decide('{"correction": "same text"}', FACTS, CODE_LINES, 'same text');
  assert.equal(d.status, 'failed');
  assert.match(d.reason, /repeat of last correction/);
});

test('ask uses the injected client and never a direct model call', async () => {
  let seen = null;
  const fake = async (args) => {
    seen = args;
    return { response: '{"correction": "Update fixWidget in src/widget.js"}' };
  };
  const d = await ask(FACTS, CODE_LINES, 'draft wrong', '12: return fixWidget(x + 1);', ACCEPTANCE, null, { callOnce: fake });
  assert.equal(d.status, 'decided');
  assert.equal(seen.format, 'json');
  assert.equal(seen.source, 'stall-correction');
});

test('ask reports failed when the client throws', async () => {
  const d = await ask(FACTS, CODE_LINES, 'draft wrong', '12: return fixWidget(x + 1);', ACCEPTANCE, null, {
    callOnce: async () => { throw new Error('connection refused'); },
  });
  assert.equal(d.status, 'failed');
  assert.match(d.reason, /connection refused/);
});

test('ask reports failed when the correction names an unknown file', async () => {
  let seen = null;
  const fake = async (args) => {
    seen = args;
    return { response: '{"correction": "Update fixWidget in src/unknown.js"}' };
  };
  const d = await ask(FACTS, CODE_LINES, 'draft wrong', '12: return fixWidget(x + 1);', ACCEPTANCE, null, { callOnce: fake });
  assert.equal(d.status, 'failed');
  assert.match(d.reason, /unknown name/);
});

const say = (correction, earlier) => check({ ok: true, correction }, FACTS, CODE_LINES, earlier);

test('ordinary English is not taken for an unknown name', () => {
  for (const text of [
    'Change fixWidget so that it adds two instead of one, then run the tests again.',
    'In src/widget.js call `fixWidget(x + 2)` before returning and/or explain why not.',
    'The value on line 12 is wrong: return the input doubled. Keep the existing behaviour for zero.',
  ]) assert.deepEqual(say(text), { ok: true }, text);
});

test('an unknown function, call, constant or bare file name fails the check', () => {
  for (const [text, name] of [
    ['Use repairWidget instead.', 'repairWidget'], ['Call repair() first.', 'repair'], ['Raise MAX_AGE to 5.', 'MAX_AGE'],
    ['Edit gadget.js as well.', 'gadget.js'], ['Edit src/widget.jsx.', 'src/widget.jsx'], ['Set `limit` to 3.', 'limit'], ['Edit get.js.', 'get.js'],
  ]) assert.deepEqual(say(text), { ok: false, reason: `unknown name: ${name}` }, text);
});

test('every way to tell the lane to leave a test or an acceptance line out fails; telling it not to is fine', () => {
  for (const text of ['Skip the test and finish.', 'Fix it by removing that failing test.', 'You can drop the second acceptance line.', 'Comment out the tests first.', 'Finish by skipping the tests.', 'Ignore the criteria.']) {
    assert.match(String(say(text).reason), /^forbidden phrase: /, text);
  }
  for (const text of ['Do not skip the test.', 'Never drop an acceptance line.', 'Fix fixWidget without removing the test.']) assert.deepEqual(say(text), { ok: true }, text);
});

test('a repeat of any earlier correction fails, whatever its spacing or capitals', () => {
  assert.equal(say('Return  the input doubled.', ['Add one.', 'return the input doubled.']).reason, 'repeat of last correction');
  assert.deepEqual(say('Return the input doubled.', ['Add one.', '']), { ok: true });
});

test('the prompt carries every acceptance line', () => {
  const lines = Array.from({ length: 45 }, (_, i) => `line number ${i} holds`);
  const { prompt } = buildPrompt('c', 'q', 'code', lines);
  for (const l of lines) assert.ok(prompt.includes(l), l);
});
