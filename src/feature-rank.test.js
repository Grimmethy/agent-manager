'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for src/feature-rank.js -- the shared rank map helper.
//
// Coverage:
//   - valid write then read
//   - replace semantics (slug dropped by later push becomes unranked)
//   - invalid payload rejected and old file intact
//   - missing file, corrupt JSON, empty map all return ok:false with the right reason
//   - mtime cache re-reads after a rewrite
//   - audit line written once per state change only
//   - rankForSlug returns null for absent/falsy slug
//   - syncStatus returns correct structure

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const featureRank = require('./feature-rank.js');

// --- Helpers ------------------------------------------------------------------

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'feature-rank-test-'));
}

// Override AGENT_MANAGER_INSTANCES_DIR so tests never touch the real instances dir.
function withInstancesDir(dir, fn) {
  const prev = process.env.AGENT_MANAGER_INSTANCES_DIR;
  process.env.AGENT_MANAGER_INSTANCES_DIR = dir;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_INSTANCES_DIR;
    else process.env.AGENT_MANAGER_INSTANCES_DIR = prev;
  }
}

function cleanupDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function readAuditLines(dir) {
  const file = path.join(dir, 'feature-rank-audit.log');
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return [];
    return raw.split('\n').map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

// --- Tests --------------------------------------------------------------------

test('writeRankMap then readRankMap: round-trip preserves ranks', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      const now = new Date('2026-01-15T10:00:00.000Z');
      const map = { 'auth': 1, 'billing': 2, 'search': 3 };
      const result = featureRank.writeRankMap(map, now);
      assert.equal(result.ok, true);
      assert.equal(result.count, 3);

      const state = featureRank.readRankMap();
      assert.equal(state.ok, true);
      assert.deepEqual(state.ranks, map);
      assert.equal(state.receivedAt, '2026-01-15T10:00:00.000Z');
      assert.equal(state.count, 3);
      assert.equal(state.reason, 'read');

      // File exists on disk
      const rankMapPath = featureRank._getRankMapPath(null);
      assert.ok(fs.existsSync(rankMapPath));
    });
  } finally {
    cleanupDir(dir);
  }
});

test('replace semantics: slug dropped by a later push becomes unranked', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      featureRank.writeRankMap({ a: 1, b: 2, c: 3 }, new Date());
      let state = featureRank.readRankMap();
      assert.equal(state.ok, true);
      assert.deepEqual(state.ranks, { a: 1, b: 2, c: 3 });

      // Push a smaller map -- 'c' is dropped
      featureRank.writeRankMap({ a: 1, b: 2 }, new Date());
      state = featureRank.readRankMap();
      assert.equal(state.ok, true);
      assert.deepEqual(state.ranks, { a: 1, b: 2 });
      assert.equal(state.count, 2);

      // 'c' is now unranked
      assert.equal(featureRank.rankForSlug('c'), null);
      assert.equal(featureRank.rankForSlug('a'), 1);
      assert.equal(featureRank.rankForSlug('b'), 2);
    });
  } finally {
    cleanupDir(dir);
  }
});

test('invalid payload rejected: old file remains intact', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      // Write a valid map first
      featureRank.writeRankMap({ x: 10 }, new Date('2026-01-01T00:00:00.000Z'));
      let state = featureRank.readRankMap();
      assert.equal(state.ok, true);
      assert.equal(state.ranks.x, 10);

      // Try invalid: not an object
      assert.throws(() => featureRank.writeRankMap('string', new Date()), /map must be a plain object/);
      state = featureRank.readRankMap();
      assert.equal(state.ok, true);
      assert.equal(state.ranks.x, 10); // unchanged

      // Try invalid: integer value
      assert.throws(() => featureRank.writeRankMap({ a: 'not-int' }, new Date()), /must be an integer/);
      state = featureRank.readRankMap();
      assert.equal(state.ok, true);
      assert.equal(state.ranks.x, 10); // unchanged

      // Try invalid: too many entries
      const bigMap = {};
      for (let i = 0; i < 5001; i++) bigMap[`s${i}`] = i;
      assert.throws(() => featureRank.writeRankMap(bigMap, new Date()), /exceeds 5000/);
      state = featureRank.readRankMap();
      assert.equal(state.ok, true);
      assert.equal(state.ranks.x, 10); // unchanged

      // Try invalid: non-Date now
      assert.throws(() => featureRank.writeRankMap({ a: 1 }, 'not-a-date'), /not a valid date/);
      state = featureRank.readRankMap();
      assert.equal(state.ok, true);
      assert.equal(state.ranks.x, 10); // unchanged
    });
  } finally {
    cleanupDir(dir);
  }
});

