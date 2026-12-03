'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { ConfigReadError, readRepoRoot } = require('./read-config.js');

const configPath = require.resolve('../config.js');
const originalEntry = require.cache[configPath];

function stubConfig(getConfig) {
  require.cache[configPath] = {
    id: configPath,
    filename: configPath,
    loaded: true,
    exports: { getConfig },
  };
}

afterEach(() => {
  if (originalEntry) require.cache[configPath] = originalEntry;
  else delete require.cache[configPath];
});

test('getConfig() throwing becomes ConfigReadError on field config.js', () => {
  stubConfig(() => { throw new Error('boom'); });
  assert.throws(() => readRepoRoot('myHelper'), (err) => {
    assert.ok(err instanceof ConfigReadError);
    assert.equal(err.field, 'config.js');
    assert.equal(err.helper, 'myHelper');
    assert.match(err.message, /boom/);
    return true;
  });
});

test('null or non-object config throws on field repoRoot', () => {
  for (const value of [null, undefined, 'str', 42]) {
    stubConfig(() => value);
    assert.throws(() => readRepoRoot('h'), (err) => {
      assert.ok(err instanceof ConfigReadError);
      assert.equal(err.field, 'repoRoot');
      return true;
    });
  }
});

test('config without repoRoot key throws on field repoRoot', () => {
  stubConfig(() => ({ pipelineDir: '/x' }));
  assert.throws(() => readRepoRoot('h'), (err) => {
    assert.ok(err instanceof ConfigReadError);
    assert.equal(err.field, 'repoRoot');
    return true;
  });
});

test('repoRoot undefined or null throws', () => {
  for (const value of [undefined, null]) {
    stubConfig(() => ({ repoRoot: value }));
    assert.throws(() => readRepoRoot('h'), (err) => err instanceof ConfigReadError && err.field === 'repoRoot');
  }
});

test('valid repoRoot is returned unchanged', () => {
  stubConfig(() => ({ repoRoot: 'some/root' }));
  assert.equal(readRepoRoot('h'), 'some/root');
});

test('empty-string repoRoot is returned (only undefined/null are rejected)', () => {
  stubConfig(() => ({ repoRoot: '' }));
  assert.equal(readRepoRoot('h'), '');
});

test('missing repoRoot error is not re-wrapped as a config.js load failure', () => {
  stubConfig(() => ({}));
  assert.throws(() => readRepoRoot('h'), (err) => {
    assert.equal(err.field, 'repoRoot');
    assert.match(err.message, /no repoRoot field/);
    return true;
  });
});

test('ConfigReadError shape with and without field', () => {
  const withField = new ConfigReadError('helperA', 'repoRoot', 'bad');
  assert.ok(withField instanceof Error);
  assert.equal(withField.name, 'ConfigReadError');
  assert.equal(withField.helper, 'helperA');
  assert.equal(withField.field, 'repoRoot');
  assert.equal(withField.message, '[helperA] bad (accessing "repoRoot")');

  const withoutField = new ConfigReadError('helperB', null, 'bad');
  assert.equal(withoutField.message, '[helperB] bad');
});
