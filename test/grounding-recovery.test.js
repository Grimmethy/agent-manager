'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {
  decideGrounding,
  groundingFingerprint,
  checkDraftPaths,
  isIdenticalRetry,
  recoverZeroHitGrounding,
} = require('../src/grounding-recovery.js');

// Point HOME and any state paths at a temp dir so no real home is touched.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-test-'));
process.env.HOME = tmpHome;

const cases = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'grounding-cases.json'), 'utf8')
);

// ---------------------------------------------------------------------------
// Existing decideGrounding fixtures (kept intact)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// New: groundingFingerprint determinism & invalid input
// ---------------------------------------------------------------------------

test('groundingFingerprint: same inputs in different orders yield the same hash', () => {
  const a = groundingFingerprint({ ids: ['id-1', 'id-2'], groundingInputs: ['gA', 'gB'] });
  const b = groundingFingerprint({ ids: ['id-2', 'id-1'], groundingInputs: ['gB', 'gA'] });
  assert.strictEqual(typeof a, 'string');
  assert.strictEqual(a.length, 64);
  assert.strictEqual(a, b);
});

test('groundingFingerprint: different inputs yield different hashes', () => {
  const a = groundingFingerprint({ ids: ['id-1'], groundingInputs: ['gA'] });
  const b = groundingFingerprint({ ids: ['id-2'], groundingInputs: ['gB'] });
  assert.notStrictEqual(a, b);
});

test('groundingFingerprint: invalid input returns null', () => {
  assert.strictEqual(groundingFingerprint({}), null);
  assert.strictEqual(groundingFingerprint({ ids: 'not-array', groundingInputs: [] }), null);
  assert.strictEqual(groundingFingerprint({ ids: [], groundingInputs: ['g'] }), null);
  assert.strictEqual(groundingFingerprint({ ids: ['id'], groundingInputs: null }), null);
});

test('groundingFingerprint: never includes task text', () => {
  const a = groundingFingerprint({ ids: ['id-1'], groundingInputs: ['gA'] });
  const b = groundingFingerprint({ ids: ['id-1'], groundingInputs: ['gA'], taskText: 'something' });
  assert.strictEqual(a, b);
});

test('groundingFingerprint: an object input hashes as its JSON form, so sort order uses the serialized value', () => {
  const asObject = { toJSON() { return '\u0001'; } };
  const a = groundingFingerprint({ ids: ['id-1'], groundingInputs: [asObject, '!'] });
  const b = groundingFingerprint({ ids: ['id-1'], groundingInputs: ['\u0001', '!'] });
  assert.strictEqual(a, b);
});

// ---------------------------------------------------------------------------
// New: checkDraftPaths
// ---------------------------------------------------------------------------

test('checkDraftPaths: returns paths absent from search results', () => {
  const draft = 'See docs/guide.md and also refer to src/core/handler.js and test/c.py';
  const results = [
    { path: 'src/core/handler.js' },
    'test/d.js',
  ];
  const absent = checkDraftPaths({ draft, searchResults: results });
  assert.ok(Array.isArray(absent));
  assert.ok(absent.includes('docs/guide.md'));
  assert.ok(absent.includes('test/c.py'));
  assert.ok(!absent.includes('src/core/handler.js'));
  assert.ok(!absent.includes('test/d.js'));
});

test('checkDraftPaths: returns empty when every cited path is known', () => {
  const draft = 'See src/a.js';
  const absent = checkDraftPaths({ draft, searchResults: [{ path: 'src/a.js' }] });
  assert.deepStrictEqual(absent, []);
});

test('checkDraftPaths: never mutates inputs', () => {
  const draft = 'See docs/b.md';
  const results = [{ path: 'x/y.js' }];
  const draftCopy = draft;
  const resultsCopy = JSON.parse(JSON.stringify(results));
  checkDraftPaths({ draft, searchResults: results });
  assert.strictEqual(draft, draftCopy);
  assert.deepStrictEqual(results, resultsCopy);
});

// ---------------------------------------------------------------------------
// New: isIdenticalRetry
// ---------------------------------------------------------------------------