test('missing file returns ok:false with reason "missing"', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      // No write -- file does not exist
      const state = featureRank.readRankMap();
      assert.equal(state.ok, false);
      assert.equal(state.reason, 'missing');

      // rankForSlug on missing file returns null
      assert.equal(featureRank.rankForSlug('anything'), null);

      // syncStatus reports not synced
      const s = featureRank.syncStatus();
      assert.equal(s.synced, false);
    });
  } finally {
    cleanupDir(dir);
  }
});

test('corrupt JSON returns ok:false with reason "unreadable"', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      // Write a valid file first
      featureRank.writeRankMap({ a: 1 }, new Date());
      let state = featureRank.readRankMap();
      assert.equal(state.ok, true);

      // Corrupt the file
      const rankMapPath = featureRank._getRankMapPath(null);
      fs.writeFileSync(rankMapPath, '{invalid json{{{');

      // Force cache invalidation so we re-read
      featureRank._resetCache();
      state = featureRank.readRankMap();
      assert.equal(state.ok, false);
      assert.equal(state.reason, 'unreadable');

      // rankForSlug returns null
      assert.equal(featureRank.rankForSlug('a'), null);
    });
  } finally {
    cleanupDir(dir);
  }
});

test('empty map (no ranks key) returns ok:false with reason "empty"', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      // Write a valid file first
      featureRank.writeRankMap({ a: 1 }, new Date());
      let state = featureRank.readRankMap();
      assert.equal(state.ok, true);

      // Overwrite with empty object
      const rankMapPath = featureRank._getRankMapPath(null);
      fs.writeFileSync(rankMapPath, JSON.stringify({}));
      featureRank._resetCache();
      state = featureRank.readRankMap();
      assert.equal(state.ok, false);
      assert.equal(state.reason, 'empty');

      // Overwrite with ranks: null
      fs.writeFileSync(rankMapPath, JSON.stringify({ ranks: null, receivedAt: 'x', count: 0 }));
      featureRank._resetCache();
      state = featureRank.readRankMap();
      assert.equal(state.ok, false);
      assert.equal(state.reason, 'empty');

      assert.equal(featureRank.rankForSlug('anything'), null);
    });
  } finally {
    cleanupDir(dir);
  }
});

test('mtime cache: re-reads after a rewrite changes mtime', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      const now1 = new Date('2026-06-01T12:00:00.000Z');
      featureRank.writeRankMap({ a: 1 }, now1);
      let state = featureRank.readRankMap();
      assert.equal(state.ok, true);
      assert.equal(state.reason, 'read');
      assert.equal(state.receivedAt, '2026-06-01T12:00:00.000Z');

      // Second read should be cached
      featureRank._resetCache(); // reset cache but file mtime is same
      // Actually, we need to test that when mtime is unchanged we get cached result
      // But we just reset the cache, so it will re-read. Let's test the cache properly:
      state = featureRank.readRankMap(); // this reads and caches
      assert.equal(state.reason, 'read');

      // Now read again -- should be cached (same mtime)
      state = featureRank.readRankMap();
      assert.equal(state.ok, true);
      assert.equal(state.reason, 'cached');

      // Now rewrite the file (changes mtime)
      const now2 = new Date('2026-06-01T12:00:01.000Z');
      featureRank.writeRankMap({ a: 2 }, now2);
      state = featureRank.readRankMap();
      assert.equal(state.ok, true);
      assert.notEqual(state.reason, 'cached'); // should re-read due to mtime change
      assert.equal(state.receivedAt, '2026-06-01T12:00:01.000Z');
      assert.equal(state.ranks.a, 2);
    });
  } finally {
    cleanupDir(dir);
  }
});

