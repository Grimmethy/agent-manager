'use strict';

// order_blocking_first in scripts/review-runner.sh: automatic change-review items are listed after every other review item. The function is lifted out of the
// script and run in a real bash, so this tests the shipped code, not a copy.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SRC = fs.readFileSync(path.join(__dirname, 'review-runner.sh'), 'utf8');
const START = SRC.indexOf('order_blocking_first() {');
const END = SRC.indexOf('\n}\n', START) + 3;
assert.ok(START > 0 && END > START, 'order_blocking_first found in review-runner.sh');
const FN = SRC.slice(START, END);

function order(names) {
  const r = spawnSync('bash', ['-c', `${FN}\norder_blocking_first`], { input: names.join('\n') + (names.length ? '\n' : ''), encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout.split('\n').filter(Boolean);
}

test('a build piece that arrived after three change-review items is listed first; each group keeps its order', () => {
  const got = order(['change-review-aaa1111.json', 'change-review-bbb2222.json', 'HUB0001-01-x.json', 'change-review-ccc3333.json', 'adhoc-carried-by-hand-y.json']);
  assert.deepStrictEqual(got, ['HUB0001-01-x.json', 'adhoc-carried-by-hand-y.json', 'change-review-aaa1111.json', 'change-review-bbb2222.json', 'change-review-ccc3333.json']);
});

test('only change-review items: unchanged oldest-first order; no items: nothing printed', () => {
  assert.deepStrictEqual(order(['change-review-a.json', 'change-review-b.json']), ['change-review-a.json', 'change-review-b.json']);
  assert.deepStrictEqual(order([]), []);
});

test('a change-review-fix repair task is build work and keeps its place; a name merely containing change-review is not deferred', () => {
  const got = order(['change-review-zzz.json', 'change-review-fix-ac-1.json', 'adhoc-fix-change-review-thing.json']);
  assert.deepStrictEqual(got, ['change-review-fix-ac-1.json', 'adhoc-fix-change-review-thing.json', 'change-review-zzz.json']);
});

test('the review daemon lists review/ through order_blocking_first (not premium-only, not node-draft-only)', () => {
  assert.match(SRC, /else ls -1tr "\$review_dir" 2>\/dev\/null \| order_blocking_first; fi\)/);
});
