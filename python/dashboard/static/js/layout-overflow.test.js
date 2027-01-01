'use strict';

// Dashboard columns, 2026-10-25: nav (232px) + main + the 380px chat sidebar must always fit the window. A flex item's default min-width:auto kept
// main at its widest child (the Project tab's 802px visualization iframe, 842px with padding), so at a 1366px window the page was 1422px wide, scrolled
// sideways and clipped the sidebar's right edge. main now gives way (min-width:0) and scrolls wide content inside itself. Pure text checks on
// templates/index.html.
//
// Run: node --test python/dashboard/static/js/layout-overflow.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const HTML = fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'index.html'), 'utf8');

// The declaration block of `selector` at the top level of the stylesheet, i.e. outside every @media block.
function baseRule(selector) {
  const css = HTML.slice(HTML.indexOf('<style'), HTML.indexOf('</style>')).replace(/\/\*[\s\S]*?\*\//g, '');
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp('(?:^|[}\\s])' + esc + '\\s*\\{([^{}]*)\\}').exec(stripNested(css));
  return m ? m[1] : null;
}

// Drops every nested block (the @media bodies) so only top-level rules remain.
function stripNested(css) {
  let out = '', depth = 0, atRule = false;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === '{') {
      if (depth === 0) {
        const head = out.slice(out.lastIndexOf('}') + 1);
        atRule = /^\s*@/.test(head);
      }
      depth++;
      if (atRule) { out = out.slice(0, out.lastIndexOf('}') + 1); continue; }
    } else if (ch === '}') {
      depth--;
      if (atRule) { if (depth === 0) atRule = false; continue; }
    } else if (atRule) continue;
    out += ch;
  }
  return out;
}

test('main (outside the phone media query) can shrink and scrolls wide content inside itself', () => {
  const main = baseRule('main');
  assert.ok(main, 'a base main rule exists');
  assert.match(main, /min-width:\s*0\b/, 'main must declare min-width: 0 so it can shrink');
  assert.match(main, /overflow-x:\s*auto/, 'wide content scrolls inside main');
  assert.match(main, /flex:\s*1\b/, 'main still takes the free space');
});

// The declaration body of a top-level rule whose selector is exactly `selector` (outside every @media block).
function topLevelRuleBody(selector) {
  const css = HTML.slice(HTML.indexOf('<style'), HTML.indexOf('</style>')).replace(/\/\*[\s\S]*?\*\//g, '');
  for (const chunk of stripNested(css).split('}')) {
    const open = chunk.indexOf('{');
    if (open >= 0 && chunk.slice(0, open).trim() === selector) return chunk.slice(open + 1);
  }
  return null;
}

// The padding of a declaration body as [top, right, bottom, left] in px, or null when it sets no padding shorthand.
function paddingSides(body) {
  const m = /(?:^|[;{\s])padding:\s*([^;]+);/.exec(body);
  if (!m) return null;
  const v = m[1].trim().split(/\s+/).map(x => (x === '0' ? 0 : /^\d+px$/.test(x) ? parseInt(x, 10) : NaN));
  if (v.length === 1) return [v[0], v[0], v[0], v[0]];
  if (v.length === 2) return [v[0], v[1], v[0], v[1]];
  if (v.length === 3) return [v[0], v[1], v[2], v[1]];
  return v;
}

test('the bare button rule in the global stylesheet puts all four padding sides on the 4px grid', () => {
  const body = topLevelRuleBody('button');
  assert.ok(body, 'a top-level bare button rule exists in the global stylesheet');
  const sides = paddingSides(body);
  assert.ok(sides, 'the bare button rule sets padding');
  ['top', 'right', 'bottom', 'left'].forEach((name, i) => {
    assert.equal(sides[i] % 4, 0, name + ' padding ' + sides[i] + 'px is off the 4px grid');
  });
});

test('button.active sets no padding off the 4px grid (it inherits the bare button rule when it sets none)', () => {
  const sides = paddingSides(topLevelRuleBody('button.active') || '');
  if (!sides) return;
  ['top', 'right', 'bottom', 'left'].forEach((name, i) => {
    assert.equal(sides[i] % 4, 0, name + ' padding ' + sides[i] + 'px is off the 4px grid');
  });
});

test('the side columns keep their fixed width and refuse to shrink, so main is the column that gives way', () => {
  assert.match(baseRule('nav') || '', /width:\s*232px/);
  assert.match(baseRule('nav') || '', /flex-shrink:\s*0/);
  assert.match(baseRule('.plugin-sidebar') || '', /width:\s*380px/);
  assert.match(baseRule('.plugin-sidebar') || '', /flex-shrink:\s*0/);
});

// The Unmerged Branches cards (branch-verdicts.js / branches-joblist-hardware-tabs.js) all use the shared .worker-card .row line: it must wrap its badges and
// let a long branch name break, or a wide card widens the tab past the main column (the 775px-in-754px sweep finding).
test('the shared .worker-card .row rule wraps and can shrink, so a wide branch card cannot widen the page', () => {
  const row = baseRule('.worker-card .row');
  assert.ok(row, 'a base .worker-card .row rule exists');
  assert.match(row, /flex-wrap:\s*wrap/, 'the row wraps its badges');
  assert.match(row, /min-width:\s*0\b/, 'the row can shrink below its content');
  assert.match(row, /overflow-wrap:\s*anywhere/, 'a long branch name can break');
});

test('the shared .worker-card .row rule keeps its 8px gap between badges (the value the tab layout was checked at)', () => {
  const row = baseRule('.worker-card .row') || '';
  assert.match(row, /(?:^|[\s;])gap:\s*8px\s*;/, 'the row gap is exactly 8px');
});
