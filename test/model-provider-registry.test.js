'use strict';

const test = require('node:test');
const assert = require('node:assert');
const mp = require('../src/model-provider.js');
const local = require('../src/local-client.js');
const claude = require('../src/claude-client.js');

const OLLAMA_DEFAULT = 'http://localhost:11434';
const claudeListed = (process.env.AGENT_MANAGER_CLAUDE_SOURCES || '')
  .split(',').map((s) => s.trim()).includes('claude');

test('providerFor: local and ornith route to the local module', () => {
  assert.strictEqual(mp.providerFor('local'), local);
  assert.strictEqual(mp.providerFor('ornith'), local);
});

test('providerFor: claude routes to claude only when listed in AGENT_MANAGER_CLAUDE_SOURCES', () => {
  assert.strictEqual(mp.providerFor('claude'), claudeListed ? claude : local);
});

test('labelFor: local and ornith return LOCAL_MODEL', () => {
  assert.strictEqual(mp.labelFor('local'), process.env.LOCAL_MODEL);
  assert.strictEqual(mp.labelFor('ornith'), process.env.LOCAL_MODEL);
});

test('labelFor: claude returns the claude label only when listed', () => {
  assert.strictEqual(
    mp.labelFor('claude'),
    claudeListed ? `claude:${process.env.CLAUDE_MODEL || 'sonnet'}` : process.env.LOCAL_MODEL,
  );
});

test('getEndpoint: local and ornith resolve to the Ollama endpoint', () => {
  const expected = process.env.OLLAMA_URL || OLLAMA_DEFAULT;
  assert.strictEqual(mp.getEndpoint('local'), expected);
  assert.strictEqual(mp.getEndpoint('ornith'), expected);
});

test('getEndpoint: claude and unknown sources return null; explicit override wins', () => {
  assert.strictEqual(mp.getEndpoint('claude'), null);
  assert.strictEqual(mp.getEndpoint('no-such-source'), null);
  assert.strictEqual(mp.getEndpoint('local', 'http://override:1'), 'http://override:1');
});

test('registry: seeded local entry exposes the local module', () => {
  assert.strictEqual(mp.getBackend('local').module, local);
});

test('registry: registerBackend followed by getBackend returns the same entry', () => {
  const entry = { module: {}, label: () => 'x', resolveEndpoint: () => null };
  mp.registerBackend('registry-test-entry', entry);
  assert.strictEqual(mp.getBackend('registry-test-entry'), entry);
});

test('registry: getBackend returns null for unknown names', () => {
  assert.strictEqual(mp.getBackend('no-such-backend'), null);
});
