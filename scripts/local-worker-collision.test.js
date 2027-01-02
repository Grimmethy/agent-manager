'use strict';

// Collision behaviour of move_task_no_clobber in scripts/local-worker.sh. The function is extracted from the real script and run in
// mktemp-style temp folders only, so nothing here can reach a real queue.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const script = fs.readFileSync(path.join(__dirname, 'local-worker.sh'), 'utf8');
const m = /^move_task_no_clobber\(\) \{[\s\S]*?^\}$/m.exec(script);
assert.ok(m, 'move_task_no_clobber must be defined in scripts/local-worker.sh');
const helper = m[0];

function moveWith(src, dst, logFile) {
  execFileSync('bash', ['-c', `${helper}\nmove_task_no_clobber "$1" "$2"`, 'bash', src, dst], {
    env: { ...process.env, LOG_FILE: logFile, INSTANCE_ID: 'worker-test' },
  });
}

test('a handoff with no existing target moves the file normally', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwc-fresh-'));
  const src = path.join(dir, 'a.json');
  const dst = path.join(dir, 'pending-a.json');
  const log = path.join(dir, 'log.txt');
  fs.writeFileSync(src, 'NEW');
  moveWith(src, dst, log);
  assert.equal(fs.readFileSync(dst, 'utf8'), 'NEW');
  assert.equal(fs.existsSync(src), false);
  assert.equal(fs.existsSync(log), false);
});

test('a handoff whose target exists moves the source aside, leaves none in place, and logs both paths', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwc-collide-'));
  const src = path.join(dir, 'a.json');
  const dst = path.join(dir, 'b.json');
  const log = path.join(dir, 'log.txt');
  fs.writeFileSync(src, 'NEW');
  fs.writeFileSync(dst, 'OLD');
  moveWith(src, dst, log);

  // existing destination is untouched
  assert.equal(fs.readFileSync(dst, 'utf8'), 'OLD');
  // nothing left at the source path
  assert.equal(fs.existsSync(src), false);
  // incoming content sits under a set-aside name in the same folder
  const asides = fs.readdirSync(dir).filter((f) => f.startsWith('b.json.collision-'));
  assert.equal(asides.length, 1);
  const aside = path.join(dir, asides[0]);
  assert.equal(fs.readFileSync(aside, 'utf8'), 'NEW');

  // exactly one log line naming both the source and the set-aside path
  const lines = fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.length > 0);
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes(src) && lines[0].includes(aside), lines[0]);
});