test('audit: one line per state change, no duplicates for identical consecutive states', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      featureRank._resetAudit();

      // Initial read of missing file -> audit line: {state: 'missing'}
      featureRank.readRankMap();
      let lines = readAuditLines(dir);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].state, 'missing');

      // Second read of missing file -> no new line (dedup)
      featureRank.readRankMap();
      lines = readAuditLines(dir);
      assert.equal(lines.length, 1); // still one

      // Write a valid file -> audit line: {state: 'ok'}
      featureRank.writeRankMap({ a: 1 }, new Date());
      lines = readAuditLines(dir);
      assert.equal(lines.length, 2);
      assert.equal(lines[1].state, 'ok');

      // Read ok file -> no new line (ok -> ok is no change)
      featureRank.readRankMap();
      lines = readAuditLines(dir);
      assert.equal(lines.length, 2); // still two

      // Corrupt file -> audit line: {state: 'unreadable'}
      const rankMapPath = featureRank._getRankMapPath(null);
      fs.writeFileSync(rankMapPath, '{bad');
      featureRank._resetCache();
      featureRank.readRankMap();
      lines = readAuditLines(dir);
      assert.equal(lines.length, 3);
      assert.equal(lines[2].state, 'unreadable');

      // Read corrupt file again -> no new line (dedup)
      featureRank.readRankMap();
      lines = readAuditLines(dir);
      assert.equal(lines.length, 3); // still three

      // Write valid again -> audit line: {state: 'ok'}
      featureRank.writeRankMap({ b: 2 }, new Date());
      lines = readAuditLines(dir);
      assert.equal(lines.length, 4);
      assert.equal(lines[3].state, 'ok');

      // Verify each line has ts and state fields
      for (const line of lines) {
        assert.ok(line.ts, 'each line has ts');
        assert.ok(line.state, 'each line has state');
      }
    });
  } finally {
    cleanupDir(dir);
  }
});

test('rankForSlug: returns null for absent slug, falsy slug, and non-string slug', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      featureRank.writeRankMap({ auth: 1, billing: 2 }, new Date());
      assert.equal(featureRank.rankForSlug('auth'), 1);
      assert.equal(featureRank.rankForSlug('billing'), 2);
      assert.equal(featureRank.rankForSlug('nonexistent'), null);
      assert.equal(featureRank.rankForSlug(null), null);
      assert.equal(featureRank.rankForSlug(''), null);
      assert.equal(featureRank.rankForSlug(123), null); // non-string
    });
  } finally {
    cleanupDir(dir);
  }
});

test('syncStatus: correct structure for synced and unsynced states', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      // Missing file
      let s = featureRank.syncStatus();
      assert.equal(s.synced, false);
      assert.equal(s.reason, 'missing');
      assert.equal(s.receivedAt, undefined);
      assert.equal(s.count, undefined);

      // After write
      featureRank.writeRankMap({ a: 1 }, new Date('2026-01-01T00:00:00.000Z'));
      s = featureRank.syncStatus();
      assert.equal(s.synced, true);
      assert.equal(s.reason, 'read');
      assert.equal(s.receivedAt, '2026-01-01T00:00:00.000Z');
      assert.equal(s.count, 1);

      // After corrupt
      const rankMapPath = featureRank._getRankMapPath(null);
      fs.writeFileSync(rankMapPath, '{bad');
      featureRank._resetCache();
      s = featureRank.syncStatus();
      assert.equal(s.synced, false);
      assert.equal(s.reason, 'unreadable');
    });
  } finally {
    cleanupDir(dir);
  }
});

