// Tests for static/js/cloud-dependency-line.js. Run: node --test python/dashboard/tests/cloud-dependency-line.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'static', 'js', 'cloud-dependency-line.js'), 'utf8');

function load() {
  const sandbox = { console };
  vm.createContext(sandbox);
  vm.runInContext(src + '\n', sandbox);
  return sandbox;
}

const fixture = {
  unknown: false,
  call_sites: 2,
  promoted_this_week: 1,
  line: 'cloud-dependent: 2 call sites \u00b7 1 promoted this week',
  rows: [
    { what_it_is: 'Summarizer', model: 'opus', uses_this_week: 12, size_reduction_task: 'T-1', size_reduction_stage: 'plan', local_trials_passed: 2, local_capable: false },
    { what_it_is: '<script>x</script>', model: 'haiku', uses_this_week: 3, size_reduction_task: 'T-2', size_reduction_stage: 'implement', local_trials_passed: 3, local_capable: true },
  ],
};

test('line has the exact two-count form', () => {
  const s = load();
  assert.strictEqual(s.cloudDependencyLine(fixture), 'cloud-dependent: 2 call sites \u00b7 1 promoted this week');
});

test('unknown summary gives the unknown line', () => {
  const s = load();
  assert.strictEqual(s.cloudDependencyLine({ unknown: true }), 'cloud-dependent: unknown');
  assert.strictEqual(s.cloudDependencyLine(null), 'cloud-dependent: unknown');
});

test('exactly one row per call site, each with all six fields', () => {
  const s = load();
  const html = s.cloudDependencyRows(fixture);
  const rows = html.match(/<li class="cloud-dependency-row">/g) || [];
  assert.strictEqual(rows.length, 2);
  assert.match(html, /<ul class="cloud-dependency-list">/);
  assert.match(html, /Summarizer/);
  assert.match(html, /opus/);
  assert.match(html, /uses this week 12/);
  assert.match(html, /T-1/);
  assert.match(html, /\(plan\)/);
  assert.match(html, /local trials passed 2\/3/);
  assert.match(html, /local-capable no/);
  assert.match(html, /local-capable yes/);
});

test('output has no button elements and no timers', () => {
  const s = load();
  const html = s.cloudDependencyRows(fixture);
  assert.doesNotMatch(html, /<button/);
  assert.doesNotMatch(src, /setInterval|setTimeout/);
});

test('values are escaped, not rendered as markup', () => {
  const s = load();
  const html = s.cloudDependencyRows(fixture);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/);
});

test('unknown or empty summary gives no rows', () => {
  const s = load();
  assert.strictEqual(s.cloudDependencyRows({ unknown: true }), '');
  assert.strictEqual(s.cloudDependencyRows({ unknown: false, rows: [] }), '');
});
