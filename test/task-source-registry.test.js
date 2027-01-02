'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const SRC = __dirname + '/../src';
const TASK_SOURCE_REGISTRY = SRC + '/task-source-registry.js';
const CONFIG_JS = SRC + '/config.js';
const PIPELINE_HISTORY_JS = SRC + '/pipeline-history.js';
const READ_CONFIG_JS = SRC + '/lib/read-config.js';
const SOURCE_OWNER_GUARD_JS = SRC + '/source-owner-guard.js';

function clearRegistryCache() {
  delete require.cache[require.resolve(TASK_SOURCE_REGISTRY)];
}

function stubConfig(getConfig) {
  const mod = { exports: { getConfig } };
  require.cache[require.resolve(CONFIG_JS)] = mod;
}

function stubPipelineHistory(logPipelineEvent) {
  const mod = { exports: { logPipelineEvent } };
  require.cache[require.resolve(PIPELINE_HISTORY_JS)] = mod;
}

class StubConfigReadError extends Error {
  constructor(helper, field, message) {
    super(`[${helper}] ${message}${field ? ` (accessing "${field}")` : ''}`);
    this.name = 'ConfigReadError';
    this.helper = helper;
    this.field = field;
  }
}

function stubReadConfig(readRepoRootValue, ConfigReadErrorClass) {
  const mod = { exports: { ConfigReadError: ConfigReadErrorClass, readRepoRoot: readRepoRootValue } };
  require.cache[require.resolve(READ_CONFIG_JS)] = mod;
}

function stubOwnerAllows(ownerAllowsValue) {
  const mod = { exports: { ownerAllows: ownerAllowsValue } };
  require.cache[require.resolve(SOURCE_OWNER_GUARD_JS)] = mod;
}

function captureStderr() {
  const chunks = [];
  const orig = process.stderr.write;
  process.stderr.write = function (chunk) {
    chunks.push(String(chunk));
    return true;
  };
  return {
    chunks,
    restore() {
      process.stderr.write = orig;
    },
    text() {
      return chunks.join('');
    },
  };
}

test('pipelineDirForHistory: pipelineDir wins over env var', () => {
  stubConfig(() => ({ pipelineDir: '/pipelines', repoRoot: '/repo' }));
  let lastDir = null;
  stubPipelineHistory((dir) => { lastDir = dir; return true; });
  stubReadConfig(() => '/running', StubConfigReadError);
  stubOwnerAllows(() => false);
  const TSR = require(TASK_SOURCE_REGISTRY);
  TSR.registerTaskSource('test-src-1', {
    priority: 100,
    next: () => 'task',
    owners: ['/fake-owner'],
  });
  const src = TSR.getRegisteredSource('test-src-1');
  const result = src.next();
  assert.equal(result, null);
  assert.equal(lastDir, '/pipelines');
  clearRegistryCache();
});

test('pipelineDirForHistory: env var when pipelineDir absent', () => {
  stubConfig(() => ({ repoRoot: '/repo' }));
  const origEnv = process.env.AGENT_MANAGER_PIPELINE_DIR;
  process.env.AGENT_MANAGER_PIPELINE_DIR = '/env-pipe';
  let lastDir = null;
  stubPipelineHistory((dir) => { lastDir = dir; return true; });
  stubReadConfig(() => '/running', StubConfigReadError);
  stubOwnerAllows(() => false);
  const TSR = require(TASK_SOURCE_REGISTRY);
  TSR.registerTaskSource('test-src-2', {
    priority: 100,
    next: () => 'task',
    owners: ['/fake-owner'],
  });
  const src = TSR.getRegisteredSource('test-src-2');
  const result = src.next();
  assert.equal(result, null);
  assert.equal(lastDir, '/env-pipe');
  process.env.AGENT_MANAGER_PIPELINE_DIR = origEnv;
  clearRegistryCache();
});

test('pipelineDirForHistory: repoRoot when both absent', () => {
  stubConfig(() => ({ repoRoot: '/repo' }));
  const origEnv = process.env.AGENT_MANAGER_PIPELINE_DIR;
  delete process.env.AGENT_MANAGER_PIPELINE_DIR;
  let lastDir = null;
  stubPipelineHistory((dir) => { lastDir = dir; return true; });
  stubReadConfig(() => '/running', StubConfigReadError);
  stubOwnerAllows(() => false);
  const TSR = require(TASK_SOURCE_REGISTRY);
  TSR.registerTaskSource('test-src-3', {
    priority: 100,
    next: () => 'task',
    owners: ['/fake-owner'],
  });
  const src = TSR.getRegisteredSource('test-src-3');
  const result = src.next();
  assert.equal(result, null);
  assert.equal(lastDir, '/repo');
  if (origEnv !== undefined) process.env.AGENT_MANAGER_PIPELINE_DIR = origEnv;
  clearRegistryCache();
});

