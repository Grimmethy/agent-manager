const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, 'branches-joblist-hardware-tabs.js'), 'utf8');

test('p.meta resets its bottom margin to the 4px grid (12px), not the browser default 1em (14px)', () => {
  assert.match(html, /p\.meta \{ margin: 0 0 12px; \}/);
});

test('the Job List meta paragraph keeps its inline margin-top and carries no 14px bottom margin', () => {
  assert.match(js, /<p class="meta" style="margin-top:16px;">/);
  assert.doesNotMatch(js, /<p class="meta"[^>]*margin-bottom:\s*14px/);
});
