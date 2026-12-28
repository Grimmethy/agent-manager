const { test } = require('node:test');
const assert = require('node:assert/strict');
const { nodeReviewMode, isReviewCapable } = require('./node-capabilities');
const { reviewCapableMode } = require('./node-registry');

const registryWith = (caps) => ({ 'node-a': { id: 'node-a', capabilities: caps } });

test('nodeReviewMode is off when reviewCapable is absent', () => {
  assert.equal(nodeReviewMode('node-a', registryWith({})), 'off');
});

test('nodeReviewMode is off when reviewCapable is "false"', () => {
  assert.equal(nodeReviewMode('node-a', registryWith({ reviewCapable: 'false' })), 'off');
});

test('nodeReviewMode is shadow when reviewCapable is "true"', () => {
  assert.equal(nodeReviewMode('node-a', registryWith({ reviewCapable: 'true' })), 'shadow');
});

test('nodeReviewMode equals reviewCapableMode for the same inputs', () => {
  for (const caps of [{}, { reviewCapable: 'false' }, { reviewCapable: 'true' }]) {
    const registry = registryWith(caps);
    assert.equal(nodeReviewMode('node-a', registry), reviewCapableMode(registry, 'node-a'));
  }
});

test('isReviewCapable still reads reviewCapable === "true"', () => {
  const env = { AGENT_MANAGER_NODES_DIR: require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'nodecaps-')) };
  require('node:fs').writeFileSync(require('node:path').join(env.AGENT_MANAGER_NODES_DIR, 'nodes.json'), JSON.stringify(registryWith({ reviewCapable: 'true' })));
  assert.equal(isReviewCapable('node-a', env), true);
});