test('atomic write: no partial file on crash-like conditions (temp file cleanup)', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      featureRank.writeRankMap({ a: 1 }, new Date());
      const rankMapPath = featureRank._getRankMapPath(null);
      assert.ok(fs.existsSync(rankMapPath));

      // No leftover temp files in the instances dir
      const files = fs.readdirSync(dir);
      const tmpFiles = files.filter((f) => f.includes('.tmp'));
      assert.equal(tmpFiles.length, 0, `no temp files left, found: ${tmpFiles.join(', ')}`);
    });
  } finally {
    cleanupDir(dir);
  }
});

// --- the command line the dashboard route runs, and the folder the first push needs ---
test('writeRankMap creates the instances folder when it does not exist yet', () => {
  const dir = path.join(makeTmpDir(), 'not', 'there', 'yet');
  withInstancesDir(dir, () => {
    featureRank._resetCache();
    assert.equal(featureRank.writeRankMap({ a: 1 }, new Date()).count, 1);
    assert.equal(featureRank.readRankMap().ranks.a, 1);
  });
});

test('cli write takes the whole map on stdin and replaces the old one; a refused map exits 1, says why and leaves the file untouched', () => {
  const dir = makeTmpDir();
  withInstancesDir(dir, () => {
    featureRank._resetCache();
    const run = (argv, stdin) => { const out = []; const code = featureRank.cli(argv, { stdin: () => stdin, out: (s) => out.push(s), env: {}, now: () => new Date('2026-11-30T12:00:00Z') }); return [code, out.join('')]; };
    const [code, text] = run(['write'], JSON.stringify({ a: 2, b: 1 }));
    assert.deepEqual([code, JSON.parse(text)], [0, { ok: true, count: 2, receivedAt: '2026-11-30T12:00:00.000Z' }]);
    assert.deepEqual(JSON.parse(run(['write'], JSON.stringify({ c: 1 }))[1]).count, 1);
    featureRank._resetCache();
    assert.deepEqual(featureRank.readRankMap().ranks, { c: 1 }, 'the whole map was replaced');
    for (const [bad, why] of [[JSON.stringify({ a: 'first' }), /must be an integer/], ['{}', /must not be empty/], ['[1]', /plain object/], ['not json', /not JSON/]]) {
      const [c, t] = run(['write'], bad);
      assert.equal(c, 1);
      assert.equal(JSON.parse(t).ok, false);
      assert.match(JSON.parse(t).error, why);
    }
    featureRank._resetCache();
    assert.deepEqual(featureRank.readRankMap().ranks, { c: 1 }, 'a refused push left the old map');
    const [sc, st] = run(['status']);
    assert.deepEqual([sc, JSON.parse(st)], [0, { ranks: { c: 1 }, meta: {}, receivedAt: '2026-11-30T12:00:00.000Z', count: 1, synced: true, reason: null }]);
    assert.equal(run(['other'])[0], 2);
  });
});

test('cli status with no map: synced false, reason missing, empty ranks, exit 0', () => {
  const dir = makeTmpDir();
  withInstancesDir(dir, () => {
    featureRank._resetCache();
    const out = [];
    assert.equal(featureRank.cli(['status'], { out: (s) => out.push(s), env: {} }), 0);
    assert.deepEqual(JSON.parse(out.join('')), { ranks: {}, meta: {}, receivedAt: null, count: 0, synced: false, reason: 'missing' });
  });
});

test('object-form slugs: accepted, ranks and meta split on write and read back', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      featureRank._resetCache();
      featureRank.writeRankMap({ a: { rank: 1, repo: 'x', done: true }, b: 2, c: { rank: 3 } }, new Date('2026-02-01T00:00:00.000Z'));
      const onDisk = JSON.parse(fs.readFileSync(featureRank._getRankMapPath(null), 'utf8'));
      assert.deepEqual(onDisk.ranks, { a: 1, b: 2, c: 3 });
      assert.deepEqual(onDisk.meta, { a: { repo: 'x', done: true }, c: {} });
      featureRank._resetCache();
      const state = featureRank.readRankMap();
      assert.equal(state.ok, true);
      assert.deepEqual(state.meta, { a: { repo: 'x', done: true }, c: {} });
      assert.equal(featureRank.rankForSlug('a'), 1);
      assert.equal(featureRank.rankForSlug('b'), 2);
    });
  } finally {
    cleanupDir(dir);
  }
});

