'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { usageHeaders, consumerFor, isValidConsumer } = require('../src/usage-headers.js');

test('every consumer form is accepted', () => {
  for (const c of ['lane:worker-cloud', 'review', 'loop:lane-health', 'terminal', 'chat', 'other:thing']) {
    assert.equal(usageHeaders({ consumer: c })['X-AM-Consumer'], c);
  }
});

test('consumerFor builds the closed forms and rejects unknown kinds', () => {
  assert.equal(consumerFor('lane', 'w1'), 'lane:w1');
  assert.equal(consumerFor('review'), 'review');
  assert.equal(consumerFor('loop', 'x y'), 'loop:x-y');
  assert.throws(() => consumerFor('bogus', 'x'));
});

test('invalid consumer throws', () => {
  assert.throws(() => usageHeaders({ consumer: 'whatever' }));
  assert.equal(isValidConsumer('lane:'), false);
});

test('task id and class present or omitted', () => {
  const full = usageHeaders({ consumer: 'chat', taskId: 't-1', taskClass: 'adhoc' });
  assert.deepEqual(full, { 'X-AM-Consumer': 'chat', 'X-AM-Task-Class': 'adhoc', 'X-AM-Task-Id': 't-1' });
  const bare = usageHeaders({ consumer: 'chat' });
  assert.deepEqual(Object.keys(bare), ['X-AM-Consumer']);
  assert.ok(!Object.values(usageHeaders({ consumer: 'chat', taskId: null })).includes('undefined'));
});

test('consumer is inferred from source / lane env, fresh object each call', () => {
  assert.equal(usageHeaders({ source: 'chat' })['X-AM-Consumer'], 'chat');
  assert.equal(usageHeaders({ source: 'x', env: { AGENT_MANAGER_INSTANCE_ID: 'worker-1' } })['X-AM-Consumer'], 'lane:worker-1');
  assert.equal(usageHeaders({ source: 'x', env: {} })['X-AM-Consumer'], 'other:x');
  assert.notEqual(usageHeaders({ consumer: 'chat' }), usageHeaders({ consumer: 'chat' }));
});

// Guard: a module that talks to the gateway must use the helper.
const ALLOW = {
  'usage-headers.js': 'the helper itself',
  'ollama-http.js': 'transport; merges whatever headers callers pass',
  'gateway-budget.js': 'mentions the gateway URL in a comment only (reads the meter)',
  'ollama-health.js': 'GET /api/tags health pre-flight, no generation or spend',
  'model-provider.js': 'selects between local-client and claude-client, which stamp themselves',
  'local-draft.js': 'unused postJson import; its model calls go through local-client, which stamps',
  'research-agentic-draft.js': 'calls claude-client.call, which stamps',
};

test('every gateway-calling module references usage-headers', () => {
  const dir = path.join(__dirname, '..', 'src');
  const bad = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.js') || f.endsWith('.test.js') || ALLOW[f]) continue;
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    const callsGateway = /127\.0\.0\.1:745\d/.test(src) || /require\('\.\/(claude-client|ollama-http)(\.js)?'\)/.test(src);
    if (callsGateway && !src.includes('usage-headers')) bad.push(f);
  }
  assert.deepEqual(bad, [], `modules calling the gateway without usage-headers: ${bad.join(', ')}`);
});
