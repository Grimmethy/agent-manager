'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, 'declared-repos.json');

test('declared-repos.json parses as an array of fork or copy entries with no pipelineDir', () => {
  const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(Array.isArray(entries), 'top level must be an array');
  for (const e of entries) {
    assert.strictEqual(typeof e.repoRoot, 'string', JSON.stringify(e));
    assert.strictEqual(typeof e.label, 'string', JSON.stringify(e));
    assert.ok(e.fork === true || e.copy === true, JSON.stringify(e));
    assert.ok(!('pipelineDir' in e), JSON.stringify(e));
  }
});
