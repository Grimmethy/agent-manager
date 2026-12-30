'use strict';

// The standing reviewer leaves before its next item when a script it loaded has changed (scripts/lib/script-reload.sh, review-runner.sh leave_if_scripts_changed).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SRC = fs.readFileSync(path.join(__dirname, 'review-runner.sh'), 'utf8');
const LIB = path.join(__dirname, 'lib', 'script-reload.sh');
const START = SRC.indexOf('leave_if_scripts_changed() {');
const FN = SRC.slice(START, SRC.indexOf('\n}\n', START) + 3);

function leave(change, once = 'false') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reload-'));
  const file = path.join(dir, 'a.sh');
  fs.writeFileSync(file, 'x=1\n');
  const r = spawnSync('bash', ['-c', `source "${LIB}"\n${FN}\nwrite_heartbeat_file() { echo "heartbeat $2"; }\nINSTANCE_ID=reviewer; STARTED_AT=t; ONCE=${once}\n`
    + `remember_loaded_scripts "${file}"\n${change}\nleave_if_scripts_changed\necho stayed`], { encoding: 'utf8', env: { ...process.env, F: file } });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test('a changed script: a restarting heartbeat, then exit', () => {
  assert.strictEqual(leave('echo "x=2" > "$F"'), 'heartbeat restarting');
});

test('it stays when nothing changed, when the new script does not parse, when the file is gone, and on a --once tick', () => {
  assert.strictEqual(leave(':'), 'stayed');
  assert.strictEqual(leave('touch "$F"'), 'stayed');
  assert.strictEqual(leave('echo "if then" > "$F"'), 'stayed');
  assert.strictEqual(leave('rm "$F"'), 'stayed');
  assert.strictEqual(leave('echo "x=2" > "$F"', 'true'), 'stayed');
});

test('review-runner.sh asks at the top of a tick and before it takes each item', () => {
  assert.match(SRC, /and leave\n  leave_if_scripts_changed\n/);
  assert.match(SRC, /before claiming another\n    leave_if_scripts_changed\n/);
  assert.ok(SRC.indexOf('leave_if_scripts_changed\n    urgent_scope') > 0);
});