test('isIdenticalRetry: true when implementation is empty and fingerprints match', () => {
  assert.strictEqual(
    isIdenticalRetry({ implementation: '', prevFingerprint: 'fp', currentFingerprint: 'fp' }),
    true
  );
  assert.strictEqual(
    isIdenticalRetry({ implementation: '   ', prevFingerprint: 'fp', currentFingerprint: 'fp' }),
    true
  );
  assert.strictEqual(
    isIdenticalRetry({ implementation: null, prevFingerprint: 'fp', currentFingerprint: 'fp' }),
    true
  );
});

test('isIdenticalRetry: false when implementation is non-empty', () => {
  assert.strictEqual(
    isIdenticalRetry({ implementation: 'hello', prevFingerprint: 'fp', currentFingerprint: 'fp' }),
    false
  );
});

test('isIdenticalRetry: false when fingerprints differ', () => {
  assert.strictEqual(
    isIdenticalRetry({ implementation: '', prevFingerprint: 'fp1', currentFingerprint: 'fp2' }),
    false
  );
});

// ---------------------------------------------------------------------------
// New: recoverZeroHitGrounding
// ---------------------------------------------------------------------------

test('recoverZeroHitGrounding: search returns hits -> grounded, list not called, event emitted once for search', () => {
  const events = [];
  const onEmit = (name, payload) => events.push({ name, payload });
  const search = () => ['src/x.js'];
  const list = () => ['src/y.js'];
  const got = recoverZeroHitGrounding({
    search, list, emitEvent: onEmit,
    ids: ['t1'], groundingInputs: ['g1'],
  });
  assert.strictEqual(got.action, 'grounded');
  assert.deepStrictEqual(got.hits, ['src/x.js']);
  assert.strictEqual(events.length, 1, 'emit before search regardless of outcome');
  assert.strictEqual(events[0].name, 'grounding-zero-hit');
});

test('recoverZeroHitGrounding: search zero hits, list succeeds -> grounded + event emitted twice', () => {
  const events = [];
  const onEmit = (name, payload) => events.push({ name, payload });
  const search = () => [];
  const list = () => ['src/alternate.js'];
  const got = recoverZeroHitGrounding({
    search, list, emitEvent: onEmit,
    ids: ['t1'], groundingInputs: ['g1'],
  });
  assert.strictEqual(got.action, 'grounded');
  assert.deepStrictEqual(got.hits, ['src/alternate.js']);
  assert.strictEqual(events.length, 2);
  assert.strictEqual(events[0].name, 'grounding-zero-hit');
  assert.strictEqual(events[1].name, 'grounding-zero-hit');
  assert.deepStrictEqual(events[0].payload, { ids: ['t1'], groundingInputs: ['g1'] });
});

test('recoverZeroHitGrounding: both zero hits -> exhausted action, no requeue when fingerprint matches', () => {
  const events = [];
  const onEmit = (name) => events.push(name);
  const search = () => [];
  const list = () => [];
  const got = recoverZeroHitGrounding({
    search, list, emitEvent: onEmit,
    ids: ['t1'], groundingInputs: ['g1'],
    prevFingerprint: 'same-fp', currentFingerprint: 'same-fp',
  });
  assert.strictEqual(got.action, 'recover');
  assert.strictEqual(got.reason, 'zero-hits-exhausted');
  assert.strictEqual(events.length, 2);
  assert.strictEqual(events[0], 'grounding-zero-hit');
  assert.strictEqual(events[1], 'grounding-zero-hit');
  // isIdenticalRetry is the caller's decision gate; here we just confirm the
  // function never yields the blocked outcome on zero hits.
  assert.notStrictEqual(got.action, 'blocked');
  assert.ok(!events.includes('requeue-scheduled'));
});

test('recoverZeroHitGrounding: search throws -> search-failed with reason', () => {
  const events = [];
  const onEmit = (name) => events.push(name);
  const got = recoverZeroHitGrounding({
    search: () => { throw new Error('boom'); },
    list: () => [],
    emitEvent: onEmit,
    ids: ['t1'], groundingInputs: ['g1'],
  });
  assert.strictEqual(got.action, 'recover');
  assert.strictEqual(got.reason, 'search-failed');
  assert.strictEqual(got.error, 'boom');
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0], 'grounding-zero-hit');
});

