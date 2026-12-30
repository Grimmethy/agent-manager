'use strict';
// Run: node --test python/dashboard/static/js/nav-phone-height.test.js
// Stylesheet check: the phone (max-width: 860px) menu buttons must be at least 44px high.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const TEMPLATE = path.join(__dirname, '..', '..', 'templates', 'index.html');
const html = fs.readFileSync(TEMPLATE, 'utf8');

// Return the text inside the first `@media (max-width: 860px) { ... }` block, by brace matching.
function phoneBlock(src) {
  const start = src.indexOf('@media (max-width: 860px) {');
  if (start < 0) return null;
  let depth = 0;
  for (let i = start + '@media (max-width: 860px) '.length; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return null;
}

test('phone block exists in index.html', () => {
  assert.ok(phoneBlock(html), 'no @media (max-width: 860px) block found');
});

test('phone block: nav button rule sets min-height: 44px', () => {
  const block = phoneBlock(html);
  assert.ok(block, 'no @media (max-width: 860px) block found');
  const rule = /nav button[^{}]*\{[^}]*min-height:\s*44px/.exec(block);
  assert.ok(rule, 'no nav button rule with min-height: 44px inside the phone block');
});

test('desktop nav button rule keeps its padding and font-size', () => {
  const m = /\bnav button \{([^}]*)\}/.exec(html);
  assert.ok(m, 'desktop nav button rule not found');
  assert.match(m[1], /padding:\s*8px 20px/);
  assert.match(m[1], /font-size:\s*14px/);
});
