'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { readProjectRegistry, readProjectRegistryStrict } = require('./apply-group-a-brain-dump.js');

const ENV = 'AGENT_MANAGER_PROJECTS_REGISTRY_PATH';

function withRegistry(contents, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-test-'));
  const file = path.join(dir, 'projects.json');
  const prev = process.env[ENV];
  process.env[ENV] = file;
  try {
    if (contents !== undefined) fs.writeFileSync(file, contents);
    return fn(file);
  } finally {
    if (prev === undefined) delete process.env[ENV];
    else process.env[ENV] = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('strict reader returns [] when the registry file does not exist', () => {
  withRegistry(undefined, () => {
    assert.deepEqual(readProjectRegistryStrict(), []);
  });
});

test('strict reader returns the array for a valid registry', () => {
  withRegistry('[{"label":"a","repoRoot":"/x"}]', () => {
    assert.deepEqual(readProjectRegistryStrict(), [{ label: 'a', repoRoot: '/x' }]);
  });
});

test('strict reader throws with the path for malformed JSON', () => {
  withRegistry('{not json', (file) => {
    assert.throws(() => readProjectRegistryStrict(), (err) => err.message.includes(file));
  });
});

test('strict reader throws with the path for a non-array JSON value', () => {
  withRegistry('{"label":"a"}', (file) => {
    assert.throws(() => readProjectRegistryStrict(), (err) => err.message.includes(file));
  });
});

test('lenient reader still returns [] for malformed JSON', () => {
  withRegistry('{not json', () => {
    assert.deepEqual(readProjectRegistry(), []);
  });
});
