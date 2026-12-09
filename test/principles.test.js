const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { extractField, loadPrinciples } = require('../src/principles.js');

describe('extractField', () => {
  it('extracts a field value from a block', () => {
    const block = 'Rule: Always test your code\nWhy: To catch bugs early';
    const value = extractField(block, 'Rule');
    assert.equal(value, 'Always test your code');
  });

  it('extracts the last field without trailing newline (bug fix verification)', () => {
    const block = 'Rule: Always test your code\nWhy: To catch bugs early\nSource: Internal';
    const value = extractField(block, 'Source');
    assert.equal(value, 'Internal');
  });
});

describe('loadPrinciples', () => {
  it('parses all 5 fields from a complete block', () => {
    const block = `Rule: Always test your code
Why: To catch bugs early
Plan question: What tests are needed?
Review check: Have all tests passed?
Source: Internal`;
    const result = loadPrinciples(block);
    assert.equal(result['Rule'], 'Always test your code');
    assert.equal(result['Why'], 'To catch bugs early');
    assert.equal(result['Plan question'], 'What tests are needed?');
    assert.equal(result['Review check'], 'Have all tests passed?');
    assert.equal(result['Source'], 'Internal');
  });

  it('extracts the last field (Source) correctly after block.trim()', () => {
    const block = `Rule: Always test your code
Why: To catch bugs early
Plan question: What tests are needed?
Review check: Have all tests passed?
Source: Internal`;
    const result = loadPrinciples(block);
    assert.equal(result['Source'], 'Internal', 'Source field should be extracted even without trailing newline');
  });

  it('returns empty string for missing fields', () => {
    const block = 'Rule: Always test your code';
    const result = loadPrinciples(block);
    assert.equal(result['Why'], '');
    assert.equal(result['Plan question'], '');
    assert.equal(result['Review check'], '');
    assert.equal(result['Source'], '');
  });

  it('handles empty block gracefully', () => {
    const block = '';
    const result = loadPrinciples(block);
    assert.equal(result['Rule'], '');
    assert.equal(result['Why'], '');
    assert.equal(result['Plan question'], '');
    assert.equal(result['Review check'], '');
    assert.equal(result['Source'], '');
  });

  it('handles malformed input without crashing', () => {
    const block = 'This is not a proper principles block\nJust random text';
    const result = loadPrinciples(block);
    assert.equal(result['Rule'], '');
    assert.equal(result['Source'], '');
  });
});
