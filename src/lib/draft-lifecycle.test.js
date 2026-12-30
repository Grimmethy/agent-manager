'use strict';

// FF-2: the Claude pause mechanism is removed from the pipeline, and research_task drafting
// still requires both AGENT_MANAGER_CLAUDE_SOURCES and CLAUDE_CODE_OAUTH_TOKEN.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { researchClaudeStatus } = require('./draft-lifecycle.js');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// Forbidden names are built by concatenation so this file never contains them literally.
const PAUSE_PARAM = 'isClaude' + 'PausedFn';
const PAUSE_FN = 'get_claude' + '_paused';
const PAUSE_MODULE = 'claude' + '-pause.js';

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test('the pause module file is deleted', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'src', PAUSE_MODULE)), false);
});

test('the pause shell helper is removed from agent-manager-common.sh', () => {
  assert.equal(read('scripts/agent-manager-common.sh').includes(PAUSE_FN), false);
});

test('researchClaudeStatus takes only the task and no pause parameter', () => {
  assert.equal(researchClaudeStatus.length, 1);
  for (const rel of ['src/lib/draft-lifecycle.js', 'src/lib/draft-context.js', 'src/local-draft.js']) {
    assert.equal(read(rel).includes(PAUSE_PARAM), false, `${rel} still references the pause parameter`);
  }
});

test('research_task drafting is refused without AGENT_MANAGER_CLAUDE_SOURCES', () => {
  withEnv({ AGENT_MANAGER_CLAUDE_SOURCES: undefined, CLAUDE_CODE_OAUTH_TOKEN: 'tok' }, () => {
    const r = researchClaudeStatus({ source: 'research_task', title: 'Research: x' });
    assert.equal(r.ok, false);
    assert.match(r.reason, /AGENT_MANAGER_CLAUDE_SOURCES/);
  });
});

test('research_task drafting is refused without CLAUDE_CODE_OAUTH_TOKEN', () => {
  withEnv({ AGENT_MANAGER_CLAUDE_SOURCES: 'research_task', CLAUDE_CODE_OAUTH_TOKEN: undefined }, () => {
    const r = researchClaudeStatus({ source: 'research_task', title: 'Research: x' });
    assert.equal(r.ok, false);
    assert.match(r.reason, /CLAUDE_CODE_OAUTH_TOKEN/);
  });
});

test('research_task drafting is allowed when both conditions are set', () => {
  withEnv({ AGENT_MANAGER_CLAUDE_SOURCES: 'research_task', CLAUDE_CODE_OAUTH_TOKEN: 'tok' }, () => {
    const r = researchClaudeStatus({ source: 'research_task', title: 'Research: x' });
    assert.deepEqual(r, { ok: true });
  });
});
