'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
// local-draft.js reads AGENT_MANAGER_REPO_ROOT at load time; set a temp root when none is set.
if (!process.env.AGENT_MANAGER_REPO_ROOT) process.env.AGENT_MANAGER_REPO_ROOT = os.tmpdir();
const { runPlanPathStage } = require('./local-draft.js');

// Each case builds a throwaway git repo inside the OS temp dir. No network, no real repository.
function mkRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-path-new-mark-'));
  for (const f of files) {
    const full = path.join(dir, f);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, '# skill\n');
  }
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  return dir;
}

function taskWith(filesLine) {
  return { id: 'plan-path-new-mark-test', promptContext: { rawText: 'Files: ' + filesLine, files: [] } };
}

const TRACKED = ['skills/a/SKILL.md', 'skills/b/SKILL.md'];

test('a (new) mark on the task Files line keeps a new file out of the ambiguous block', () => {
  const repo = mkRepo(TRACKED);
  const task = taskWith('skills/x/SKILL.md (new)');
  const result = runPlanPathStage(task, 'Update skills/x/SKILL.md (new) with the skill body.', repo);
  assert.equal(result, null);
});

test('the same task without the (new) mark is still blocked', () => {
  const repo = mkRepo(TRACKED);
  const task = taskWith('skills/x/SKILL.md');
  const result = runPlanPathStage(task, 'Update skills/x/SKILL.md with the skill body.', repo);
  assert.equal(result.blocked, true);
  assert.match(result.reason, /skills\/x\/SKILL\.md could be/);
});

test('a (new) mark only in the plan does not excuse a path the task did not mark', () => {
  const repo = mkRepo(TRACKED);
  const task = taskWith('skills/x/SKILL.md');
  const result = runPlanPathStage(task, 'Update skills/x/SKILL.md (new) with the skill body.', repo);
  assert.equal(result.blocked, true);
  assert.match(result.reason, /skills\/x\/SKILL\.md could be/);
});

test('the mark on SKILL.md does not excuse a longer ambiguous SKILL.md.bak path', () => {
  const repo = mkRepo([...TRACKED, 'skills/a/SKILL.md.bak', 'skills/b/SKILL.md.bak']);
  const task = taskWith('skills/x/SKILL.md (new), skills/x/SKILL.md.bak');
  const result = runPlanPathStage(task, 'Update skills/x/SKILL.md.bak with the skill body.', repo);
  assert.equal(result.blocked, true);
  assert.match(result.reason, /skills\/x\/SKILL\.md\.bak could be/);
});
