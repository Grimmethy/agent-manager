'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { readWakeMac } = require('./wok-recover.js');

const KEY = 'AGENT_MANAGER_WAKE_MAC';

function withEnv(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, KEY);
  const prev = process.env[KEY];
  if (value === undefined) delete process.env[KEY];
  else process.env[KEY] = value;
  try {
    fn();
  } finally {
    if (had) process.env[KEY] = prev;
    else delete process.env[KEY];
  }
}

test('returns the trimmed value', () => {
  withEnv('  a8:a1:59:91:3e:fa  ', () => {
    assert.strictEqual(readWakeMac(), 'a8:a1:59:91:3e:fa');
  });
});

test('returns undefined when unset', () => {
  withEnv(undefined, () => {
    assert.strictEqual(readWakeMac(), undefined);
  });
});

test('returns undefined when empty', () => {
  withEnv('', () => {
    assert.strictEqual(readWakeMac(), undefined);
  });
});

test('returns undefined when whitespace-only', () => {
  withEnv('   ', () => {
    assert.strictEqual(readWakeMac(), undefined);
  });
});

test('reads the variable on each call', () => {
  withEnv('a8:a1:59:91:3e:fa', () => {
    assert.strictEqual(readWakeMac(), 'a8:a1:59:91:3e:fa');
    process.env[KEY] = '00:11:22:33:44:55';
    assert.strictEqual(readWakeMac(), '00:11:22:33:44:55');
  });
});
