'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const recheck = require('./derived-recheck.js');

// Fake code: no file, no network, no model.
const SRC = ['function alpha() {', '  const limit = 5;', '  return limit > 3;', '}', 'function beta(x) {', '  return x * 2;', '}'].join('\n');
const readFile = () => SRC;
const task = (title, rawText = '') => ({ title, promptContext: { rawText } });
const at3 = task('src/m.js:3 compares wrongly');
const excerpt = recheck.excerptFor(at3, readFile);

test('STILL_TRUE with a proof line copied from the excerpt is accepted', () => {
  const r = recheck.parseRecheck('VERDICT: STILL_TRUE\nPROOF: return limit > 3;', excerpt);
  assert.equal(r.verdict, 'STILL_TRUE');
  assert.equal(r.proof, 'return limit > 3;');
});

test('FIXED with a proof line copied from the excerpt is accepted', () => {
  const r = recheck.parseRecheck('VERDICT: FIXED\nPROOF: function beta(x) {', excerpt);
  assert.equal(r.verdict, 'FIXED');
  assert.equal(r.proof, 'function beta(x) {');
});

test('NOT_A_TASK returns the verdict with no proof', () => {
  const r = recheck.parseRecheck('VERDICT: NOT_A_TASK', excerpt);
  assert.equal(r.verdict, 'NOT_A_TASK');
  assert.equal(r.proof, null);
});

test('CANNOT_TELL returns the verdict with no proof', () => {
  const r = recheck.parseRecheck('VERDICT: CANNOT_TELL', excerpt);
  assert.equal(r.verdict, 'CANNOT_TELL');
  assert.equal(r.proof, null);
});

test('an invented proof line gives CANNOT_TELL', () => {
  const r = recheck.parseRecheck('VERDICT: STILL_TRUE\nPROOF: return limit > 99;', excerpt);
  assert.equal(r.verdict, 'CANNOT_TELL');
  assert.match(r.reason, /not a whole line/);
});

test('a proof that is only part of an excerpt line gives CANNOT_TELL', () => {
  const r = recheck.parseRecheck('VERDICT: FIXED\nPROOF: return limit', excerpt);
  assert.equal(r.verdict, 'CANNOT_TELL');
});

test('an unreadable, empty or unknown-verdict reply gives CANNOT_TELL', () => {
  assert.equal(recheck.parseRecheck('I think it is probably fine.', excerpt).verdict, 'CANNOT_TELL');
  assert.equal(recheck.parseRecheck('', excerpt).verdict, 'CANNOT_TELL');
  assert.equal(recheck.parseRecheck(null, excerpt).verdict, 'CANNOT_TELL');
  assert.equal(recheck.parseRecheck('VERDICT: MAYBE', excerpt).verdict, 'CANNOT_TELL');
});

test('a finding that names no file: no excerpt, no read, no model call, CANNOT_TELL', async () => {
  let reads = 0;
  const noFile = task('the loop is slow');
  assert.equal(recheck.excerptFor(noFile, () => { reads += 1; return SRC; }), null);
  assert.equal(reads, 0);
  let asks = 0;
  const r = await recheck.recheckFinding(noFile, { readFile, ask: () => { asks += 1; return 'VERDICT: FIXED\nPROOF: x'; } });
  assert.equal(r.verdict, 'CANNOT_TELL');
  assert.equal(asks, 0);
});

test('buildRecheckPrompt has the question, the four answers and the excerpt', () => {
  const p = recheck.buildRecheckPrompt(at3, excerpt);
  assert.match(p, /does this finding still hold/);
  for (const word of ['STILL_TRUE', 'FIXED', 'NOT_A_TASK', 'CANNOT_TELL']) assert.match(p, new RegExp(word));
  assert.ok(p.includes(excerpt.text));
});

test('VERDICTS lists exactly the four answers', () => {
  assert.deepEqual([...recheck.VERDICTS].sort(), ['CANNOT_TELL', 'FIXED', 'NOT_A_TASK', 'STILL_TRUE']);
});

test('with no line named, excerptFor centres on the named identifier', () => {
  const ex = recheck.excerptFor(task('src/m.js is wrong in `beta` handling'), readFile);
  assert.ok(ex);
  assert.ok(ex.text.includes('function beta(x) {'));
  assert.ok(ex.from <= 5 && 5 <= ex.to);
});

test('no line and no identifier found in the file: excerptFor is null, not the top of the file', async () => {
  const gone = task('src/m.js is wrong about `gamma`');
  assert.equal(recheck.excerptFor(gone, readFile), null);
  const r = await recheck.recheckFinding(gone, { readFile, ask: () => 'VERDICT: FIXED\nPROOF: function alpha() {' });
  assert.equal(r.verdict, 'CANNOT_TELL');
});

test('a rejected model call gives CANNOT_TELL with the reason the model call failed', async () => {
  const r = await recheck.recheckFinding(at3, { readFile, ask: () => Promise.reject(new Error('down')) });
  assert.equal(r.verdict, 'CANNOT_TELL');
  assert.equal(r.reason, 'the model call failed');
});

test('a promised reply is awaited and parsed', async () => {
  const r = await recheck.recheckFinding(at3, { readFile, ask: async () => 'VERDICT: FIXED\nPROOF: function beta(x) {' });
  assert.equal(r.verdict, 'FIXED');
});
