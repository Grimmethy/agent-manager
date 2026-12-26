'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { detectStaleDecomposePremise } = require('../src/decompose-premise-check.js');

// In-memory file of `lineCount` lines; `marker` is written on `markerLine` (1-indexed).
function fileText(lineCount, marker, markerLine) {
  const lines = [];
  for (let i = 1; i <= lineCount; i += 1) lines.push(i === markerLine ? marker : `// filler ${i}`);
  return lines.join('\n');
}

function task(cited, anchor, title = 'Re-ground citations') {
  return {
    title,
    promptContext: {
      decomposedFrom: { id: 'parent' },
      rawText: `In src/target.js, line ${cited} is where \`${anchor}\` lives.`,
    },
  };
}

function run(cited, real, anchor, text) {
  return detectStaleDecomposePremise(task(cited, anchor), {
    repoRoot: '/repo',
    lineCountFn: () => real,
    textFn: () => text,
  });
}

const PAIRS = [
  { cited: 830, real: 364, anchor: 'handleCitedThing' },
  { cited: 2209, real: 1971, anchor: 'buildLedgerRow' },
  { cited: 227, real: 127, anchor: 'parseQuotedAnchor' },
];

for (const { cited, real, anchor } of PAIRS) {
  test(`cited ${cited} vs ${real} lines: target present proceeds`, () => {
    const r = run(cited, real, anchor, fileText(real, `function ${anchor}() {}`, 10));
    assert.equal(r, null);
  });

  test(`cited ${cited} vs ${real} lines: target absent blocks and names the anchor`, () => {
    const r = run(cited, real, anchor, fileText(real, null, 0));
    assert.equal(r.stale, true);
    const detail = r.findings.map((f) => f.detail).join('\n');
    assert.match(detail, /target not found/);
    assert.ok(detail.includes(anchor), `detail should name ${anchor}: ${detail}`);
  });
}

test('title anchor is used when the body has no quoted text', () => {
  const t = {
    title: 'Fix the "titleAnchor" branch',
    promptContext: { decomposedFrom: { id: 'parent' }, rawText: 'In src/target.js, line 830 is the cited spot.' },
  };
  const ok = detectStaleDecomposePremise(t, { repoRoot: '/repo', lineCountFn: () => 364, textFn: () => fileText(364, 'const titleAnchor = 1;', 5) });
  assert.equal(ok, null);
  const blocked = detectStaleDecomposePremise(t, { repoRoot: '/repo', lineCountFn: () => 364, textFn: () => fileText(364, null, 0) });
  assert.equal(blocked.stale, true);
  assert.ok(blocked.findings[0].detail.includes('titleAnchor'));
});

test('requeue feedback naming the right file lets a corrected citation pass', () => {
  const t = {
    title: 'Re-ground citations',
    promptContext: {
      decomposedFrom: { id: 'parent' },
      rawText: 'In src/target.js, line 830 is where `handleCitedThing` lives.',
      priorRejectionFeedback: ['Wrong file: handleCitedThing lives in src/right.js, not src/target.js.'],
    },
  };
  const texts = { 'src/target.js': fileText(364, null, 0), 'src/right.js': fileText(364, 'function handleCitedThing() {}', 10) };
  const r = detectStaleDecomposePremise(t, { repoRoot: '/repo', lineCountFn: () => 364, textFn: (_root, p) => texts[p] });
  assert.equal(r, null);
});

test('requeue feedback naming a file without the target still blocks', () => {
  const t = {
    title: 'Re-ground citations',
    promptContext: {
      decomposedFrom: { id: 'parent' },
      rawText: 'In src/target.js, line 830 is where `handleCitedThing` lives.',
      priorRejectionFeedback: ['Check src/other.js instead.'],
    },
  };
  const texts = { 'src/target.js': fileText(364, null, 0), 'src/other.js': fileText(364, null, 0) };
  const r = detectStaleDecomposePremise(t, { repoRoot: '/repo', lineCountFn: () => 364, textFn: (_root, p) => texts[p] });
  assert.equal(r.stale, true);
  assert.match(r.findings[0].detail, /target not found/);
});

test('unreadable file text keeps the existing line-count finding', () => {
  const r = run(830, 364, 'handleCitedThing', null);
  assert.equal(r.stale, true);
  assert.match(r.findings[0].detail, /lines long now/);
});
