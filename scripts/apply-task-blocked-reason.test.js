require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// Tests for ensure_blocked_reason in scripts/apply-task.sh.
// The function is extracted from the script itself and run under `set -u` (as the script runs),
// so the test exercises the real code. 2026-12-07: the main-loop caller passed only two arguments
// and every failed apply died with "$3: unbound variable", leaving the record in queue/approved/.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const APPLY_SH = path.join(__dirname, 'apply-task.sh');
const src = fs.readFileSync(APPLY_SH, 'utf8');
const START = src.indexOf('ensure_blocked_reason() {');
const END_MARK = '\' "$task_path" "$fallback_note" "$filtered_stderr" "$no_text_reason" "$stderr_capture" 2>/dev/null || true';
const endAt = src.indexOf(END_MARK, START);
assert.ok(START >= 0 && endAt > START, 'ensure_blocked_reason must be defined in apply-task.sh');
const FN_DEF = src.slice(START, src.indexOf('}', endAt + END_MARK.length) + 1);

const tmpDirs = [];
process.on('exit', () => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function record(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-blocked-reason-'));
  tmpDirs.push(dir);
  const file = path.join(dir, 't.json');
  fs.writeFileSync(file, JSON.stringify(content));
  return file;
}

function run(args) {
  const script = `set -u\n${FN_DEF}\nensure_blocked_reason "$@"\necho done`;
  return spawnSync('bash', ['-c', script, 'bash', ...args], { encoding: 'utf8' });
}

test('two arguments under set -u: no unbound-variable crash, the record still gets a reason', () => {
  const f = record({ id: 't', status: 'approved' });
  const r = run([f, 'apply failed']);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /unbound variable/);
  assert.match(r.stdout, /done/);
  const t = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.ok(t.blockedReason && t.blockedReason.length > 0, 'blockedReason written');
});

test('one argument under set -u does not crash either', () => {
  const f = record({ id: 't' });
  const r = run([f]);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /unbound variable/);
});

test('three arguments: the captured stderr becomes the reason, exception line first', () => {
  const f = record({ id: 't' });
  const r = run([f, 'apply failed', 'some log line\nTypeError: x is not a function\n    at y']);
  assert.equal(r.status, 0, r.stderr);
  const t = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.match(t.blockedReason, /TypeError: x is not a function/);
  assert.equal(t.blockedStage, 'apply');
});

test('a record that already has a blockedReason is left untouched', () => {
  const f = record({ id: 't', blockedReason: 'real reason' });
  const r = run([f, 'apply failed', 'TypeError: other']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).blockedReason, 'real reason');
});

test('every ensure_blocked_reason call in apply-task.sh passes three arguments', () => {
  const calls = src.split('\n').filter((l) => /^\s+ensure_blocked_reason\s/.test(l));
  assert.ok(calls.length >= 2, 'both callers found');
  for (const c of calls) {
    const args = c.trim().replace(/^ensure_blocked_reason\s+/, '').match(/"[^"]*"/g) || [];
    assert.equal(args.length, 3, `call passes three quoted arguments: ${c.trim()}`);
  }
});
