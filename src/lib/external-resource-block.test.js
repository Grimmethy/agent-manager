'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyExternalBlock,
  classifyPlannedOps,
  retryGuidanceFor,
} = require('./external-resource-block.js');

const CONFIG = {
  resources: {
    'create-remote-repo': { resource: 'remote git repository', owner: 'example-owner' },
    'no-owner-op': { resource: 'some resource' },
  },
};

// Literal shape of the producer text in src/local-agentic-write-draft.js:806.
const producerText = (key) =>
  `task requires external-state operation (${key}) that the local sandbox cannot perform -- needs a human to provision the resource first.`;

test('classifyExternalBlock: mapped operation returns configured resource and owner', () => {
  assert.deepEqual(
    classifyExternalBlock(producerText('create-remote-repo'), CONFIG),
    { kind: 'needs-provision', resource: 'remote git repository', owner: 'example-owner' },
  );
});

test('classifyExternalBlock: missing owner resolves to unassigned', () => {
  assert.deepEqual(
    classifyExternalBlock(producerText('no-owner-op'), CONFIG),
    { kind: 'needs-provision', resource: 'some resource', owner: 'unassigned' },
  );
});

test('classifyExternalBlock: unmapped key resolves to unknown and unassigned', () => {
  assert.deepEqual(
    classifyExternalBlock(producerText('not-in-config'), CONFIG),
    { kind: 'needs-provision', resource: 'unknown', owner: 'unassigned' },
  );
});

test('classifyExternalBlock: text without the phrase returns null', () => {
  assert.equal(classifyExternalBlock('tests are failing on the main branch', CONFIG), null);
  assert.equal(classifyExternalBlock('', CONFIG), null);
  assert.equal(classifyExternalBlock(undefined, CONFIG), null);
});

test('classifyExternalBlock: undefined config and prototype keys do not throw', () => {
  assert.deepEqual(
    classifyExternalBlock(producerText('create-remote-repo'), undefined),
    { kind: 'needs-provision', resource: 'unknown', owner: 'unassigned' },
  );
  assert.deepEqual(
    classifyExternalBlock(producerText('constructor'), CONFIG),
    { kind: 'needs-provision', resource: 'unknown', owner: 'unassigned' },
  );
});

test('classifyPlannedOps: ordinary ops are local', () => {
  assert.equal(classifyPlannedOps([{ key: 'write-file' }, 'read-file'], CONFIG), 'local');
  assert.equal(classifyPlannedOps([], CONFIG), 'local');
});

test('classifyPlannedOps: mapped op returns needs-provision', () => {
  assert.deepEqual(
    classifyPlannedOps([{ key: 'write-file' }, { key: 'no-owner-op' }], CONFIG),
    { kind: 'needs-provision', resource: 'some resource', owner: 'unassigned' },
  );
});

test('classifyPlannedOps: unmapped create-remote-repo still needs provision', () => {
  assert.deepEqual(
    classifyPlannedOps([{ operation: 'create-remote-repo' }], undefined),
    { kind: 'needs-provision', resource: 'unknown', owner: 'unassigned' },
  );
});

test('retryGuidanceFor: never recommends a different approach or a sandbox-impossible method', () => {
  const cases = [
    { resource: 'remote git repository', owner: 'example-owner' },
    { resource: 'unknown', owner: 'unassigned' },
    { resource: 'remote git repository', owner: 'example-owner', previousReason: 'take a different approach' },
    undefined,
  ];
  for (const c of cases) {
    const text = retryGuidanceFor(c);
    assert.equal(typeof text, 'string');
    assert.ok(!text.includes('take a different approach'));
    assert.ok(!/gh |git remote|curl|api\//.test(text));
  }
});

test('retryGuidanceFor: unassigned owner asks for an owner to be set', () => {
  assert.match(retryGuidanceFor({ resource: 'unknown', owner: 'unassigned' }), /no owner is assigned/);
});
