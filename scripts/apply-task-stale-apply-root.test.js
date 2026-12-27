// Tests for the apply-clone selection in scripts/apply-task.sh:
//   APPLY_REPO="${AGENT_MANAGER_APPLY_REPO_ROOT:-$AGENT_MANAGER_REPO_ROOT}"
// and for the _pool_keys entry that saves and restores AGENT_MANAGER_APPLY_REPO_ROOT around the agent-manager.env
// source during a BORROWED pass. The block is extracted from the real script, its agent-manager.env path is pointed at a
// fixture file in a temp directory, and it runs under bash with a clean environment. Nothing touches a real checkout.
// Run: node --test scripts/apply-task-stale-apply-root.test.js
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const src = fs.readFileSync(path.join(__dirname, 'apply-task.sh'), 'utf8');
const ENV_LINE = 'ENV_FILE="${REPO_DIR}/agent-manager.env"';
const CHECK_LINE = 'if [[ -z "${AGENT_MANAGER_REPO_ROOT:-}" ]]; then';
const APPLY_RE = /^APPLY_REPO=.*$/m;
const ENV_IDX = src.indexOf(ENV_LINE);
const CHECK_IDX = src.indexOf(CHECK_LINE);
assert.ok(ENV_IDX >= 0, 'ENV_FILE assignment must exist in apply-task.sh');
assert.ok(CHECK_IDX > ENV_IDX, 'the AGENT_MANAGER_REPO_ROOT guard must follow the env-file source');
const BLOCK = src.slice(ENV_IDX, CHECK_IDX);
const APPLY_MATCH = src.match(APPLY_RE);
assert.ok(APPLY_MATCH, 'APPLY_REPO selection line must match the expected form');
const APPLY_LINE = APPLY_MATCH[0];

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-stale-root-'));
process.on('exit', () => fs.rmSync(WORK, { recursive: true, force: true }));

// Run the real selection block with a fixture env file. procEnv is the caller's environment (what a borrowed
// pass would already have exported); everything else is stripped so no real AGENT_MANAGER_* value can leak in.
function selectApplyRepo({ envFile, procEnv = {} }) {
  const dir = fs.mkdtempSync(path.join(WORK, 'case-'));
  const envPath = path.join(dir, 'agent-manager.env');
  fs.writeFileSync(envPath, envFile);
  const block = BLOCK.replace(ENV_LINE, `ENV_FILE="${envPath}"`);
  assert.notEqual(block, BLOCK, 'fixture env path must be substituted');
  const script = `${block}\n${APPLY_LINE}\nprintf '%s' "$APPLY_REPO"`;
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...procEnv },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

const MAIN = path.join(WORK, 'main-clone');
const APPLY = path.join(WORK, 'apply-clone');
const OTHER_MAIN = path.join(WORK, 'borrowed-main');
const OTHER_APPLY = path.join(WORK, 'borrowed-apply');
const ACTIVE_APPLY = path.join(WORK, 'active-apply');

test('AGENT_MANAGER_APPLY_REPO_ROOT set to a different path wins over AGENT_MANAGER_REPO_ROOT', () => {
  const got = selectApplyRepo({
    envFile: `AGENT_MANAGER_REPO_ROOT=${MAIN}\nAGENT_MANAGER_APPLY_REPO_ROOT=${APPLY}\n`,
  });
  assert.equal(got, APPLY);
  assert.notEqual(got, MAIN);
});

test('AGENT_MANAGER_APPLY_REPO_ROOT unset falls back to AGENT_MANAGER_REPO_ROOT', () => {
  const got = selectApplyRepo({ envFile: `AGENT_MANAGER_REPO_ROOT=${MAIN}\n` });
  assert.equal(got, MAIN);
});

test('AGENT_MANAGER_APPLY_REPO_ROOT set to an empty string falls back to AGENT_MANAGER_REPO_ROOT', () => {
  const got = selectApplyRepo({
    envFile: `AGENT_MANAGER_REPO_ROOT=${MAIN}\nAGENT_MANAGER_APPLY_REPO_ROOT=\n`,
  });
  assert.equal(got, MAIN);
});

test('borrowed pass keeps the borrowed AGENT_MANAGER_APPLY_REPO_ROOT across the agent-manager.env source', () => {
  const got = selectApplyRepo({
    envFile: `AGENT_MANAGER_REPO_ROOT=${MAIN}\nAGENT_MANAGER_APPLY_REPO_ROOT=${ACTIVE_APPLY}\n`,
    procEnv: {
      AGENT_MANAGER_BORROWING_FROM: 'other-project',
      AGENT_MANAGER_REPO_ROOT: OTHER_MAIN,
      AGENT_MANAGER_APPLY_REPO_ROOT: OTHER_APPLY,
    },
  });
  assert.equal(got, OTHER_APPLY);
});

test('borrowed pass with no borrowed apply root does not inherit the active project apply root', () => {
  const got = selectApplyRepo({
    envFile: `AGENT_MANAGER_REPO_ROOT=${MAIN}\nAGENT_MANAGER_APPLY_REPO_ROOT=${ACTIVE_APPLY}\n`,
    procEnv: {
      AGENT_MANAGER_BORROWING_FROM: 'other-project',
      AGENT_MANAGER_REPO_ROOT: OTHER_MAIN,
    },
  });
  assert.equal(got, OTHER_MAIN);
});
