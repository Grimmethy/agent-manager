'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const grounding = require('../src/plan-grounding.js');

const MODULE = require.resolve('../src/codebase-map-grounding.js');
const TASK = { source: 'manual', promptContext: { rawText: 'Fix anchorFn in `src/anchor.js` so mappedFn works' } };
const ANCHOR_HEADER = 'FILES THIS TASK NAMES';
const MAP_HEADER = 'CODEBASE MAP MATCHES';

function makeRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'map-ground-'));
  for (const rel of Object.keys(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, files[rel]);
  }
  return root;
}

function baseRepo(extra) {
  return makeRepo(Object.assign({
    'src/anchor.js': 'function anchorFn() { return 1; }',
    'src/mapped.js': 'function mappedFn() { return 2; }',
  }, extra || {}));
}

function stubMatcher(impl) {
  const calls = { n: 0 };
  require.cache[MODULE] = {
    id: MODULE, filename: MODULE, loaded: true,
    exports: { matchCodebaseMap: (args) => { calls.n += 1; return impl(args); } },
  };
  return calls;
}

function restoreMatcher() { delete require.cache[MODULE]; }

function run(repoRoot, envValue) {
  const prev = process.env.AGENT_MANAGER_MAP_GROUNDING;
  if (envValue === undefined) delete process.env.AGENT_MANAGER_MAP_GROUNDING;
  else process.env.AGENT_MANAGER_MAP_GROUNDING = envValue;
  try {
    return grounding.buildPlanGrounding(TASK, { repoRoot });
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_MAP_GROUNDING;
    else process.env.AGENT_MANAGER_MAP_GROUNDING = prev;
  }
}

test('protected case: anchor plus a distinct map match', () => {
  const repoRoot = baseRepo();
  const calls = stubMatcher(() => ['src/mapped.js']);
  try {
    const out = run(repoRoot, undefined);
    assert.deepStrictEqual(out.mapPaths, ['src/mapped.js']);
    assert.deepStrictEqual(out.anchorPaths, ['src/anchor.js']);
    assert.ok(out.text.indexOf(MAP_HEADER) > out.text.indexOf(ANCHOR_HEADER));
    assert.strictEqual(calls.n, 1);
  } finally { restoreMatcher(); }
});

for (const off of ['0', 'false']) {
  test('kill switch off with ' + off + ': no matcher call, no map section', () => {
    const repoRoot = baseRepo();
    const calls = stubMatcher(() => ['src/mapped.js']);
    try {
      const out = run(repoRoot, off);
      assert.strictEqual(calls.n, 0);
      assert.deepStrictEqual(out.mapPaths, []);
      assert.strictEqual(out.mapStats.enabled, false);
      assert.ok(!out.text.includes(MAP_HEADER));
    } finally { restoreMatcher(); }
  });
}

for (const on of [undefined, '1']) {
  test('kill switch on with ' + String(on) + ': map section present', () => {
    const repoRoot = baseRepo();
    stubMatcher(() => ['src/mapped.js']);
    try {
      const out = run(repoRoot, on);
      assert.deepStrictEqual(out.mapPaths, ['src/mapped.js']);
      assert.strictEqual(out.mapStats.enabled, true);
    } finally { restoreMatcher(); }
  });
}

test('same basename in a different directory is kept', () => {
  const repoRoot = baseRepo({ 'lib/anchor.js': 'function other() { return 3; }' });
  stubMatcher(() => ['lib/anchor.js']);
  try {
    const out = run(repoRoot, undefined);
    assert.deepStrictEqual(out.mapPaths, ['lib/anchor.js']);
    assert.deepStrictEqual(out.anchorPaths, ['src/anchor.js']);
  } finally { restoreMatcher(); }
});

test('anchor duplicate with ./ prefix is counted, not duplicated', () => {
  const repoRoot = baseRepo();
  stubMatcher(() => ['./src/anchor.js']);
  try {
    const out = run(repoRoot, undefined);
    assert.deepStrictEqual(out.mapPaths, []);
    assert.strictEqual(out.mapStats.skippedDuplicate, 1);
  } finally { restoreMatcher(); }
});

