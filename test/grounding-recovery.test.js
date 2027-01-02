'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { decideGrounding } = require('../src/grounding-recovery.js');

const cases = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'grounding-cases.json'), 'utf8')
);

test('every fixture case has hits, scopesTried, scopeLadder and expect', () => {
  assert.ok(Array.isArray(cases));
  for (const c of cases) {
    for (const key of ['hits', 'scopesTried', 'scopeLadder', 'expect']) {
      assert.ok(key in c, `missing ${key}`);
    }
  }
});

test('each fixture case yields the expected action and scope', () => {
  for (const c of cases) {
    const got = decideGrounding({ hits: c.hits, scopesTried: c.scopesTried, scopeLadder: c.scopeLadder });
    assert.strictEqual(got.action, c.expect.action, JSON.stringify(c));
    if ('scope' in c.expect) assert.strictEqual(got.scope, c.expect.scope, JSON.stringify(c));
  }
});

test('next-scope never returns a scope already tried', () => {
  for (const c of cases) {
    const got = decideGrounding({ hits: c.hits, scopesTried: c.scopesTried, scopeLadder: c.scopeLadder });
    if (got.action === 'next-scope') {
      assert.ok(!(c.scopesTried || []).includes(got.scope), JSON.stringify(c));
    }
  }
});

test('closed-empty-search reason lists tried scopes and contains no URL', () => {
  for (const c of cases) {
    const got = decideGrounding({ hits: c.hits, scopesTried: c.scopesTried, scopeLadder: c.scopeLadder });
    if (got.action === 'closed-empty-search') {
      assert.strictEqual(typeof got.reason, 'string');
      for (const s of c.scopesTried || []) assert.ok(got.reason.includes(s));
      assert.ok(!/:\/\//.test(got.reason));
      assert.ok(!/http/.test(got.reason));
    }
  }
});

test('hit in the last ladder scope still grounds when every scope is tried', () => {
  const got = decideGrounding({ hits: ['src/last.js'], scopesTried: ['a', 'b', 'c'], scopeLadder: ['a', 'b', 'c'] });
  assert.deepStrictEqual(got, { action: 'grounded' });
});

test('never returns a tried scope at any zero-hit ladder position', () => {
  const ladder = ['a', 'b', 'c'];
  for (let mask = 0; mask < 1 << ladder.length; mask++) {
    const tried = ladder.filter((_, i) => mask & (1 << i));
    const got = decideGrounding({ hits: [], scopesTried: tried, scopeLadder: ladder });
    if (got.action === 'next-scope') {
      assert.ok(!tried.includes(got.scope), `repeated ${got.scope} with tried=${tried}`);
    }
  }
});

test('empty scope ladder closes with the no-ladder reason', () => {
  const got = decideGrounding({ hits: [], scopesTried: [], scopeLadder: [] });
  assert.strictEqual(got.action, 'closed-empty-search');
  assert.ok(got.reason.includes('no scope ladder configured'), got.reason);
});

test('non-empty ladder with an untried scope yields next-scope for that scope', () => {
  const got = decideGrounding({ hits: [], scopesTried: [], scopeLadder: ['a', 'b'] });
  assert.deepStrictEqual(got, { action: 'next-scope', scope: 'a' });
});

test('non-empty ladder with every scope tried closes with the all-tried reason', () => {
  const got = decideGrounding({ hits: [], scopesTried: ['a', 'b'], scopeLadder: ['a', 'b'] });
  assert.strictEqual(got.action, 'closed-empty-search');
  assert.ok(got.reason.includes('all ladder scopes tried'), got.reason);
});
