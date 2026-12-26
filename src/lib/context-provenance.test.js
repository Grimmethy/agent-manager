'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildContextProvenance } = require('./context-provenance.js');

const V1_KEYS = [
  'v', 'anchorFileCount', 'anchorPaths', 'grepQueryCount', 'grepHitFileCount', 'grepHitFiles',
  'groundingChars', 'planWasGrounded', 'orientRan', 'orientTurns', 'priorRejectionCount', 'priorVerdictCount',
];
const MAP_STAT_KEYS = [
  'enabled', 'matched', 'included', 'skippedDuplicate', 'skippedUnreadable', 'error', 'truncated', 'droppedByBudget',
];

test('empty grounding gives zeros', () => {
  const stamp = buildContextProvenance({ grounding: null, orient: null, task: {} });
  assert.equal(stamp.v, 2);
  assert.equal(stamp.anchorFileCount, 0);
  assert.deepEqual(stamp.anchorPaths, []);
  assert.equal(stamp.grepQueryCount, 0);
  assert.equal(stamp.grepHitFileCount, 0);
  assert.deepEqual(stamp.grepHitFiles, []);
  assert.equal(stamp.groundingChars, 0);
  assert.equal(stamp.planWasGrounded, false);
  assert.equal(stamp.orientRan, false);
  assert.equal(stamp.orientTurns, null);
  assert.equal(stamp.priorRejectionCount, 0);
  assert.equal(stamp.priorVerdictCount, 0);
});

test('anchorPaths capped at 12', () => {
  const anchorPaths = Array.from({ length: 20 }, (_, i) => `file-${i}.js`);
  const stamp = buildContextProvenance({
    grounding: { text: 'x', anchorPaths, grepHits: [] },
    orient: null,
    task: {},
  });
  assert.equal(stamp.anchorPaths.length, 12);
  assert.equal(stamp.anchorFileCount, 20); // original count preserved
});

test('grepHitFiles capped at 12 unique paths', () => {
  const grepHits = Array.from({ length: 20 }, (_, i) => ({
    file: i < 15 ? `file-${i}.js` : `file-${i - 15}.js`, // 15 unique, 5 duplicates
    line: 1,
    text: 'x',
    query: 'q',
  }));
  const stamp = buildContextProvenance({
    grounding: { text: 'x', anchorPaths: [], grepHits },
    orient: null,
    task: {},
  });
  assert.equal(stamp.grepHitFileCount, 12);
  assert.equal(stamp.grepHitFiles.length, 12);
});

test('500 grep hits serialized under 2048 bytes', () => {
  const grepHits = Array.from({ length: 500 }, (_, i) => ({
    file: `file-${i % 100}.js`,
    line: i,
    text: `match ${i}`,
    query: `q${i % 5}`,
  }));
  const stamp = buildContextProvenance({
    grounding: { text: 'x'.repeat(100), anchorPaths: [], grepHits },
    orient: null,
    task: {},
  });
  const serialized = JSON.stringify(stamp);
  assert.ok(serialized.length < 2048, `serialized size ${serialized.length} exceeds 2048`);
});

test('prior counts read from real task fields', () => {
  const task = {
    priorRejectionFeedback: ['reason1', 'reason2', 'reason3'],
    promptContext: { priorVerdict: { verdict: 'needs-work', reasons: ['r1'] } },
  };
  const stamp = buildContextProvenance({
    grounding: { text: 'x', anchorPaths: [], grepHits: [] },
    orient: null,
    task,
  });
  assert.equal(stamp.priorRejectionCount, 3);
  assert.equal(stamp.priorVerdictCount, 1);
});

test('priorVerdictCount is 0 when verdict is not needs-work', () => {
  const task = {
    promptContext: { priorVerdict: { verdict: 'clean', reasons: [] } },
  };
  const stamp = buildContextProvenance({
    grounding: { text: 'x', anchorPaths: [], grepHits: [] },
    orient: null,
    task,
  });
  assert.equal(stamp.priorVerdictCount, 0);
});

test('orientRan and orientTurns from orient result', () => {
  const stamp = buildContextProvenance({
    grounding: { text: 'x', anchorPaths: [], grepHits: [] },
    orient: { notes: 'n', turnsUsed: 5, skipped: false },
    task: {},
  });
  assert.equal(stamp.orientRan, true);
  assert.equal(stamp.orientTurns, 5);
});