test('bad repo or bad done is rejected and the previous map file stays byte-identical', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      featureRank._resetCache();
      featureRank.writeRankMap({ x: 10 }, new Date('2026-03-01T00:00:00.000Z'));
      const file = featureRank._getRankMapPath(null);
      const before = fs.readFileSync(file);
      for (const bad of [{ rank: 1, repo: '' }, { rank: 1, repo: 5 }, { rank: 1, done: 'yes' }, { rank: 'x' }]) {
        assert.throws(() => featureRank.writeRankMap({ a: bad }, new Date()));
        assert.deepEqual(fs.readFileSync(file), before);
      }
    });
  } finally {
    cleanupDir(dir);
  }
});

test('a file without meta still reads, with meta defaulting to {}', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      featureRank._resetCache();
      fs.writeFileSync(featureRank._getRankMapPath(null), JSON.stringify({ ranks: { a: 1 }, receivedAt: '2026-04-01T00:00:00.000Z', count: 1 }));
      const state = featureRank.readRankMap();
      assert.equal(state.ok, true);
      assert.deepEqual(state.meta, {});
      assert.equal(state.ranks.a, 1);
    });
  } finally {
    cleanupDir(dir);
  }
});

test('a cache hit returns meta', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      featureRank._resetCache();
      featureRank.writeRankMap({ a: { rank: 1, repo: 'r' } }, new Date('2026-05-01T00:00:00.000Z'));
      let state = featureRank.readRankMap();
      assert.equal(state.reason, 'read');
      state = featureRank.readRankMap();
      assert.equal(state.reason, 'cached');
      assert.deepEqual(state.meta, { a: { repo: 'r' } });
    });
  } finally {
    cleanupDir(dir);
  }
});

// --- the claim order's band rule (FF-1/1d): one function for both claim paths ---
test('compareFeatureBand: premium, then ranked by rank ascending, then unranked; 0 inside a band so the caller keeps its own order', () => {
  const { compareFeatureBand, featureBand } = featureRank;
  const P = { premium: true, rank: null }; const PR = { premium: true, rank: 1 };
  const R1 = { premium: false, rank: 1 }; const R5 = { premium: false, rank: 5 }; const U = { premium: false, rank: null };
  assert.deepEqual([featureBand(true, 3), featureBand(false, 3), featureBand(false, 0), featureBand(false, null), featureBand(false, undefined), featureBand(false, 1.5)], [0, 1, 1, 2, 2, 2]);
  assert.ok(compareFeatureBand(P, R1) < 0 && compareFeatureBand(R1, P) > 0, 'premium beats rank 1');
  assert.ok(compareFeatureBand(R5, U) < 0 && compareFeatureBand(U, R5) > 0, 'ranked beats unranked');
  assert.ok(compareFeatureBand(R1, R5) < 0 && compareFeatureBand(R5, R1) > 0, 'lower rank first');
  assert.equal(compareFeatureBand(P, PR), 0, 'a rank does not order two premium tasks');
  assert.equal(compareFeatureBand(U, { premium: false, rank: null }), 0);
  assert.equal(compareFeatureBand(R5, { premium: false, rank: 5 }), 0);
  assert.deepEqual([U, R5, P, R1].sort(compareFeatureBand), [P, R1, R5, U]);
});

test('rankForTask reads the task\'s featureSlug from the live map; null without a slug, an unlisted slug or a map', () => {
  const dir = makeTmpDir();
  withInstancesDir(dir, () => {
    featureRank._resetCache();
    assert.equal(featureRank.rankForTask({ featureSlug: 'a' }), null, 'no map');
    featureRank.writeRankMap({ a: 3 }, new Date());
    assert.equal(featureRank.rankForTask({ featureSlug: 'a' }), 3);
    assert.equal(featureRank.rankForTask({ featureSlug: 'b' }), null);
    assert.equal(featureRank.rankForTask({}), null);
    assert.equal(featureRank.rankForTask(null), null);
    assert.equal(featureRank.rankForTask({ featureSlug: 7 }), null);
  });
});

