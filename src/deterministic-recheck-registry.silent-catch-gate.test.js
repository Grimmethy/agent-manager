'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  gateSilentCatchBlock,
  getPreDispatchGate,
  getPreDispatchDismissalCounts,
  resetPreDispatchDismissalCounts,
} = require('./deterministic-recheck-registry.js');

// Case A: intent word only in the TRY body; catch is empty.
const CASE_A = 'try { writeState(x); // intentionally skipped on retry\n} catch (e) {}';
// Case B: catch holds code that merely contains the word 'ignore'.
const CASE_B = 'try { writeState(x); } catch (e) { const ignoreList = []; }';
// Case C: logging-only catch whose message contains 'continue' inside a string.
const CASE_C = "try { writeState(x); } catch (e) { console.warn('state write failed; will continue without it'); }";
// Case D: the only catch content is a comment that contains 'return'.
const CASE_D = 'try { writeState(x); } catch (e) { /* do not return */ }';

test('gate is registered under both keys', () => {
  assert.equal(getPreDispatchGate('silent-catch-block'), gateSilentCatchBlock);
  assert.equal(getPreDispatchGate('silent catch block'), gateSilentCatchBlock);
});

test('Case A: intent word only in try body with empty catch -> investigate', () => {
  resetPreDispatchDismissalCounts();
  assert.equal(gateSilentCatchBlock(CASE_A).verdict, 'investigate');
});

test('Case B: const ignoreList in catch is code, not intent -> investigate', () => {
  resetPreDispatchDismissalCounts();
  assert.equal(gateSilentCatchBlock(CASE_B).verdict, 'investigate');
});

test('Case C: logging-only catch containing continue in a string -> investigate', () => {
  resetPreDispatchDismissalCounts();
  assert.equal(gateSilentCatchBlock(CASE_C).verdict, 'investigate');
});

test('Case D: return only inside a catch comment -> investigate', () => {
  resetPreDispatchDismissalCounts();
  assert.equal(gateSilentCatchBlock(CASE_D).verdict, 'investigate');
});

test('intent comment inside the catch archives with ruleId', () => {
  resetPreDispatchDismissalCounts();
  const v = gateSilentCatchBlock('try { writeState(x); } catch (e) { // best-effort, state is advisory\n }');
  assert.equal(v.verdict, 'archive');
  assert.equal(v.ruleId, 'silent-catch-block');
});

test('return fallback inside the catch archives', () => {
  resetPreDispatchDismissalCounts();
  const v = gateSilentCatchBlock('try { writeState(x); } catch (e) { return null; }');
  assert.equal(v.verdict, 'archive');
  assert.equal(v.ruleId, 'silent-catch-block');
});

test('bare catch around a state write -> investigate', () => {
  resetPreDispatchDismissalCounts();
  assert.equal(gateSilentCatchBlock('try { writeState(x); } catch (e) {}').verdict, 'investigate');
});

test('missing try header -> investigate', () => {
  resetPreDispatchDismissalCounts();
  assert.equal(gateSilentCatchBlock('writeState(x); } catch (e) { return; }').verdict, 'investigate');
});

test('missing closing brace on catch -> investigate', () => {
  resetPreDispatchDismissalCounts();
  assert.equal(gateSilentCatchBlock('try { writeState(x); } catch (e) { return').verdict, 'investigate');
});

test('empty or non-string input throws TypeError', () => {
  assert.throws(() => gateSilentCatchBlock(''), TypeError);
  assert.throws(() => gateSilentCatchBlock(42), TypeError);
});

test('counter rises per archive, not on investigate, and resets to zero', () => {
  resetPreDispatchDismissalCounts();
  gateSilentCatchBlock('try { a(); } catch (e) { return; }');
  gateSilentCatchBlock('try { a(); } catch (e) { /* intentionally */ }');
  gateSilentCatchBlock(CASE_B);
  assert.deepEqual(getPreDispatchDismissalCounts(), { 'silent-catch-block': 2 });
  resetPreDispatchDismissalCounts();
  assert.deepEqual(getPreDispatchDismissalCounts(), {});
});

test('same snippet gives the same verdict before and after the counter changes', () => {
  resetPreDispatchDismissalCounts();
  const snippet = 'try { a(); } catch (e) { return; }';
  const before = gateSilentCatchBlock(snippet);
  gateSilentCatchBlock(snippet);
  const after = gateSilentCatchBlock(snippet);
  assert.deepEqual(after, before);
});
