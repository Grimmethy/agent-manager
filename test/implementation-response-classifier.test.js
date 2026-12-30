'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for src/implementation-response-classifier.js
// Validates classifyImplementationResponse(response) returns {type, details}
// with type being one of: 'tool-call-request', 'meta-commentary', 'concrete-change', 'non-implementation'
//
// All tests use temp dirs via HOME env var manipulation and do not call external services.
// Uses node:test runner.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { classifyImplementationResponse } = require('../src/implementation-response-classifier.js');

// Create a temp dir for HOME manipulation
const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'classifier-test-'));

test('tool-call-request: response with code block is classified correctly', () => {
  const response = 'Here is the implementation:\n\n```javascript\nfunction hello() {\n  return "world";\n}\n```\n\nThis adds a new function.';
  const result = classifyImplementationResponse(response);
  assert.equal(result.type, 'tool-call-request', `Expected type 'tool-call-request', got '${result.type}'`);
  assert.equal(typeof result.details, 'string');
  assert.ok(result.details.length > 0, 'Details should not be empty');
});

test('tool-call-request: response with tool reference is classified correctly', () => {
  const response = 'I will use read_file to check the current state, then write_file to create the new implementation.';
  const result = classifyImplementationResponse(response);
  assert.equal(result.type, 'tool-call-request', `Expected type 'tool-call-request', got '${result.type}'`);
  assert.equal(typeof result.details, 'string');
});

test('concrete-change: response describing file modification is classified correctly', () => {
  const response = 'I modified src/utils.js to add the new helper function.';
  const result = classifyImplementationResponse(response);
  assert.equal(result.type, 'concrete-change', `Expected type 'concrete-change', got '${result.type}'`);
  assert.equal(typeof result.details, 'string');
});

test('meta-commentary: explanatory text without implementation is classified correctly', () => {
  const response = 'Let me read the current implementation to understand what needs to be changed.';
  const result = classifyImplementationResponse(response);
  assert.equal(result.type, 'meta-commentary', `Expected type 'meta-commentary', got '${result.type}'`);
  assert.equal(typeof result.details, 'string');
});

test('meta-commentary: inability statement is classified correctly', () => {
  const response = 'I cannot verify this change because the file does not exist in the repository.';
  const result = classifyImplementationResponse(response);
  assert.equal(result.type, 'meta-commentary', `Expected type 'meta-commentary', got '${result.type}'`);
  assert.equal(typeof result.details, 'string');
});

test('concrete-change: file modification language is classified correctly', () => {
  const response = 'I added a new function to src/utils.js and modified the export statement.';
  const result = classifyImplementationResponse(response);
  assert.equal(result.type, 'concrete-change', `Expected type 'concrete-change', got '${result.type}'`);
  assert.equal(typeof result.details, 'string');
});

test('concrete-change: passive action language is classified correctly', () => {
  const response = 'The file was updated to include the new validation.';
  const result = classifyImplementationResponse(response);
  assert.equal(result.type, 'concrete-change', `Expected type 'concrete-change', got '${result.type}'`);
  assert.equal(typeof result.details, 'string');
});

test('non-implementation: empty string is classified correctly', () => {
  const response = '';
  const result = classifyImplementationResponse(response);
  assert.equal(result.type, 'non-implementation', `Expected type 'non-implementation', got '${result.type}'`);
  assert.equal(typeof result.details, 'string');
  assert.ok(result.details.includes('empty'), `Details should mention emptiness, got: ${result.details}`);
});

test('non-implementation: object with empty content is classified correctly', () => {
  const response = { content: '' };
  const result = classifyImplementationResponse(response);
  assert.equal(result.type, 'non-implementation', `Expected type 'non-implementation', got '${result.type}'`);
  assert.equal(typeof result.details, 'string');
});

test('object input: response with content property is handled correctly', () => {
  const response = { content: 'I modified src/main.js to add error handling.' };
  const result = classifyImplementationResponse(response);
  assert.equal(result.type, 'concrete-change', `Expected type 'concrete-change', got '${result.type}'`);
  assert.equal(typeof result.details, 'string');
});

test('object input: response with code block in content property is handled correctly', () => {
  const response = { content: 'Here is the fix:\n\n```python\ndef fix():\n    pass\n```' };
  const result = classifyImplementationResponse(response);
  assert.equal(result.type, 'tool-call-request', `Expected type 'tool-call-request', got '${result.type}'`);
  assert.equal(typeof result.details, 'string');
});

test('returns object with type and details properties', () => {
  const response = 'I added a new function.';
  const result = classifyImplementationResponse(response);
  assert.equal(typeof result, 'object');
  assert.ok('type' in result, 'Result should have type property');
  assert.ok('details' in result, 'Result should have details property');
  assert.equal(typeof result.type, 'string');
  assert.equal(typeof result.details, 'string');
});

test('all valid types are returned by classifier', () => {
  const validTypes = ['tool-call-request', 'meta-commentary', 'concrete-change', 'non-implementation'];
  const testCases = [
    { response: '```code```', expected: 'tool-call-request' },
    { response: 'Let me read', expected: 'meta-commentary' },
    { response: 'I added a function', expected: 'concrete-change' },
    { response: '', expected: 'non-implementation' },
  ];

  for (const { response, expected } of testCases) {
    const result = classifyImplementationResponse(response);
    assert.equal(result.type, expected, `Expected '${expected}' for input: ${JSON.stringify(response).slice(0, 50)}`);
    assert.ok(validTypes.includes(result.type), `Type '${result.type}' must be one of ${validTypes.join(', ')}`);
  }
});

test('uses temp dir via HOME env var (sanity check that HOME manipulation works)', () => {
  const originalHome = process.env.HOME;
  process.env.HOME = tempHome;
  try {
    // Just verify the function works without crashing when HOME is manipulated
    const result = classifyImplementationResponse('I added a file.');
    assert.equal(result.type, 'concrete-change');
  } finally {
    process.env.HOME = originalHome;
  }
});

test('handles whitespace-only string as non-implementation', () => {
  const response = '   \n\n  ';
  const result = classifyImplementationResponse(response);
  assert.equal(result.type, 'non-implementation', `Expected type 'non-implementation', got '${result.type}'`);
});

test('handles object without content property as non-implementation', () => {
  const response = { other: 'data' };
  const result = classifyImplementationResponse(response);
  assert.equal(result.type, 'non-implementation', `Expected type 'non-implementation', got '${result.type}'`);
});
