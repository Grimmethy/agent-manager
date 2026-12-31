// Intake bind status on the registry heartbeat: stored on the node record as intake.status.
// Uses a temp nodes directory as the fake store. Binds no port, starts no server, never reaches another machine.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { recordHeartbeat, loadNodes } = require('./node-registry.js');

const NODE_ID = 'node-a';

function fakeStore(record) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-intake-status-'));
  const env = { AGENT_MANAGER_NODES_DIR: dir };
  const nodes = { [record.id]: record };
  fs.writeFileSync(path.join(dir, 'nodes.json'), JSON.stringify(nodes));
  return { env, dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function seedRecord(extra = {}) {
  return {
    id: NODE_ID,
    address: '',
    cores: 4,
    ramGb: 15,
    gpu: 'RX 580',
    allowedProviders: ['claude-haiku'],
    concurrencyCap: 3,
    pauseRules: [],
    lastSeen: '2026-12-25T10:00:00.000Z',
    lastAddress: '',
    state: 'up',
    load: 0,
    freeRamGb: 10,
    paused: false,
    ...extra,
  };
}

const NOW = Date.parse('2026-12-25T10:01:00.000Z');

test('heartbeat with intake.status bind-failed is stored on the node record', () => {
  const store = fakeStore(seedRecord());
  try {
    recordHeartbeat(
      {
        id: NODE_ID,
        state: 'up',
        paused: false,
        intake: { status: 'bind-failed', host: '192.0.2.40', port: 7472, timestamp: '2026-12-25T10:01:00.000Z' },
      },
      store.env,
      NOW,
    );
    const stored = loadNodes(store.env)[NODE_ID];
    assert.equal(stored.intake.status, 'bind-failed');
  } finally {
    store.cleanup();
  }
});

test('heartbeat with an unknown intake status keeps the previous intake value', () => {
  const store = fakeStore(seedRecord({ intake: { status: 'listening' } }));
  try {
    recordHeartbeat(
      { id: NODE_ID, state: 'up', paused: false, intake: { status: 'something-else' } },
      store.env,
      NOW,
    );
    assert.equal(loadNodes(store.env)[NODE_ID].intake.status, 'listening');
  } finally {
    store.cleanup();
  }
});

test('heartbeat with intake.status listening replaces a stored bind-failed status', () => {
  const store = fakeStore(seedRecord({ intake: { status: 'bind-failed' } }));
  try {
    recordHeartbeat(
      { id: NODE_ID, state: 'up', paused: false, intake: { status: 'listening', host: '192.0.2.40', port: 7472 } },
      store.env,
      NOW,
    );
    assert.equal(loadNodes(store.env)[NODE_ID].intake.status, 'listening');
  } finally {
    store.cleanup();
  }
});

test('stored intake keeps only the status, not the host, port or timestamp', () => {
  const store = fakeStore(seedRecord());
  try {
    recordHeartbeat(
      {
        id: NODE_ID,
        state: 'up',
        paused: false,
        intake: { status: 'bind-failed', host: '192.0.2.40', port: 7472, timestamp: '2026-12-25T10:01:00.000Z' },
      },
      store.env,
      NOW,
    );
    assert.deepEqual(loadNodes(store.env)[NODE_ID].intake, { status: 'bind-failed' });
  } finally {
    store.cleanup();
  }
});

test('an unknown intake status with no previous intake stores no intake', () => {
  const store = fakeStore(seedRecord());
  try {
    recordHeartbeat(
      { id: NODE_ID, state: 'up', paused: false, intake: { status: 'something-else' } },
      store.env,
      NOW,
    );
    assert.equal(loadNodes(store.env)[NODE_ID].intake, undefined);
  } finally {
    store.cleanup();
  }
});

test('a heartbeat without an intake field leaves the stored intake alone', () => {
  const store = fakeStore(seedRecord({ intake: { status: 'listening' } }));
  try {
    recordHeartbeat({ id: NODE_ID, state: 'up', paused: false }, store.env, NOW);
    assert.equal(loadNodes(store.env)[NODE_ID].intake.status, 'listening');
  } finally {
    store.cleanup();
  }
});
