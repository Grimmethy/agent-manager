'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  featureForgeEntries,
  tasksFiled,
  reposAndFiles,
  designDocsWritten,
  validateDecisions,
} = require('../src/transcript-index-facts.js');

// Sample transcript lines for testing
const sampleLines = [
  { line: 1, role: 'user', text: 'Help me implement feature X' },
  {
    line: 2,
    role: 'assistant',
    text: "I'll use Feature Forge to create the feature.",
    toolCalls: [
      { tool: 'write_file', args: { path: 'feature-forge/features/my-feature/index.js', content: '...' } },
    ],
  },
  {
    line: 3,
    role: 'user',
    text: 'Now file a task for this feature',
  },
  {
    line: 4,
    role: 'assistant',
    text: 'Filing task now.',
    toolCalls: [
      { tool: 'write_file', args: { path: 'queue/transcript-index-inbox/session-123.json', content: '{}' } },
    ],
  },
  {
    line: 5,
    role: 'assistant',
    text: 'Updating the repo.',
    toolCalls: [
      { tool: 'edit_file', args: { path: 'feature-forge/src/main.js', find: 'old', replace: 'new' } },
    ],
  },
  {
    line: 6,
    role: 'assistant',
    text: 'Writing design doc.',
    toolCalls: [
      { tool: 'write_file', args: { path: 'docs/design/my-feature.md', content: '# Design' } },
    ],
  },
  {
    line: 7,
    role: 'assistant',
    text: 'Calling API.',
    toolCalls: [
      { tool: 'http_request', args: { target: 'http://localhost:7466/api/feature' } },
    ],
  },
];

test('featureForgeEntries extracts Feature Forge tool calls', () => {
  const result = featureForgeEntries(sampleLines);
  assert.equal(result.length, 2);
  assert.deepEqual(result[0], {
    line: 2,
    slug: 'my-feature',
    tool: 'write_file',
    target: 'feature-forge/features/my-feature/index.js',
  });
  assert.deepEqual(result[1], {
    line: 7,
    slug: 'api',
    tool: 'http_request',
    target: 'http://localhost:7466/api/feature',
  });
});

test('tasksFiled extracts queue file names', () => {
  const result = tasksFiled(sampleLines);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0], {
    line: 4,
    queueFile: 'session-123.json',
  });
});

test('reposAndFiles extracts repos and files', () => {
  const result = reposAndFiles(sampleLines);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0], {
    line: 5,
    repo: 'feature-forge',
    path: 'src/main.js',
  });
});

test('designDocsWritten extracts design documents', () => {
  const result = designDocsWritten(sampleLines);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0], {
    line: 6,
    path: 'my-feature.md',
  });
});

test('validateDecisions keeps valid quotes and drops invalid ones', () => {
  const decisions = [
    { quote: 'feature X', lineRef: 1 },      // Valid: line 1 is user line with "feature X"
    { quote: 'nonexistent', lineRef: 1 },     // Invalid: not in line 1
    { quote: 'help', lineRef: 999 },          // Invalid: line 999 doesn't exist
    { quote: '', lineRef: 1 },                 // Invalid: empty quote
    { quote: 'Help me', lineRef: 1 },         // Valid: line 1 is user line with "Help me"
  ];
  
  const result = validateDecisions(decisions, sampleLines);
  assert.equal(result.length, 2);
  assert.deepEqual(result[0], { quote: 'feature X', lineRef: 1 });
  assert.deepEqual(result[1], { quote: 'Help me', lineRef: 1 });
});

test('validateDecisions handles empty inputs', () => {
  assert.deepEqual(validateDecisions([], []), []);
  assert.deepEqual(validateDecisions(null, []), []);
  assert.deepEqual(validateDecisions([], null), []);
});

test('all functions return results sorted by line number', () => {
  const lines = [
    { line: 10, role: 'assistant', text: '', toolCalls: [{ tool: 'write_file', args: { path: 'feature-forge/features/b/index.js' } }] },
    { line: 5, role: 'assistant', text: '', toolCalls: [{ tool: 'write_file', args: { path: 'feature-forge/features/a/index.js' } }] },
  ];
  
  const result = featureForgeEntries(lines);
  assert.equal(result[0].line, 5);
  assert.equal(result[1].line, 10);
});
