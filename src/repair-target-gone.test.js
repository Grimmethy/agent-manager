'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { repairTargetGone } = require('./stacked-grounding.js');

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' });

function repos() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-gone-'));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', path.join(dir, 'origin.git')]);
  const work = path.join(dir, 'work');
  execFileSync('git', ['clone', '-q', path.join(dir, 'origin.git'), work], { stdio: 'pipe' });
  git(work, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(work, 'push', '-q', 'origin', 'HEAD:master', 'HEAD:agent/live');
  return { dir, work };
}

const repair = (branch) => ({ stacked: { branch }, promptContext: { rawText: `REPAIR TASK for the existing branch ${branch} (head abc).` } });

test('repairTargetGone: only a repair task whose branch origin reports absent is retired', (t) => {
  const { dir, work } = repos();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(repairTargetGone(repair('agent/merged'), work), 'agent/merged');
  assert.equal(repairTargetGone(repair('origin/agent/merged'), work), 'agent/merged');
  assert.equal(repairTargetGone(repair('agent/live'), work), null);
  // a stacked hub piece whose branch does not exist yet is not a repair
  assert.equal(repairTargetGone({ stacked: { branch: 'agent/new' }, promptContext: { rawText: 'Add the first module.' } }, work), null);
  assert.equal(repairTargetGone({ promptContext: repair('x').promptContext }, work), null);
  // an unreachable origin is unknown, not absent
  git(work, 'remote', 'set-url', 'origin', path.join(dir, 'nowhere.git'));
  assert.equal(repairTargetGone(repair('agent/merged'), work), null);
});
