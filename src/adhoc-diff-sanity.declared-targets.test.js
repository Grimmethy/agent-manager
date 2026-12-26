'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractDeclaredTargets } = require('./adhoc-diff-sanity.js');

// Construct a task whose scenario was the repro for HUB0681: a scope sentence
// ("Do not change anything else in comfy_proc.py ...") forbade the file it had
// just been told to edit. The task's body uses the "In `<path>`, <verb> ..."
// leading-clause pattern to declare its real target.
const reproTask = {
  source: 'manual',
  promptContext: {
    rawText: [
      'In `python/test_build_graph.py`, change the module docstring on line 2 to mention the new --check-due daily rebuild.',
      'Do not change anything else in python/test_build_graph.py -- the diff must be exactly one new file ...',
    ].join('\n'),
  },
};

test('extractDeclaredTargets: the repro task declares python/test_build_graph.py as its target', () => {
  const targets = extractDeclaredTargets(reproTask);
  assert.ok(
    targets.includes('python/test_build_graph.py'),
    `expected python/test_build_graph.py in targets, got: ${JSON.stringify(targets)}`,
  );
});

// Negative case: a path mentioned in prose but not as an edit target. The task
// text cites python/test_build_graph.py as an example/reference, but the actual
// edit target is docs/adr/0042-graph-cache.md. The function must NOT return the
// cited path as a declared target.
const negativeTask = {
  source: 'manual',
  promptContext: {
    rawText: [
      'Write an ADR documenting the graph cache invalidation strategy, mirroring the approach used in python/test_build_graph.py.',
      'Files: docs/adr/0042-graph-cache.md.',
    ].join('\n'),
  },
};

test('extractDeclaredTargets: a path mentioned only in prose is NOT returned as a target', () => {
  const targets = extractDeclaredTargets(negativeTask);
  assert.ok(
    !targets.includes('python/test_build_graph.py'),
    `expected python/test_build_graph.py NOT in targets, got: ${JSON.stringify(targets)}`,
  );
  // The actual target should still be recognized.
  assert.ok(
    targets.includes('docs/adr/0042-graph-cache.md'),
    `expected docs/adr/0042-graph-cache.md in targets, got: ${JSON.stringify(targets)}`,
  );
});
