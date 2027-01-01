'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { planTargetGuard } = require('./plan-target-guard.js');

function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptg-glob-'));
  execFileSync('git', ['-C', dir, 'init', '-q']);
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  if (Object.keys(files).length) execFileSync('git', ['-C', dir, 'add', '--', ...Object.keys(files)]);
  return dir;
}

function taskWith(title) {
  return { title, promptContext: { rawText: title } };
}

test('a test command with *.test.js yields no missing-file failure', () => {
  const repo = makeRepo({ 'src/real.js': 'module.exports = 1;\n' });
  const task = taskWith('Run node --test *.test.js to confirm the suite passes');
  const plan = '1. Run `node --test *.test.js` and confirm it passes.';
  const r = planTargetGuard(task, plan, repo, []);
  assert.equal(r.blocked, false);
  assert.equal(r.revise, undefined);
  assert.ok(!/plan cites missing-file/.test(r.reason || ''));
});

test('tokens containing ?, [ or { are dropped', () => {
  const repo = makeRepo({ 'src/real.js': 'x\n' });
  const task = taskWith('Run node --test src/a?.test.js src/[ab].test.js src/{x}.test.js');
  const plan = '1. Run the three globbed test files.';
  const r = planTargetGuard(task, plan, repo, []);
  assert.equal(r.blocked, false);
  assert.equal(r.revise, undefined);
});

test('a bare leading-dot name that is not tracked is dropped', () => {
  const repo = makeRepo({ 'src/real.js': 'x\n' });
  const r = planTargetGuard(taskWith('Check .phantom.js loads'), '1. Load it.', repo, []);
  assert.equal(r.blocked, false);
  assert.equal(r.revise, undefined);
});

test('a bare leading-dot name that is tracked is kept and checked', () => {
  const repo = makeRepo({ '.phantom.js': 'x\n' });
  fs.rmSync(path.join(repo, '.phantom.js'));
  const r = planTargetGuard(taskWith('Check .phantom.js loads'), '1. Load it.', repo, []);
  assert.ok(r.revise || r.blocked, 'tracked .phantom.js must be checked, not dropped');
  assert.ok(/\.phantom\.js/.test((r.revise && r.revise.feedback) || r.reason || ''));
});
