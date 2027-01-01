'use strict';

// What a test run of drafted code is given: what a test needs, never the caller's environment (keys, settings and live paths stay out).
// Like agent-manager-pipeline-ops src/branch-suite.js testEnv, without CI: the base run must not be stricter than the branch run (src/review-verify.js sandboxEnv). The Python twin is python/dashboard/drafted_env.py.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLOSED_MODEL_URL = 'http://127.0.0.1:9';   // nothing listens: a test without its stub fails instead of using the card

// home: a scratch folder the caller owns and removes. It stands for HOME and both repo roots; TMPDIR and the pipeline folder are inside it.
function testEnv(home, source = process.env) {
  const env = { PATH: source.PATH || '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', OLLAMA_URL: CLOSED_MODEL_URL };
  if (!home) return env;
  const tmp = path.join(home, 'tmp');
  if (fs.existsSync(home)) {
    fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n\tname = drafted-test\n\temail = drafted-test@localhost\n');
  }
  return { ...env, HOME: home, TMPDIR: tmp, AGENT_MANAGER_REPO_ROOT: home, AGENT_MANAGER_APPLY_REPO_ROOT: home, AGENT_MANAGER_PIPELINE_DIR: path.join(home, 'pipeline') };
}

// -> fn(env), with a fresh scratch home that is removed afterwards.
function withTestEnv(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'drafted-test-'));
  try { return fn(testEnv(home)); } finally { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ } }
}

module.exports = { testEnv, withTestEnv, CLOSED_MODEL_URL };