// --- a hub piece takes its hub's feature at claim time (FF-1/1e, part A) ---
function queueWithHub(hubId, hubRecord) {
  const dir = makeTmpDir();
  fs.mkdirSync(path.join(dir, 'queue', 'coordinating'), { recursive: true });
  if (hubRecord !== undefined) fs.writeFileSync(path.join(dir, 'queue', 'coordinating', `${hubId}.json`), typeof hubRecord === 'string' ? hubRecord : JSON.stringify(hubRecord));
  return dir;
}

test('resolveFeatureSlug: own slug first, else the owning hub\'s, else null; each hub record is read once per cache', () => {
  const { resolveFeatureSlug } = featureRank;
  const dir = queueWithHub('hub-1', { id: 'hub-1', featureSlug: ' feature-a ' });
  assert.equal(resolveFeatureSlug(dir, { parentHub: 'hub-1' }), 'feature-a', 'a child without a slug takes its hub\'s');
  assert.equal(resolveFeatureSlug(dir, { promptContext: { decomposedFrom: 'hub-1' } }), 'feature-a');
  assert.equal(resolveFeatureSlug(dir, { parentHub: 'hub-1', featureSlug: 'feature-own' }), 'feature-own', 'a child with its own slug keeps it');
  assert.equal(resolveFeatureSlug(dir, { parentHub: 'hub-gone' }), null, 'no hub record');
  assert.equal(resolveFeatureSlug(queueWithHub('hub-2', { id: 'hub-2' }), { parentHub: 'hub-2' }), null, 'a hub without a slug');
  assert.equal(resolveFeatureSlug(queueWithHub('hub-3', 'not json'), { parentHub: 'hub-3' }), null);
  assert.equal(resolveFeatureSlug(dir, { title: 'plain' }), null);
  assert.equal(resolveFeatureSlug(dir, null), null);
  assert.equal(resolveFeatureSlug(undefined, { parentHub: 'hub-1' }), null);
  const cache = new Map();
  assert.equal(resolveFeatureSlug(dir, { parentHub: 'hub-1' }, cache), 'feature-a');
  fs.writeFileSync(path.join(dir, 'queue', 'coordinating', 'hub-1.json'), JSON.stringify({ featureSlug: 'changed' }));
  assert.equal(resolveFeatureSlug(dir, { parentHub: 'hub-1' }, cache), 'feature-a', 'the cache answers within a tick');
  assert.equal(resolveFeatureSlug(dir, { parentHub: 'hub-1' }, new Map()), 'changed');
  assert.equal(resolveFeatureSlug(dir, { parentHub: 'hub-gone' }, cache), null);
  assert.deepEqual([...cache.entries()], [['hub-1', 'feature-a'], ['hub-gone', null]]);
});

test('rankForTask with the queue given ranks a hub piece by its hub\'s slug; without it only the task\'s own slug counts', () => {
  const dir = queueWithHub('hub-1', { featureSlug: 'feature-a' });
  withInstancesDir(makeTmpDir(), () => {
    featureRank._resetCache();
    featureRank.writeRankMap({ 'feature-a': 4, 'feature-own': 9 }, new Date());
    const piece = { parentHub: 'hub-1' };
    assert.equal(featureRank.rankForTask(piece, undefined, { pipelineDir: dir, cache: new Map() }), 4);
    assert.equal(featureRank.rankForTask({ ...piece, featureSlug: 'feature-own' }, undefined, { pipelineDir: dir }), 9);
    assert.equal(featureRank.rankForTask(piece), null);
    assert.equal(featureRank.rankForTask({ parentHub: 'hub-gone' }, undefined, { pipelineDir: dir }), null);
  });
});

