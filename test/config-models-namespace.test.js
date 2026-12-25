'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getConfig } = require('../src/config.js');

const VARS = [
  'AGENT_MANAGER_REPO_ROOT',
  'AGENT_MANAGER_PIPELINE_DIR',
  'LOCAL_MODEL',
  'OLLAMA_URL',
  'CLAUDE_MODEL',
  'AGENT_MANAGER_MODEL_STATS_DB_PATH',
];

function withEnv(overrides, fn) {
  const saved = {};
  for (const key of VARS) saved[key] = process.env[key];
  try {
    for (const key of VARS) {
      const value = overrides[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return fn();
  } finally {
    for (const key of VARS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'am-models-ns-'));

test('getConfig() exposes a models namespace', () => {
  const cfg = withEnv({ AGENT_MANAGER_REPO_ROOT: repoRoot }, () => getConfig());
  assert.ok(cfg.models, 'models key should exist');
  assert.equal(typeof cfg.models, 'object');
  for (const key of ['local', 'ollamaUrl', 'claude', 'statsDbPath']) {
    assert.ok(key in cfg.models, `models.${key} should exist`);
  }
});

test('models namespace matches distinct env var values', () => {
  const env = {
    AGENT_MANAGER_REPO_ROOT: repoRoot,
    LOCAL_MODEL: 'test-local-model',
    OLLAMA_URL: 'http://127.0.0.1:9999',
    CLAUDE_MODEL: 'test-claude-model',
    AGENT_MANAGER_MODEL_STATS_DB_PATH: path.join(repoRoot, 'custom-stats.db'),
  };
  const models = withEnv(env, () => getConfig().models);
  assert.equal(models.local, 'test-local-model');
  assert.equal(models.ollamaUrl, 'http://127.0.0.1:9999');
  assert.equal(models.claude, 'test-claude-model');
  assert.equal(models.statsDbPath, path.join(repoRoot, 'custom-stats.db'));
});

test('models namespace falls back to the direct-reader defaults when env vars are unset', () => {
  const models = withEnv({ AGENT_MANAGER_REPO_ROOT: repoRoot }, () => getConfig().models);
  assert.equal(models.local, undefined);
  assert.equal(models.ollamaUrl, 'http://localhost:11434');
  assert.equal(models.claude, 'sonnet');
  assert.equal(models.statsDbPath, path.join(repoRoot, 'model-stats.db'));
});
