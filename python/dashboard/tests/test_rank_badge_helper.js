// Node tests for rank-badge-helper.js: getRankBadgeText and formatRankTooltip.
// Run: node --test python/dashboard/tests/test_rank_badge_helper.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = path.join(__dirname, '..', 'static', 'js', 'rank-badge-helper.js');

function load() {
  const ctx = vm.createContext({ console });
  vm.runInContext(fs.readFileSync(SOURCE, 'utf8'), ctx, { filename: SOURCE });
  return ctx;
}

const h = load();

test('getRankBadgeText: rank null/undefined returns "unranked"', () => {
  assert.equal(h.getRankBadgeText(null, true, ''), 'unranked');
  assert.equal(h.getRankBadgeText(undefined, true, ''), 'unranked');
  assert.equal(h.getRankBadgeText(null, false, 'pending'), 'unranked');
  assert.equal(h.getRankBadgeText(undefined, false, 'pending'), 'unranked');
});

test('getRankBadgeText: synced=true returns "rank N"', () => {
  assert.equal(h.getRankBadgeText(1, true, ''), 'rank 1');
  assert.equal(h.getRankBadgeText(5, true, ''), 'rank 5');
  assert.equal(h.getRankBadgeText(42, true, 'some reason'), 'rank 42');
});

test('getRankBadgeText: synced=false returns "rank not synced (reason)"', () => {
  assert.equal(h.getRankBadgeText(5, false, 'pending'), 'rank not synced (pending)');
  assert.equal(h.getRankBadgeText(10, false, 'not available'), 'rank not synced (not available)');
  assert.equal(h.getRankBadgeText(1, false, ''), 'rank not synced ()');
});

test('formatRankTooltip: returns formatted string or empty', () => {
  assert.equal(h.formatRankTooltip('pending'), 'Rank: pending');
  assert.equal(h.formatRankTooltip('not available'), 'Rank: not available');
  assert.equal(h.formatRankTooltip(''), '');
  assert.equal(h.formatRankTooltip(null), '');
  assert.equal(h.formatRankTooltip(undefined), '');
});

test('the guarded export gives require() the same two functions', () => {
  const mod = require(SOURCE);
  assert.deepEqual(Object.keys(mod).sort(), ['formatRankTooltip', 'getRankBadgeText']);
  assert.equal(mod.getRankBadgeText(3, true, ''), 'rank 3');
  assert.equal(mod.formatRankTooltip('test'), 'Rank: test');
});