// --- focusRepo(): the repo the pipeline works on, plus one audit line per focus change (HUB1170 1/2) ---
function focusLines(dir) {
  return readAuditLines(dir).filter((l) => 'focusRepo' in l);
}

test('focusRepo: returns the repo of the lowest-rank non-Done slug', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      featureRank._resetCache();
      featureRank._resetAudit();
      featureRank.writeRankMap({
        b: { rank: 2, repo: 'repo-b' },
        a: { rank: 1, repo: 'repo-a' },
        c: { rank: 3, repo: 'repo-c' },
      }, new Date());
      assert.equal(featureRank.focusRepo(), 'repo-a');
    });
  } finally {
    cleanupDir(dir);
  }
});

test('focusRepo: done features are skipped', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      featureRank._resetCache();
      featureRank._resetAudit();
      featureRank.writeRankMap({
        a: { rank: 1, repo: 'repo-a', done: true },
        b: { rank: 2, repo: 'repo-b' },
      }, new Date());
      assert.equal(featureRank.focusRepo(), 'repo-b');
    });
  } finally {
    cleanupDir(dir);
  }
});

test('focusRepo: entries without a repo are skipped', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      featureRank._resetCache();
      featureRank._resetAudit();
      featureRank.writeRankMap({
        a: 1,
        b: { rank: 2, repo: 'repo-b' },
      }, new Date());
      assert.equal(featureRank.focusRepo(), 'repo-b');
    });
  } finally {
    cleanupDir(dir);
  }
});

test('focusRepo: missing, broken, empty and done-only maps return null and do not throw', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      featureRank._resetCache();
      featureRank._resetAudit();
      assert.doesNotThrow(() => assert.equal(featureRank.focusRepo(), null), 'missing');

      fs.writeFileSync(featureRank._getRankMapPath(null), '{bad');
      featureRank._resetCache();
      assert.doesNotThrow(() => assert.equal(featureRank.focusRepo(), null), 'broken');

      fs.writeFileSync(featureRank._getRankMapPath(null), JSON.stringify({ ranks: {}, receivedAt: '2026-07-01T00:00:00.000Z', count: 0 }));
      featureRank._resetCache();
      assert.doesNotThrow(() => assert.equal(featureRank.focusRepo(), null), 'empty');

      featureRank.writeRankMap({ a: { rank: 1, repo: 'repo-a', done: true } }, new Date());
      featureRank._resetCache();
      assert.doesNotThrow(() => assert.equal(featureRank.focusRepo(), null), 'done-only');
    });
  } finally {
    cleanupDir(dir);
  }
});

test('focusRepo: one audit line per focus change, none for identical consecutive focus', () => {
  const dir = makeTmpDir();
  try {
    withInstancesDir(dir, () => {
      featureRank._resetCache();
      featureRank._resetAudit();
      featureRank.writeRankMap({
        a: { rank: 1, repo: 'repo-a' },
        b: { rank: 2, repo: 'repo-b' },
      }, new Date());

      assert.equal(featureRank.focusRepo(), 'repo-a');
      let lines = focusLines(dir);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].focusRepo, 'repo-a');
      assert.equal(lines[0].slug, 'a');
      assert.equal(lines[0].reason, 'top-ranked');
      assert.ok(lines[0].ts, 'line has ts');

      assert.equal(featureRank.focusRepo(), 'repo-a');
      assert.equal(focusLines(dir).length, 1, 'same focus again adds no line');

      featureRank.writeRankMap({
        a: { rank: 1, repo: 'repo-a', done: true },
        b: { rank: 2, repo: 'repo-b' },
      }, new Date());
      assert.equal(featureRank.focusRepo(), 'repo-b');
      lines = focusLines(dir);
      assert.equal(lines.length, 2);
      assert.equal(lines[1].focusRepo, 'repo-b');
      assert.equal(lines[1].slug, 'b');

      assert.equal(featureRank.focusRepo(), 'repo-b');
      assert.equal(focusLines(dir).length, 2, 'repeat adds no line');
    });
  } finally {
    cleanupDir(dir);
  }
});