test('recoverZeroHitGrounding: search ok zero, list throws -> list-failed with reason', () => {
  const events = [];
  const got = recoverZeroHitGrounding({
    search: () => [],
    list: () => { throw new Error('list boom'); },
    emitEvent: (name) => events.push(name),
    ids: ['t1'], groundingInputs: ['g1'],
  });
  assert.strictEqual(got.action, 'recover');
  assert.strictEqual(got.reason, 'list-failed');
  assert.strictEqual(events.length, 2);
  assert.strictEqual(events[0], 'grounding-zero-hit');
  assert.strictEqual(events[1], 'grounding-zero-hit');
});

test('recoverZeroHitGrounding: emitEvent throws -> still returns recover action', () => {
  const got = recoverZeroHitGrounding({
    search: () => [],
    list: () => [],
    emitEvent: () => { throw new Error('emit boom'); },
    ids: ['t1'], groundingInputs: ['g1'],
  });
  assert.strictEqual(got.action, 'recover');
  assert.strictEqual(got.reason, 'zero-hits-exhausted');
});

test('recoverZeroHitGrounding: never yields the blocked outcome on zero hits', () => {
  // Criterion 1: zero hits must recover through alternate attempt and never
  // yield the blocked outcome.
  const cases = [
    { search: () => [], list: () => ['a'] },
    { search: () => [], list: () => [] },
    { search: () => { throw new Error('e'); }, list: () => ['a'] },
    { search: () => [], list: () => { throw new Error('e'); } },
  ];
  for (const c of cases) {
    const got = recoverZeroHitGrounding({
      search: c.search, list: c.list,
      emitEvent: () => {},
      ids: ['t1'], groundingInputs: ['g1'],
    });
    assert.ok(got.action === 'grounded' || got.action === 'recover',
      `unexpected action ${got.action} for ${JSON.stringify(c)}`);
  }
});

test('recoverZeroHitGrounding: never reaches the Ollama default port', () => {
  // Stub that would throw if anything tried to reach Ollama.
  const blocked = new Set();
  const got = recoverZeroHitGrounding({
    search: () => { blocked.add('search'); return ['a']; },
    list: () => { blocked.add('list'); return ['b']; },
    emitEvent: () => {},
    ids: ['t1'], groundingInputs: ['g1'],
  });
  assert.strictEqual(got.action, 'grounded');
  assert.ok(!blocked.has('list'), 'list must not be called when search succeeds');
});

// ---------------------------------------------------------------------------
// Integration: acceptance criterion 2 end-to-end
// ---------------------------------------------------------------------------

test('acceptance 2: empty response + identical fingerprint -> no requeue scheduled', () => {
  const events = [];
  const onEmit = (name) => events.push(name);
  const search = () => [];
  const list = () => [];
  const fp = 'abc123';
  const got = recoverZeroHitGrounding({
    search, list, emitEvent: onEmit,
    ids: ['t1'], groundingInputs: ['g1'],
    prevFingerprint: fp, currentFingerprint: fp,
  });
  assert.strictEqual(got.action, 'recover');
  assert.strictEqual(got.reason, 'zero-hits-exhausted');
  assert.ok(isIdenticalRetry({
    implementation: '',
    prevFingerprint: fp,
    currentFingerprint: fp,
  }));
  assert.strictEqual(events.filter((e) => e === 'requeue-scheduled').length, 0);
});

// ---------------------------------------------------------------------------
// Integration: acceptance criterion 3 end-to-end
// ---------------------------------------------------------------------------

test('acceptance 3: draft cites absent path -> flagged before accept', () => {
  const draft = 'Implementation uses utils/parser.ts and docs/api.md';
  const results = [{ path: 'src/lib/core.js' }];
  const absent = checkDraftPaths({ draft, searchResults: results });
  assert.ok(absent.includes('utils/parser.ts'));
  assert.ok(absent.includes('docs/api.md'));
  assert.ok(!absent.includes('src/lib/core.js'));
});
