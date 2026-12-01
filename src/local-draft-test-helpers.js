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
// tests don't clobber each other's state. When a second argument `subDirName` is
// provided, a subdirectory is created within the fixture and passed to `fn` (and
// used as the pipeline/repo root) so tests that write into the fixture get
// isolated state instead of leaking into each other.
function withFixtureRepo(fn, subDirName) {
  const dir = getFixtureDir();
  const workDir = subDirName
    ? fs.mkdirSync(path.join(dir, subDirName), { recursive: true }) || path.join(dir, subDirName)
    : dir;
  const prevPipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR;
  const prevRepoRoot = process.env.AGENT_MANAGER_REPO_ROOT;
  process.env.AGENT_MANAGER_REPO_ROOT = workDir;
  process.env.AGENT_MANAGER_PIPELINE_DIR = workDir;
  process.env.LOCAL_MODEL = 'test-local-model';
  delete process.env.AGENT_MANAGER_FORCE_PROVIDER;
  try {
    return fn(workDir);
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

// Neutralize real plugin loading so the hygiene stubs always win, regardless of
// what happens to be installed locally (plugins.json, AGENT_MANAGER_REGISTER_PATH).
// This mirrors the pattern used in src/local-draft.test.js to avoid "already
// registered" errors and divergent real-plugin behavior on machines with a real
// agent-manager-hygiene checkout.
function neutralizeRealPluginLoading() {
  const configModule = require('./config.js');
  if (!configModule.__hygieneStubsOnly) {
    configModule.ensureRegistered = () => {};
    configModule.__hygieneStubsOnly = true;
  }
}

// Register the hygiene sources as stubs so tests that exercise core draft behaviour
// (candidate-fulfillment retry, critique pass, split-response handling, tool-access
// gating, heartbeats, the arch_import zero-query skip) still have the sources
// available even though the real agent-manager-hygiene plugin has moved out of core.
function registerHygieneStubs() {
  neutralizeRealPluginLoading();
  const { registerTaskSource, updateTaskSource, getRegisteredSource } = require('./task-source-registry.js');
  const p = require('./prompts.js');
  const stub = (name, cfg, plan = p.archReviewPlanPrompt, impl = p.archReviewImplementPrompt) => {
    if (getRegisteredSource(name)) return;
    registerTaskSource(name, { priority: 80, next: () => null, ...cfg });
    updateTaskSource(name, { buildPlanPrompt: plan, buildImplementPrompt: impl });
  };
  stub('observability_review', { apply: () => ({ skipped: true }), advisoryProse: true });
  stub('observability_fix', { emptyApproval: true, candidateFulfillment: true, candidatesPath: () => require('./config.js').getConfig().observabilityFixCandidatesPath, candidateDocTitle: '# Observability Fix Candidates' });
  stub('arch_review', { emptyApproval: true, candidateFulfillment: true, candidatesPath: () => require('./config.js').getConfig().archReviewCandidatesPath, candidateDocTitle: '# Architecture Review Candidates', reasoningTier: 'high' });
  stub('arch_import', { emptyApproval: true, apply: () => ({ skipped: true }), harnessSearch: 'archImport', skipImplementWhenNoHarnessHits: true }, p.archImportPlanPrompt, p.archImportImplementPrompt);
  // arch_discovery -- a GENERATOR: emptyApproval but NOT candidateFulfillment (it has no
  // specific candidate to implement -- "found nothing" is a valid outcome).
  stub('arch_discovery', { emptyApproval: true, apply: () => ({ skipped: true }) }, p.archDiscoveryPlanPrompt, p.archDiscoveryImplementPrompt);

  // ADR-0022 Stage B/C: staleness-fastpath.js's deterministic recheck consults the
  // deterministic-recheck-registry instead of a hardcoded rule map, and agent-manager-hygiene
  // owns both the wiring and the real scanners now. Register a small "empty catch block"
  // matcher under silent-catch-block so tests that exercise the deterministic
  // short-circuit still work without a dependency on the (moved-out) real scanner.
  const { registerDeterministicRecheck, getDeterministicRecheck } = require('./deterministic-recheck-registry.js');
  if (!getDeterministicRecheck('observability_review')) {
    registerDeterministicRecheck('observability_review', {
      perFileRules: {
        'silent-catch-block': (text, relPath) => text.split('\n').flatMap((ln, i) => (
          /catch\s*(\([^)]*\))?\s*\{\s*\}/.test(ln) ? [{ file: relPath, line: i + 1, detail: 'empty catch block' }] : []
        )),
      },
    });
  }
}

// Reset all state that local-draft.js and its dependencies cache on module load so
// each test starts from a clean slate. Clears the task-source, deterministic-recheck,
// and model-profile registries, then purges and re-hydrates the require cache for
// task-sources.js, prompts.js, and local-draft.js (the latter because it registers
// its own sources and reads config at load time).
function resetDraftTestState() {
  const { clearRegistry } = require('./task-source-registry.js');
  clearRegistry();
  require('./deterministic-recheck-registry.js').clearDeterministicRecheckRegistry();
  const { clearModelProfileRegistry } = require('./model-profile-registry.js');
  clearModelProfileRegistry();
  delete require.cache[require.resolve('./task-sources.js')];
  delete require.cache[require.resolve('./prompts.js')];
  delete require.cache[require.resolve('./local-draft.js')];
  require('./task-sources.js'); // registers 'adhoc' and friends' base config
  require('./prompts.js'); // re-attaches buildPlanPrompt/buildImplementPrompt on top
}

module.exports = {
  getFixtureDir,
  withFixtureRepo,
  SEAM_NAME,
  fakeLocalCall,
  registerHygieneStubs,
  resetDraftTestState,
};