test('orientTurns is null when orient is null', () => {
  const stamp = buildContextProvenance({
    grounding: { text: 'x', anchorPaths: [], grepHits: [] },
    orient: null,
    task: {},
  });
  assert.equal(stamp.orientTurns, null);
});

test('planWasGrounded is true when grounding has text', () => {
  const stamp = buildContextProvenance({
    grounding: { text: 'some text', anchorPaths: [], grepHits: [] },
    orient: null,
    task: {},
  });
  assert.equal(stamp.planWasGrounded, true);
});

test('planWasGrounded is false when grounding is null', () => {
  const stamp = buildContextProvenance({
    grounding: null,
    orient: null,
    task: {},
  });
  assert.equal(stamp.planWasGrounded, false);
});

test('the module returns a stamp with v 2 when grounding is present (the kill switch lives in local-draft.js and is tested there)', () => {
  const stamp = buildContextProvenance({
    grounding: { text: 'x', anchorPaths: [], grepHits: [] },
    orient: null,
    task: {},
  });
  assert.ok(stamp);
  assert.equal(stamp.v, 2);
});

test('a STRING grounding (task._planGrounding, the shape that shadowed the real object) reads as no usable grounding and does not throw', () => {
  const stamp = buildContextProvenance({ grounding: '--- src/foo.js ---\nfunction foo() {}', orient: null, task: {} });
  assert.equal(stamp.planWasGrounded, false);
  assert.equal(stamp.groundingChars, 0);
  assert.equal(stamp.anchorFileCount, 0);
  assert.deepEqual(stamp.anchorPaths, []);
});

test('the real grounding object (text, anchorPaths, grepHits) is read: planWasGrounded true, the chars, the anchors and the grep hit files', () => {
  const stamp = buildContextProvenance({ grounding: { text: 'x'.repeat(40), anchorPaths: ['src/a.js', 'src/b.js'], grepHits: [{ file: 'src/c.js', query: 'q1' }, { file: 'src/c.js', query: 'q2' }] }, orient: null, task: {} });
  assert.deepEqual([stamp.planWasGrounded, stamp.groundingChars, stamp.anchorFileCount, stamp.grepQueryCount, stamp.grepHitFileCount], [true, 40, 2, 2, 1]);
  assert.deepEqual(stamp.anchorPaths, ['src/a.js', 'src/b.js']);
});

test('the size limit: a stamp over 2048 bytes has its anchor and grep-hit lists cut to 6 each; a stamp under the limit keeps all twelve', () => {
  const longPath = (i) => `src/${'deep/'.repeat(18)}file-${i}.js`;
  const many = (n) => Array.from({ length: n }, (_, i) => longPath(i));
  const big = buildContextProvenance({ grounding: { text: 't', anchorPaths: many(12), grepHits: many(12).map((f) => ({ file: f, query: 'q' })) }, orient: null, task: {} });
  assert.equal(JSON.stringify({ ...big, anchorPaths: many(12), grepHitFiles: many(12) }).length > 2048, true, 'the fixture really is over the limit');
  assert.equal(big.anchorPaths.length, 6);
  assert.equal(big.grepHitFiles.length, 6);
  assert.equal(Buffer.byteLength(JSON.stringify(big)) < 2048, true);
  const small = buildContextProvenance({ grounding: { text: 't', anchorPaths: ['src/a.js', 'src/b.js', 'src/c.js'], grepHits: [{ file: 'src/d.js', query: 'q' }] }, orient: null, task: {} });
  assert.equal(small.anchorPaths.length, 3);
  assert.equal(small.grepHitFiles.length, 1);
});

test('grounded adhoc task (substanceGated, grounding with mapPaths and mapStats): v 2, applicable, map fields, at most 12 map paths, all eight mapStats counters', () => {
  const mapPaths = Array.from({ length: 15 }, (_, i) => `docs/map-${i}.md`);
  const mapStats = { enabled: true, matched: 15, included: 15, skippedDuplicate: 0, skippedUnreadable: 0, error: null, truncated: false, droppedByBudget: 0 };
  const stamp = buildContextProvenance({
    grounding: { text: 'x', anchorPaths: ['src/a.js'], grepHits: [], mapPaths, mapStats },
    orient: null,
    task: {},
    substanceGated: true,
  });
  assert.equal(stamp.v, 2);
  assert.equal(stamp.applicable, true);
  assert.equal(stamp.mapFileCount, 15);
  assert.equal(stamp.mapPaths.length, 12);
  assert.deepEqual(Object.keys(stamp.mapStats).sort(), [...MAP_STAT_KEYS].sort());
  assert.equal(stamp.mapStats.matched, 15);
  assert.equal(stamp.mapStats.enabled, true);
});