test('unreadable map file does not stop the other map files', () => {
  const repoRoot = baseRepo();
  stubMatcher(() => ['src/missing.js', 'src/mapped.js']);
  try {
    const out = run(repoRoot, undefined);
    assert.deepStrictEqual(out.mapPaths, ['src/mapped.js']);
    assert.strictEqual(out.mapStats.skippedUnreadable, 1);
  } finally { restoreMatcher(); }
});

test('matcher throws: error recorded, grounding still returned', () => {
  const repoRoot = baseRepo();
  stubMatcher(() => { throw new Error('boom'); });
  try {
    const out = run(repoRoot, undefined);
    assert.ok(out && out.text.includes(ANCHOR_HEADER));
    assert.deepStrictEqual(out.mapPaths, []);
    assert.ok(String(out.mapStats.error).includes('boom'));
  } finally { restoreMatcher(); }
});

test('ordering: anchor < map < grep (grep check applies when grep hits exist)', () => {
  const repoRoot = baseRepo();
  stubMatcher(() => ['src/mapped.js']);
  try {
    const out = run(repoRoot, undefined);
    const a = out.text.indexOf(ANCHOR_HEADER);
    const m = out.text.indexOf(MAP_HEADER);
    const g = out.text.indexOf('GREP HITS');
    assert.ok(a >= 0 && m >= 0);
    assert.ok(a < m);
    if (g >= 0) assert.ok(m < g);
  } finally { restoreMatcher(); }
});

test('bound: text.length is at most PLAN_GROUNDING_MAX_CHARS exactly', () => {
  const repoRoot = baseRepo({
    'src/anchor.js': 'a'.repeat(9000),
    'src/mapped.js': 'b'.repeat(9000),
  });
  stubMatcher(() => ['src/mapped.js']);
  try {
    const out = run(repoRoot, undefined);
    assert.ok(out.text.length <= grounding.PLAN_GROUNDING_MAX_CHARS);
  } finally { restoreMatcher(); }
});

// Long hit lines, so the hits the grep tool returns add up to more than the reserved share.
const HIT_LINES = Array.from({ length: 400 }, (_, i) => `const GREPME_TOKEN_${i} = '${'h'.repeat(1200)}';`).join('\n');

