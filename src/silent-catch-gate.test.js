'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');

const {
  gateSilentCatchBlock,
  getPreDispatchGate,
  getPreDispatchDismissalCounts,
  resetPreDispatchDismissalCounts,
} = require('./deterministic-recheck-registry');

beforeEach(() => {
  resetPreDispatchDismissalCounts();
});

describe('silent-catch-block pre-dispatch gate', () => {
  it('investigates a bare empty catch around a history write without dismissing it', () => {
    const before = getPreDispatchDismissalCounts();
    const snippet = [
      'try {',
      '  appendHistory(task, event);',
      '} catch (e) {}',
    ].join('\n');

    const v = gateSilentCatchBlock(snippet);
    assert.equal(v.verdict, 'investigate');
    assert.deepEqual(getPreDispatchDismissalCounts(), before);
  });

  it('investigates a snippet missing its closing brace without dismissing it', () => {
    const before = getPreDispatchDismissalCounts();
    const snippet = [
      'try {',
      '  appendHistory(task, event);',
      '} catch (e) {',
      '  // ignore: best-effort history write',
    ].join('\n');

    const v = gateSilentCatchBlock(snippet);
    assert.equal(v.verdict, 'investigate');
    assert.deepEqual(getPreDispatchDismissalCounts(), before);
  });

  it('investigates a snippet missing its try header without dismissing it', () => {
    const before = getPreDispatchDismissalCounts();
    const snippet = [
      '  appendHistory(task, event);',
      '} catch (e) {',
      '  // ignore: best-effort history write',
      '}',
    ].join('\n');

    const v = gateSilentCatchBlock(snippet);
    assert.equal(v.verdict, 'investigate');
    assert.deepEqual(getPreDispatchDismissalCounts(), before);
  });

  it('archives a complete try/catch with an intent comment and increments the counter', () => {
    const before = getPreDispatchDismissalCounts()['silent-catch-block'] || 0;
    const snippet = [
      'try {',
      '  warmCache(key);',
      '} catch (e) {',
      '  // ignore: cache warm is best-effort',
      '}',
    ].join('\n');

    const v = gateSilentCatchBlock(snippet);
    assert.equal(v.verdict, 'archive');
    assert.equal(v.ruleId, 'silent-catch-block');
    assert.equal(getPreDispatchDismissalCounts()['silent-catch-block'], before + 1);
  });

  it('investigates an intent word that appears only before the try, with an empty catch, without dismissing it', () => {
    const before = getPreDispatchDismissalCounts();
    const snippet = [
      '// intentionally skipped',
      'try {',
      '  appendHistory(task, event);',
      '} catch (e) {}',
    ].join('\n');

    const v = gateSilentCatchBlock(snippet);
    assert.equal(v.verdict, 'investigate');
    assert.deepEqual(getPreDispatchDismissalCounts(), before);
  });

  it('registers a function for silent-catch-block, sync-io-in-loop and sequential-await-in-loop', () => {
    assert.equal(typeof getPreDispatchGate('silent-catch-block'), 'function');
    assert.equal(typeof getPreDispatchGate('sync-io-in-loop'), 'function');
    assert.equal(typeof getPreDispatchGate('sequential-await-in-loop'), 'function');
  });
});