test('deep_dive-style task (no grounding, substanceGated false): applicable false and no map fields', () => {
  const stamp = buildContextProvenance({ grounding: null, orient: null, task: {}, substanceGated: false });
  assert.equal(stamp.applicable, false);
  assert.equal('mapPaths' in stamp, false);
  assert.equal('mapFileCount' in stamp, false);
  assert.equal('mapStats' in stamp, false);
  const serialized = JSON.stringify(stamp);
  assert.equal(serialized.includes('mapPaths'), false);
  assert.equal(serialized.includes('mapStats'), false);
});

test('substanceGated with no grounding: applicable true, map fields present with null stats and no paths', () => {
  const stamp = buildContextProvenance({ grounding: null, orient: null, task: {}, substanceGated: true });
  assert.equal(stamp.applicable, true);
  assert.equal(stamp.mapFileCount, 0);
  assert.deepEqual(stamp.mapPaths, []);
  for (const key of MAP_STAT_KEYS) assert.equal(stamp.mapStats[key], null);
});

test('oversized stamp is under 2048 bytes and mapPaths is emptied before anchorPaths and grepHitFiles are cut', () => {
  const mapPaths = Array.from({ length: 12 }, (_, i) => `docs/${'nested/'.repeat(25)}map-${i}.md`);
  const anchorPaths = Array.from({ length: 12 }, (_, i) => `src/a-${i}.js`);
  const grepHits = Array.from({ length: 12 }, (_, i) => ({ file: `src/g-${i}.js`, query: 'q' }));
  const stamp = buildContextProvenance({
    grounding: { text: 't', anchorPaths, grepHits, mapPaths, mapStats: { enabled: true } },
    orient: null,
    task: {},
    substanceGated: true,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(stamp)) < 2048);
  assert.deepEqual(stamp.mapPaths, []);
  assert.equal(stamp.anchorPaths.length, 12, 'anchorPaths must not be cut when emptying mapPaths is enough');
  assert.equal(stamp.grepHitFiles.length, 12, 'grepHitFiles must not be cut when emptying mapPaths is enough');
});

test('oversized stamp with every list long is trimmed under 2048 bytes by Buffer.byteLength', () => {
  const longPath = (prefix, i) => `${prefix}${'deep/'.repeat(18)}file-${i}.js`;
  const stamp = buildContextProvenance({
    grounding: {
      text: 't',
      anchorPaths: Array.from({ length: 12 }, (_, i) => longPath('src/', i)),
      grepHits: Array.from({ length: 12 }, (_, i) => ({ file: longPath('lib/', i), query: 'q' })),
      mapPaths: Array.from({ length: 12 }, (_, i) => longPath('docs/', i)),
      mapStats: { enabled: true },
    },
    orient: null,
    task: {},
    substanceGated: true,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(stamp)) < 2048);
  assert.deepEqual(stamp.mapPaths, []);
  assert.ok(stamp.anchorPaths.length <= 6);
  assert.ok(stamp.grepHitFiles.length <= 6);
});

test('a v1-style reader that reads only the v1 keys still reads a v2 stamp without error', () => {
  const stamp = buildContextProvenance({
    grounding: { text: 'abc', anchorPaths: ['src/a.js'], grepHits: [{ file: 'src/b.js', query: 'q' }], mapPaths: ['docs/m.md'], mapStats: { enabled: true } },
    orient: { turnsUsed: 2 },
    task: {},
    substanceGated: true,
  });
  const parsed = JSON.parse(JSON.stringify(stamp));
  const v1Reader = (s) => ({
    v: s.v,
    anchorFileCount: s.anchorFileCount,
    anchorPaths: s.anchorPaths,
    grepHitFiles: s.grepHitFiles,
    groundingChars: s.groundingChars,
    planWasGrounded: s.planWasGrounded,
    orientTurns: s.orientTurns,
  });
  const read = v1Reader(parsed);
  assert.equal(read.v, 2);
  assert.equal(read.planWasGrounded, true);
  assert.equal(read.groundingChars, 3);
  assert.deepEqual(read.anchorPaths, ['src/a.js']);
  for (const key of V1_KEYS) assert.ok(key in parsed, `v1 key ${key} present`);
});
