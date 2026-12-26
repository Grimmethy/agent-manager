'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { handleMergeNotice, identifyPluginsToRestart } = require('../src/wok/make-live.js');

// Silence the logger output the handler emits while the stubs are unimplemented.
const origWarn = console.warn;
const origInfo = console.info;
test.before(() => { console.warn = () => {}; console.info = () => {}; });
test.after(() => { console.warn = origWarn; console.info = origInfo; });

const event = {
  payload: {
    repo: 'agent-manager',
    newHead: 'abc123',
    changedPaths: ['src/pipeline/x.js'],
    restartNeeded: true,
  },
};

test('handleMergeNotice reports error, not applied, while checkout stubs are unimplemented', async () => {
  const result = await handleMergeNotice(event);
  assert.equal(result.action, 'error');
  assert.notEqual(result.action, 'applied');
  assert.equal(result.reason, 'live checkout unavailable');
});

test('handleMergeNotice error reasonDetail names the unimplemented step', async () => {
  const result = await handleMergeNotice(event);
  assert.match(result.reasonDetail, /not implemented/);
});

