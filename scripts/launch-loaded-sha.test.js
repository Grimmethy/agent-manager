'use strict';

// scripts/launch.sh records the sha each local lane loads, at the moment it starts the lane (FF-11 / 11b): one call of src/node-loaded-sha.js write <lane id>
// per lane, inside the lane loop, after the lane's environment is read and before the lane is started, and never able to stop the launch.
// These tests read the script source and check where that call sits.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = fs.readFileSync(path.join(__dirname, 'launch.sh'), 'utf8');
const LINES = SRC.split('\n');
const WRITE = 'node "$REPO_DIR/src/node-loaded-sha.js" write "$lane_id"';

const at = (needle) => LINES.map((l, i) => (l.includes(needle) ? i : -1)).filter((i) => i >= 0);

test('launch.sh writes the loaded sha for each lane exactly once', () => {
  assert.equal(at(WRITE).length, 1);
});

test('the write sits in the lane loop, after the lane env is read and before the lane is started', () => {
  const write = at(WRITE)[0];
  const envRead = at('mapfile -t lane_env')[0];
  const start = LINES.findIndex((l, i) => i > write && l.includes('start_bg "$lane_id"'));
  assert.ok(envRead >= 0 && start >= 0);
  assert.ok(envRead < write && write < start, `env read ${envRead}, write ${write}, start ${start}`);
  assert.ok(write - envRead <= 2 && start - write <= 2, 'the three lines belong together');
});

test('a failing write can never stop the launch', () => {
  assert.match(LINES[at(WRITE)[0]], /\|\| true\s*$/);
});

test('REPO_DIR, which the write uses, is defined before the lane loop', () => {
  const def = LINES.findIndex((l) => /^REPO_DIR=/.test(l));
  assert.ok(def >= 0 && def < at(WRITE)[0]);
});
