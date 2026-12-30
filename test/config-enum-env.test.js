'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseEnumEnv } = require('../src/config.js');

const ENV_NAME = 'AGENT_MANAGER_TEST_ENUM_VAR';
const ALLOWED = ['alpha', 'beta', 'gamma'];
const FALLBACK = 'default-value';

function withEnv(key, value, fn) {
  const original = process.env[key];
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    if (original === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = original;
    }
  }
}

test('returns the env value when it matches an allowed entry', () => {
  const result = withEnv(ENV_NAME, 'beta', () => parseEnumEnv(ENV_NAME, ALLOWED, FALLBACK));
  assert.equal(result, 'beta');
});

test('returns the env value for any allowed entry (case-insensitive)', () => {
  assert.equal(
    withEnv(ENV_NAME, 'ALPHA', () => parseEnumEnv(ENV_NAME, ALLOWED, FALLBACK)),
    'alpha',
  );
  assert.equal(
    withEnv(ENV_NAME, 'Gamma', () => parseEnumEnv(ENV_NAME, ALLOWED, FALLBACK)),
    'gamma',
  );
});

test('returns fallback when env var is unset and emits no warning', () => {
  let warned = false;
  const origWarn = console.warn;
  console.warn = (..._args) => { warned = true; };
  try {
    const result = withEnv(ENV_NAME, undefined, () => parseEnumEnv(ENV_NAME, ALLOWED, FALLBACK));
    assert.equal(result, FALLBACK);
    assert.equal(warned, false, 'console.warn should not be called for unset variables');
  } finally {
    console.warn = origWarn;
  }
});

test('returns fallback when env var is empty string and emits no warning', () => {
  let warned = false;
  const origWarn = console.warn;
  console.warn = (..._args) => { warned = true; };
  try {
    const result = withEnv(ENV_NAME, '', () => parseEnumEnv(ENV_NAME, ALLOWED, FALLBACK));
    assert.equal(result, FALLBACK);
    assert.equal(warned, false, 'console.warn should not be called for empty string');
  } finally {
    console.warn = origWarn;
  }
});

test('returns fallback for invalid value and emits exactly one warning naming the variable', () => {
  let warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    const result = withEnv(ENV_NAME, 'maybe', () => parseEnumEnv(ENV_NAME, ALLOWED, FALLBACK));
    assert.equal(result, FALLBACK);
    assert.equal(warnings.length, 1, `expected exactly one warning, got ${warnings.length}: ${JSON.stringify(warnings)}`);
    assert.match(warnings[0], /AGENT_MANAGER_TEST_ENUM_VAR/, 'warning should name the env var');
    assert.match(warnings[0], /alpha/, 'warning should list accepted values');
    assert.match(warnings[0], /default-value/, 'warning should name the fallback');
  } finally {
    console.warn = origWarn;
  }
});

test('returns env value when set to case-insensitive match of allowed entry', () => {
  const result = withEnv(ENV_NAME, 'ON', () => parseEnumEnv(ENV_NAME, ['on', 'off'], 'off'));
  assert.equal(result, 'on');
});

test('returns fallback for another invalid value and emits exactly one warning', () => {
  let warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    const result = withEnv(ENV_NAME, 'YES', () => parseEnumEnv(ENV_NAME, ['on', 'off'], 'off'));
    assert.equal(result, 'off');
    assert.equal(warnings.length, 1, `expected exactly one warning, got ${warnings.length}`);
    assert.match(warnings[0], /AGENT_MANAGER_TEST_ENUM_VAR/, 'warning should name the env var');
  } finally {
    console.warn = origWarn;
  }
});

test('returns env value when set to the fallback value and it is in the allowed list', () => {
  const result = withEnv(ENV_NAME, 'default-value', () => parseEnumEnv(ENV_NAME, ALLOWED, FALLBACK));
  assert.equal(result, 'default-value');
});

test('trims whitespace before matching', () => {
  const result = withEnv(ENV_NAME, '  beta  ', () => parseEnumEnv(ENV_NAME, ALLOWED, FALLBACK));
  assert.equal(result, 'beta');
});
