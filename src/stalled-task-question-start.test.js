'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'lib', 'dead-process-loop.sh');

test('one dead_process_pass starts stall-announcer.js and stalled-task-question.js once each, each with its own lock and log', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stq-start-'));
  try {
    const src = path.join(root, 'src');
    const pids = path.join(root, 'pids');
    const logs = path.join(root, 'logs');
    for (const d of [src, pids, logs]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(src, 'dead-process-check.js'), '// prints nothing\n');
    const calls = path.join(root, 'calls.txt');
    const bashScript = [
      'start_singleton_bg() { printf "%s\\n" "$*" >> "$CALLS"; }',
      'source "$SCRIPT"',
      'dead_process_pass',
    ].join('\n');
    const r = spawnSync('bash', ['-c', bashScript], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, SCRIPT, CALLS: calls, PACKAGE_SRC_DIR: src, PID_DIR: pids, HOME_LOGS: logs, LOG_DIR: logs, SCRIPT_DIR: root },
    });
    assert.equal(r.status, 0, r.stderr);
    const lines = fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean);
    assert.equal(lines.length, 2);
    assert.equal(lines[0], `${pids}/stall-announcer.lock ${logs}/stall-announcer.log node ${src}/stall-announcer.js`);
    assert.equal(lines[1], `${pids}/stalled-task-question.lock ${logs}/stalled-task-question.log node ${src}/stalled-task-question.js`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