// GREP_HITS_RESERVED_CHARS (context-system-core FF-3/3a): grep hits keep a share of the bound when named files and map matches would fill it.
function bigRepo(withHits) {
  const files = {};
  for (const n of [1, 2, 3]) files[`src/a${n}.js`] = 'function a' + n + 'Fn() {}\n' + 'a'.repeat(6000);
  for (const n of [1, 2, 3]) files[`src/m${n}.js`] = 'function m' + n + 'Fn() {}\n' + 'm'.repeat(6000);
  if (withHits) files['src/hits.js'] = HIT_LINES;
  return makeRepo(files);
}
const BIG_TASK = (hits) => ({ source: 'manual', domain: 'adhoc', promptContext: { rawText: 'Edit `src/a1.js` `src/a2.js` `src/a3.js`' + (hits ? ' where GREPME_TOKEN is used' : '') } });
function runBig(repoRoot, hits) {
  const prev = { root: process.env.AGENT_MANAGER_REPO_ROOT, grep: process.env.AGENT_MANAGER_GREP_DIRS };
  process.env.AGENT_MANAGER_REPO_ROOT = repoRoot;
  process.env.AGENT_MANAGER_GREP_DIRS = 'src';
  try { return grounding.buildPlanGrounding(BIG_TASK(hits), { repoRoot }); } finally {
    for (const [k, v] of [['AGENT_MANAGER_REPO_ROOT', prev.root], ['AGENT_MANAGER_GREP_DIRS', prev.grep]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test('reserve: 3 large named files, 3 large map files and grep hits stay within the bound and keep the grep hits', () => {
  const repoRoot = bigRepo(true);
  stubMatcher(() => ['src/m1.js', 'src/m2.js', 'src/m3.js']);
  try {
    const out = runBig(repoRoot, true);
    assert.ok(out.grepHits.length > 0, 'the fixture produces grep hits');
    assert.ok(out.text.length <= grounding.PLAN_GROUNDING_MAX_CHARS, `text was ${out.text.length}`);
    assert.ok(out.text.includes('GREP HITS'), 'grep section present');
    assert.ok(out.text.includes('src/hits.js:1: const GREPME_TOKEN_0'), 'the first grep hit survives');
    const grepPart = out.text.slice(out.text.indexOf('GREP HITS'));
    assert.ok(grepPart.length >= grounding.GREP_HITS_RESERVED_CHARS - 10, `grep part was ${grepPart.length}`);
    assert.ok(out.text.includes('...[grounding truncated]'), 'files and map were the ones cut');
  } finally { restoreMatcher(); }
});

test('reserve: with no grep hits the full budget goes to the files', () => {
  const repoRoot = bigRepo(false);
  stubMatcher(() => ['src/m1.js', 'src/m2.js', 'src/m3.js']);
  try {
    const out = runBig(repoRoot, false);
    assert.equal(out.text.includes('GREP HITS'), false);
    assert.ok(out.text.length <= grounding.PLAN_GROUNDING_MAX_CHARS);
    assert.ok(out.text.length >= grounding.PLAN_GROUNDING_MAX_CHARS - 50, `files used only ${out.text.length} of the bound`);
  } finally { restoreMatcher(); }
});

test('reserve: when the files are small, grep hits may use more than the reserved share', () => {
  const repoRoot = makeRepo({ 'src/a1.js': 'function a1Fn() {}', 'src/hits.js': HIT_LINES });
  stubMatcher(() => []);
  try {
    const prev = process.env.AGENT_MANAGER_GREP_DIRS;
    process.env.AGENT_MANAGER_REPO_ROOT = repoRoot; process.env.AGENT_MANAGER_GREP_DIRS = 'src';
    const out = grounding.buildPlanGrounding({ source: 'manual', domain: 'adhoc', promptContext: { rawText: 'Edit `src/a1.js` where GREPME_TOKEN is used' } }, { repoRoot });
    if (prev === undefined) delete process.env.AGENT_MANAGER_GREP_DIRS; else process.env.AGENT_MANAGER_GREP_DIRS = prev;
    const grepPart = out.text.slice(out.text.indexOf('GREP HITS'));
    assert.ok(grepPart.length > grounding.GREP_HITS_RESERVED_CHARS, `grep part was ${grepPart.length}`);
    assert.ok(out.text.length <= grounding.PLAN_GROUNDING_MAX_CHARS);
  } finally { restoreMatcher(); }
});

// FF-3/3b (context-system-core): a map citation contributes its cited window, not the head of the file.
function mapRowRepo(citeText, files) {
  return makeRepo(Object.assign({ 'docs/agents/codebase-map.md': '# Map\n\n| Mapped thing | `' + citeText + '` |\n' }, files));
}
function runMapped(repoRoot) {
  const prev = process.env.AGENT_MANAGER_MAP_GROUNDING;
  delete process.env.AGENT_MANAGER_MAP_GROUNDING;
  restoreMatcher();
  try {
    return grounding.buildPlanGrounding({ source: 'manual', promptContext: { rawText: 'Change the mapped thing now' } }, { repoRoot });
  } finally {
    if (prev !== undefined) process.env.AGENT_MANAGER_MAP_GROUNDING = prev;
  }
}
const numbered = (n) => Array.from({ length: n }, (_, i) => 'line' + (i + 1)).join('\n');

test('FF-3/3b: a ranged citation contributes its lines plus 10 of context each side', () => {
  const repoRoot = mapRowRepo('src/big.js:15-16', { 'src/big.js': numbered(30) });
  const out = runMapped(repoRoot);
  assert.deepStrictEqual(out.mapPaths, ['src/big.js']);
  const expected = Array.from({ length: 22 }, (_, i) => 'line' + (i + 5)).join('\n');
  assert.ok(out.text.includes('```\n' + expected + '\n```'), out.text);
  assert.ok(!out.text.includes('line27'));
  assert.ok(!out.text.includes('line4\n'));
});

test('FF-3/3b: a #symbol citation contributes the definition block, at most 80 lines', () => {
  const body = Array.from({ length: 100 }, (_, i) => '  step' + i + '();');
  const src = ['const pad = 1;', 'function target(x) {'].concat(body, ['}']).join('\n');
  const repoRoot = mapRowRepo('src/sym.js#target', { 'src/sym.js': src });
  const out = runMapped(repoRoot);
  const block = out.text.slice(out.text.indexOf('--- src/sym.js ---'));
  assert.ok(block.includes('function target(x) {'));
  assert.ok(!block.includes('const pad = 1;'));
  assert.ok(block.includes('  step78();'));
  assert.ok(!block.includes('  step79();'));
});

test('FF-3/3b: a plain citation still contributes the head of the file', () => {
  const content = 'x\n'.repeat(3000);
  const repoRoot = mapRowRepo('src/plain.js', { 'src/plain.js': content });
  const out = runMapped(repoRoot);
  assert.ok(out.text.includes('```\n' + content.slice(0, 4000) + '\n```'));
});

test('FF-3/3b: an out-of-range citation is clamped to the file and does not throw', () => {
  const repoRoot = mapRowRepo('src/short.js:5-99', { 'src/short.js': 'a\nb\nc\n' });
  const out = runMapped(repoRoot);
  assert.ok(out.text.includes('```\na\nb\nc\n\n```'), out.text);
});

test('FF-3/3b: windowFor returns null without a citation and clamps a range past the end', () => {
  const { windowFor } = require('../src/codebase-map-grounding.js');
  assert.equal(windowFor('a\nb', null), null);
  assert.equal(windowFor('a\nb', { range: null, symbol: null }), null);
  assert.equal(windowFor('a\nb', { range: { start: 9, end: 9 }, symbol: null }), 'a\nb');
});

test('GREP_HITS_RESERVED_CHARS is exported and is 3000', () => {
  assert.equal(grounding.GREP_HITS_RESERVED_CHARS, 3000);
});

test('reserve: the grep section, header and marker included, never exceeds GREP_HITS_MAX_CHARS', () => {
  const longHits = Array.from({ length: 400 }, (_, i) => `const GREPME_TOKEN_${i} = '${'h'.repeat(2500)}';`).join('\n');
  const repoRoot = makeRepo({ 'src/a1.js': 'function a1Fn() {}', 'src/hits.js': longHits });
  stubMatcher(() => []);
  const prev = { root: process.env.AGENT_MANAGER_REPO_ROOT, grep: process.env.AGENT_MANAGER_GREP_DIRS };
  try {
    process.env.AGENT_MANAGER_REPO_ROOT = repoRoot; process.env.AGENT_MANAGER_GREP_DIRS = 'src';
    const out = grounding.buildPlanGrounding({ source: 'manual', domain: 'adhoc', promptContext: { rawText: 'Edit `src/a1.js` where GREPME_TOKEN is used' } }, { repoRoot });
    const grepPart = out.text.slice(out.text.indexOf('GREP HITS'));
    assert.ok(out.text.includes('...[grep hits truncated]'), 'the hits were cut');
    assert.ok(grepPart.length <= grounding.GREP_HITS_MAX_CHARS, `grep part was ${grepPart.length}`);
    assert.ok(grepPart.length >= grounding.GREP_HITS_MAX_CHARS - 50, `grep part used only ${grepPart.length}`);
  } finally {
    restoreMatcher();
    for (const [k, v] of [['AGENT_MANAGER_REPO_ROOT', prev.root], ['AGENT_MANAGER_GREP_DIRS', prev.grep]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});
