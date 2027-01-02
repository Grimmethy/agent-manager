'use strict';

// A node-outbox move must never report success when the destination already exists: the source stays in drafting/ and a conflict line names the task.
// Runs move_node_outbox_or_report from scripts/local-worker.sh in bash, against a scratch dir only.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'local-worker.sh');

function extractHelper() {
  const text = fs.readFileSync(SCRIPT, 'utf8');
  const start = text.indexOf('move_node_outbox_or_report() {');
  assert.notStrictEqual(start, -1, 'move_node_outbox_or_report is defined in scripts/local-worker.sh');
  const end = text.indexOf('\n}\n', start);
  return text.slice(start, end + 3);
}

function runHelper(scratch, src, dst, task) {
  const helperFile = path.join(scratch, 'helper.sh');
  fs.writeFileSync(helperFile, extractHelper());
  const r = spawnSync('bash', ['-c', `source "$1"; move_node_outbox_or_report "$2" "$3" "$4"`, 'bash', helperFile, src, dst, task], {
    encoding: 'utf8',
    env: { ...process.env, INSTANCE_ID: 't' },
  });
  return r;
}

test('existing node-outbox entry: source stays in drafting/ and a conflict line names the task', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nobox-collision-'));
  const drafting = path.join(scratch, 'drafting');
  const outbox = path.join(scratch, 'node-outbox');
  fs.mkdirSync(drafting);
  fs.mkdirSync(outbox);
  const src = path.join(drafting, 't-1.json');
  const dst = path.join(outbox, 't-1.json');
  fs.writeFileSync(src, '{"id":"t-1","copy":"drafting"}');
  fs.writeFileSync(dst, '{"id":"t-1","copy":"outbox"}');

  const r = runHelper(scratch, src, dst, 't-1');

  assert.notStrictEqual(r.status, 0, 'helper reports failure, not success');
  assert.strictEqual(fs.existsSync(src), true, 'source stays in drafting/');
  assert.strictEqual(fs.readFileSync(dst, 'utf8'), '{"id":"t-1","copy":"outbox"}', 'existing outbox entry is untouched');
  assert.match(r.stderr, /t-1 NOT sent to node-outbox: .*node-outbox\/t-1\.json already exists/);
  assert.strictEqual(fs.readdirSync(outbox).length, 1, 'no collision-aside file is created');
});

test('no existing node-outbox entry: the task moves and the helper reports success', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nobox-move-'));
  const drafting = path.join(scratch, 'drafting');
  const outbox = path.join(scratch, 'node-outbox');
  fs.mkdirSync(drafting);
  fs.mkdirSync(outbox);
  const src = path.join(drafting, 't-2.json');
  const dst = path.join(outbox, 't-2.json');
  fs.writeFileSync(src, '{"id":"t-2"}');

  const r = runHelper(scratch, src, dst, 't-2');

  assert.strictEqual(r.status, 0, 'helper reports success');
  assert.strictEqual(fs.existsSync(src), false, 'source moved out of drafting/');
  assert.strictEqual(fs.readFileSync(dst, 'utf8'), '{"id":"t-2"}');
  assert.strictEqual(r.stderr, '');
});
