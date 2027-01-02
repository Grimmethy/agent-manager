'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerNode, reviewCapableMode } = require('./node-registry.js');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-registry-normalize-'));
  return { dir, env: { HOME: '/nonexistent-home', AGENT_MANAGER_NODES_DIR: dir } };
}
const spec = (over = {}) => ({ id: 'grimm', address: '192.168.40.83', cores: 4, ramGb: 15, gpu: 'RX 580', allowedProviders: ['claude-haiku'], concurrencyCap: 3, ...over });

test('registerNode stores reviewCapable shadow on the record', () => {
  const { env } = setup();
  const { record } = registerNode(spec({ capabilities: { reviewCapable: 'shadow' } }), env);
  assert.equal(record.capabilities.reviewCapable, 'shadow');
});

test('registerNode keeps the previous reviewCapable true when the new value is not recognised', () => {
  const { env } = setup();
  registerNode(spec({ capabilities: { reviewCapable: 'true' } }), env);
  const { record } = registerNode(spec({ capabilities: { reviewCapable: 'maybe' } }), env);
  assert.equal(record.capabilities.reviewCapable, 'true');
});

test('reviewCapableMode maps a stored shadow to shadow', () => {
  const registry = { grimm: { capabilities: { reviewCapable: 'shadow' } } };
  assert.equal(reviewCapableMode(registry, 'grimm'), 'shadow');
});
