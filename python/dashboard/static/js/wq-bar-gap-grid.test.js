const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Source assertion: the shared .wq-bar rule (injected as CSS by work-queue-page.js)
// must keep every gap on the 4px spacing grid. The conformance probe flagged a 6px
// gap on div.wq-bar.wq-scroll; this pins the fix so the literal cannot come back.
const src = fs.readFileSync(path.join(__dirname, 'work-queue-page.js'), 'utf8');

test('.wq-bar rule gap values are multiples of 4px', () => {
  const m = src.match(/\.wq-bar\{([^}]*)\}/);
  assert.ok(m, '.wq-bar rule is present in work-queue-page.js');
  const gaps = [...m[1].matchAll(/(?:^|;)\s*(?:row-|column-)?gap:\s*(\d+)px/g)].map((x) => Number(x[1]));
  assert.ok(gaps.length > 0, '.wq-bar rule sets a gap');
  for (const g of gaps) assert.equal(g % 4, 0, 'gap ' + g + 'px is not on the 4px grid');
});

test('no 6px gap is left on the .wq-bar rule', () => {
  const m = src.match(/\.wq-bar\{([^}]*)\}/);
  assert.ok(m, '.wq-bar rule is present');
  assert.doesNotMatch(m[1], /gap:\s*6px/);
});