test('pipelineDirForHistory: ConfigReadError when nothing configured', () => {
  stubConfig(() => { throw new Error('config.js unreadable'); });
  const origEnv = process.env.AGENT_MANAGER_PIPELINE_DIR;
  delete process.env.AGENT_MANAGER_PIPELINE_DIR;
  stubPipelineHistory(() => true);
  stubReadConfig(() => '/running', StubConfigReadError);
  stubOwnerAllows(() => false);
  const captured = captureStderr();
  try {
    const TSR = require(TASK_SOURCE_REGISTRY);
    TSR.registerTaskSource('test-src-4', {
      priority: 100,
      next: () => 'task',
      owners: ['/fake-owner'],
    });
    const src = TSR.getRegisteredSource('test-src-4');
    const result = src.next();
    assert.equal(result, null);
    const text = captured.text();
    assert.match(text, /pipeline directory not configured/);
    assert.match(text, /config.js/);
  } finally {
    if (origEnv !== undefined) process.env.AGENT_MANAGER_PIPELINE_DIR = origEnv;
    captured.restore();
  }
  clearRegistryCache();
});

test('recordOwnerMismatch: counter increments only when logPipelineEvent returns true', () => {
  let callCount = 0;
  stubConfig(() => ({ pipelineDir: '/pipelines' }));
  stubPipelineHistory(() => { callCount++; return true; });
  stubReadConfig(() => '/running', StubConfigReadError);
  stubOwnerAllows(() => false);
  const captured = captureStderr();
  try {
    const TSR = require(TASK_SOURCE_REGISTRY);
    TSR.registerTaskSource('test-src-5', {
      priority: 100,
      next: () => 'task',
      owners: ['/fake-owner'],
    });
    const src = TSR.getRegisteredSource('test-src-5');
    const result = src.next();
    assert.equal(result, null);
    assert.equal(callCount, 1);
    assert.equal(captured.text(), '');
  } finally {
    captured.restore();
  }
  clearRegistryCache();
});

test('recordOwnerMismatch: false return writes stderr warning and does not increment counter', () => {
  let callCount = 0;
  stubConfig(() => ({ pipelineDir: '/pipelines' }));
  stubPipelineHistory(() => { callCount++; return false; });
  stubReadConfig(() => '/running', StubConfigReadError);
  stubOwnerAllows(() => false);
  const captured = captureStderr();
  try {
    const TSR = require(TASK_SOURCE_REGISTRY);
    TSR.registerTaskSource('test-src-6', {
      priority: 100,
      next: () => 'task',
      owners: ['/fake-owner'],
    });
    const src = TSR.getRegisteredSource('test-src-6');
    const result = src.next();
    assert.equal(result, null);
    assert.equal(callCount, 1);
    const text = captured.text();
    assert.match(text, /failed to write owner-mismatch event/);
    assert.match(text, /event NOT recorded/);
  } finally {
    captured.restore();
  }
  clearRegistryCache();
});

test('recordOwnerMismatch: thrown error writes stderr warning', () => {
  stubConfig(() => ({ pipelineDir: '/pipelines' }));
  stubPipelineHistory(() => { throw new Error('disk full'); });
  stubReadConfig(() => '/running', StubConfigReadError);
  stubOwnerAllows(() => false);
  const captured = captureStderr();
  try {
    const TSR = require(TASK_SOURCE_REGISTRY);
    TSR.registerTaskSource('test-src-7', {
      priority: 100,
      next: () => 'task',
      owners: ['/fake-owner'],
    });
    const src = TSR.getRegisteredSource('test-src-7');
    const result = src.next();
    assert.equal(result, null);
    const text = captured.text();
    assert.match(text, /error recording owner-mismatch event/);
    assert.match(text, /event NOT recorded/);
  } finally {
    captured.restore();
  }
  clearRegistryCache();
});

test('recordOwnerMismatch: ConfigReadError from pipelineDirForHistory writes stderr warning', () => {
  stubConfig(() => { throw new Error('config.js unreadable'); });
  const origEnv = process.env.AGENT_MANAGER_PIPELINE_DIR;
  delete process.env.AGENT_MANAGER_PIPELINE_DIR;
  stubPipelineHistory(() => { throw new Error('should not be called'); });
  stubReadConfig(() => '/running', StubConfigReadError);
  stubOwnerAllows(() => false);
  const captured = captureStderr();
  try {
    const TSR = require(TASK_SOURCE_REGISTRY);
    TSR.registerTaskSource('test-src-8', {
      priority: 100,
      next: () => 'task',
      owners: ['/fake-owner'],
    });
    const src = TSR.getRegisteredSource('test-src-8');
    const result = src.next();
    assert.equal(result, null);
    const text = captured.text();
    assert.match(text, /pipeline directory not configured/);
    assert.match(text, /event NOT recorded/);
  } finally {
    if (origEnv !== undefined) process.env.AGENT_MANAGER_PIPELINE_DIR = origEnv;
    captured.restore();
  }
  clearRegistryCache();
});
