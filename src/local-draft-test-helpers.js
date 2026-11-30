'use strict';

// Shared test helpers for local-draft.js tests.
//
// This module centralizes the fixture setup and stubs used across the local-draft
// test suite so individual tests don't each rebuild the same temp repo and stubs.
// The fixture is built once (on first require) and exported read-only -- tests
// receive the same `dir` handle every time, which keeps test isolation via the
// per-test env var resets inside withFixtureRepo while avoiding repeated mkdtemp
// overhead for suites that run many small tests.
//
// The Ollama probe stub is exported under the seam name the profile recorded
// (`localCall`). If a future profile change renames the seam, only this module
// needs to update -- test files keep using the same exported symbol.

const fs = require('fs');
const os = require('os');
const path = require('path');

// Build the temp fixture once, read-only after first call.
let cachedFixture = null;

function buildFixture() {
  if (cachedFixture) return cachedFixture;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-draft-test-helper-'));
  cachedFixture = { dir };
  return cachedFixture;
}

// Read-only fixture accessor -- returns the same dir handle on every call.
function getFixtureDir() {
  return buildFixture().dir;
}

// withFixtureRepo: sets up env vars and a temp pipeline dir for a test, runs fn,
// then tears down. The fixture dir itself is reused across calls (read-only after
// first build), but each invocation gets a fresh AGENT_MANAGER_PIPELINE_DIR so
// tests don't clobber each other's state.
function withFixtureRepo(fn) {
  const dir = getFixtureDir();
  const prevPipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR;
  const prevRepoRoot = process.env.AGENT_MANAGER_REPO_ROOT;
  process.env.AGENT_MANAGER_REPO_ROOT = dir;
  process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
  process.env.LOCAL_MODEL = 'test-local-model';
  delete process.env.AGENT_MANAGER_FORCE_PROVIDER;
  try {
    return fn(dir);
  } finally {
    if (prevPipelineDir !== undefined) {
      process.env.AGENT_MANAGER_PIPELINE_DIR = prevPipelineDir;
    } else {
      delete process.env.AGENT_MANAGER_PIPELINE_DIR;
    }
    if (prevRepoRoot !== undefined) {
      process.env.AGENT_MANAGER_REPO_ROOT = prevRepoRoot;
    } else {
      delete process.env.AGENT_MANAGER_REPO_ROOT;
    }
  }
}

// The seam name the profile recorded for the Ollama probe injection point.
// Tests inject a stub here via `draftTask(task, { localCall: myStub })`.
const SEAM_NAME = 'localCall';

// Stub for the Ollama probe at the recorded seam. Returns a minimal successful
// response shape that clears the plan pass's basic validation (non-empty response,
// no degenerate flag).
function fakeLocalCall(response = 'Plan: do the thing\n\n1. Step one\n2. Step two') {
  return async () => ({ response, degenerate: null, attempts: 1 });
}

module.exports = {
  getFixtureDir,
  withFixtureRepo,
  SEAM_NAME,
  fakeLocalCall,
};
