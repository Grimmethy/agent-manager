'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Safety-invariant guards for review-gate-helpers.js: structural rules that must hold regardless of input.
// Kept separate from the functional helper tests in review-gate-helpers.test.js so a failure here is identifiable by name.

process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || require('node:os').tmpdir();
process.env.AGENT_MANAGER_PIPELINE_DIR = process.env.AGENT_MANAGER_PIPELINE_DIR || require('node:os').tmpdir();

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { scanModuleSpecifiers } = require('./lib/require-scan.js');

test('the helpers module does not require review-task.js (no import cycle)', () => {
  const { buildGraph } = require('../scripts/import-cycles.js');
  const graph = buildGraph(path.join(__dirname, '..'));
  assert.equal(graph.all['src/review-gate-helpers.js'].includes('src/review-task.js'), false);
});

test('scanModuleSpecifiers finds no literal require of review-task.js and no non-literal require in review-gate-helpers.js', () => {
  const file = path.join(__dirname, 'review-gate-helpers.js');
  const scan = scanModuleSpecifiers(fs.readFileSync(file, 'utf8'));
  const resolved = scan.literal.filter((s) => s.startsWith('.')).map((s) => path.resolve(path.dirname(file), s));
  assert.equal(resolved.includes(path.join(__dirname, 'review-task.js')), false);
  assert.equal(scan.nonLiteral, 0);
});
