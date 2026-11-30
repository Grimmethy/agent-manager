// Node tests for the rank badge helper (HUB1012 piece W-C3).
// Run: node --test python/dashboard/tests/test_rank_badge.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const JS = path.join(__dirname, '..', 'static', 'js');
const SOURCE = path.join(JS, 'rank-badge.js');

// Inline escapeHtml faithful to core-ui.js so rank-badge.js can run in a bare vm context.
const ESCAPE_HTML = `function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}`;

const ctx = vm.createContext({ console });
vm.runInContext(ESCAPE_HTML + '\n' + fs.readFileSync(SOURCE, 'utf8'), ctx, { filename: SOURCE });
const { getRankBadge } = ctx;

test('ranked: featureRank as a number produces "rank N"', () => {
  const r = getRankBadge({ featureRank: 5, rankReason: 'rank 5 (core-ui)' });
  assert.equal(r.text, 'rank 5');
  assert.equal(r.title, 'rank 5 (core-ui)');
});

test('ranked: featureRank 1', () => {
  const r = getRankBadge({ featureRank: 1, rankReason: 'rank 1 (forge-navigate)' });
  assert.equal(r.text, 'rank 1');
  assert.equal(r.title, 'rank 1 (forge-navigate)');
});

test('unranked: no feature slug → text "unranked"', () => {
  const r = getRankBadge({ featureRank: null, rankReason: 'unranked' });
  assert.equal(r.text, 'unranked');
  assert.equal(r.title, 'unranked');
});

test('unranked: slug not ranked → text "unranked"', () => {
  const r = getRankBadge({ featureRank: null, rankReason: 'unranked (foo not ranked)' });
  assert.equal(r.text, 'unranked');
  assert.equal(r.title, 'unranked (foo not ranked)');
});

test('not synced: rankReason "rank not synced" → text "rank not synced"', () => {
  const r = getRankBadge({ featureRank: null, rankReason: 'rank not synced' });
  assert.equal(r.text, 'rank not synced');
  assert.equal(r.title, 'rank not synced');
});

test('premium: rankReason "premium" → text null, title is the reason', () => {
  const r = getRankBadge({ featureRank: null, rankReason: 'premium' });
  assert.equal(r.text, null);
  assert.equal(r.title, 'premium');
});

test('text is HTML-escaped', () => {
  // text from rankReason (premium path has no text, so use not-synced)
  const r = getRankBadge({ featureRank: null, rankReason: 'rank <not synced>!' });
  assert.equal(r.text, 'rank &lt;not synced&gt;!');
  assert.equal(r.title, 'rank &lt;not synced&gt;!');
  // title from a ranked case still escapes the slug
  const r2 = getRankBadge({ featureRank: 1, rankReason: 'rank <1> (foo & bar)' });
  assert.equal(r2.text, 'rank 1');
  assert.equal(r2.title, 'rank &lt;1&gt; (foo &amp; bar)');
});

test('title is always the full rankReason, escaped', () => {
  const a = getRankBadge({ featureRank: 2, rankReason: 'rank 2 (foo)' });
  assert.equal(a.title, 'rank 2 (foo)');
  const b = getRankBadge({ featureRank: null, rankReason: 'premium' });
  assert.equal(b.title, 'premium');
  const c = getRankBadge({ featureRank: null, rankReason: 'unranked (x not ranked)' });
  assert.equal(c.title, 'unranked (x not ranked)');
});

test('the guarded export gives require() getRankBadge', () => {
  const mod = require(SOURCE);
  assert.equal(typeof mod.getRankBadge, 'function');
  assert.deepEqual(Object.keys(mod).sort(), ['getRankBadge']);
});
