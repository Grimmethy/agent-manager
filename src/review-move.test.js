'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Run: node --test src/review-move.test.js
// Reviewed items leave queue/review/ even when the destination already exists (scripts/review-runner.sh uses src/review-move.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { moveReviewedItem } = require('./review-move.js');
const MOVE_JS = path.join(__dirname, 'review-move.js');
const RUNNER = path.join(__dirname, '..', 'scripts', 'review-runner.sh');

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-move-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const review = path.join(root, 'queue', 'review');
  const blocked = path.join(root, 'queue', 'blocked');
  fs.mkdirSync(review, { recursive: true });
  fs.mkdirSync(blocked, { recursive: true });
  return { root, review, blocked, clash: path.join(root, 'queue', 'review-clash') };
}

test('no clash: the item moves to the destination and the review folder is empty', (t) => {
  const s = sandbox(t);
  const file = path.join(s.review, 'a1.json');
  fs.writeFileSync(file, '{"id":"a1"}');
  const r = moveReviewedItem({ file, destDir: s.blocked, quarantineDir: s.clash, now: 1000 });
  assert.equal(r.moved, true);
  assert.equal(r.clash, false);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(path.join(s.blocked, 'a1.json'), 'utf8'), '{"id":"a1"}');
  assert.deepEqual(fs.readdirSync(s.review), []);
});

test('clash: the existing destination is untouched except one history entry, the review item is quarantined, and the review folder is empty', (t) => {
  const s = sandbox(t);
  const file = path.join(s.review, 'a2.json');
  const dest = path.join(s.blocked, 'a2.json');
  fs.writeFileSync(file, '{"id":"a2","fromReview":true}');
  fs.writeFileSync(dest, JSON.stringify({ id: 'a2', blockedReason: 'x', history: [{ stage: 'blocked', at: 't0', detail: 'first' }] }));
  const r = moveReviewedItem({ file, destDir: s.blocked, quarantineDir: s.clash, now: 4242 });
  assert.equal(r.moved, true);
  assert.equal(r.clash, true);
  assert.equal(r.dest, dest);
  assert.equal(r.quarantined, path.join(s.clash, 'a2.4242.json'));
  assert.deepEqual(fs.readdirSync(s.review), []);
  assert.equal(fs.readFileSync(r.quarantined, 'utf8'), '{"id":"a2","fromReview":true}');
  const o = JSON.parse(fs.readFileSync(dest, 'utf8'));
  assert.equal(o.blockedReason, 'x');
  assert.equal(o.history.length, 2);
  assert.equal(o.history[0].detail, 'first');
  assert.equal(o.history[1].stage, 'review-move-clash');
  assert.match(o.history[1].detail, new RegExp(dest.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(o.history[1].detail, new RegExp(r.quarantined.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('CLI prints the result as JSON for a clash', (t) => {
  const s = sandbox(t);
  const file = path.join(s.review, 'a3.json');
  fs.writeFileSync(file, '{"id":"a3"}');
  fs.writeFileSync(path.join(s.blocked, 'a3.json'), '{"id":"a3"}');
  const out = execFileSync('node', [MOVE_JS, file, s.blocked, s.clash], { encoding: 'utf8' });
  const r = JSON.parse(out);
  assert.equal(r.moved, true);
  assert.equal(r.clash, true);
  assert.equal(r.dest, path.join(s.blocked, 'a3.json'));
  assert.equal(fs.existsSync(file), false);
});

test('review-runner.sh no longer moves reviewed items with mv -n "$file"', () => {
  const src = fs.readFileSync(RUNNER, 'utf8');
  assert.equal(src.includes('mv -n "$file"'), false);
  assert.ok(src.includes('review-move.js'));
});
