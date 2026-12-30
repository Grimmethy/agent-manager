'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { deepDiveEnabled } = require('./deep-dive-switch');

test('deep dives are off by default and for an empty, false or unknown value', () => {
  for (const v of [undefined, '', 'false', '0', 'off', 'no', 'maybe', ' ']) {
    assert.equal(deepDiveEnabled({ AGENT_MANAGER_DEEP_DIVE_ENABLED: v }), false, String(v));
  }
  assert.equal(deepDiveEnabled({}), false);
  assert.equal(deepDiveEnabled(null), false);
});

test('true, 1, on and yes turn them on, any case and with spaces', () => {
  for (const v of ['true', 'TRUE', '1', 'on', 'On', 'yes', ' yes ']) {
    assert.equal(deepDiveEnabled({ AGENT_MANAGER_DEEP_DIVE_ENABLED: v }), true, v);
  }
});

test('the deep_dive source is registered with the switch as its gate, so it returns no task while off', () => {
  const src = fs.readFileSync(path.join(__dirname, 'task-sources.js'), 'utf8');
  const line = src.split('\n').find((l) => l.startsWith("registerTaskSource('deep_dive'"));
  assert.ok(line, 'deep_dive registration line');
  assert.match(line, /gate: \(\) => require\('\.\/deep-dive-switch\.js'\)\.deepDiveEnabled\(\)/);
});

test('with the switch off the registered deep_dive next() returns null without reading anything', () => {
  const saved = process.env.AGENT_MANAGER_DEEP_DIVE_ENABLED;
  delete process.env.AGENT_MANAGER_DEEP_DIVE_ENABLED;
  try {
    require('./task-sources.js');
    const entry = require('./task-source-registry.js').getRegisteredSource('deep_dive');
    assert.equal(entry.next(), null);
  } finally {
    if (saved !== undefined) process.env.AGENT_MANAGER_DEEP_DIVE_ENABLED = saved;
  }
});
