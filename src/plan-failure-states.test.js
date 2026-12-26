'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  parseFailureStatesSection,
  entriesToResponseMapLines,
  checkMissingFailureStates,
  SECTION_HEADER,
  FAILURE_STATES_KEY,
} = require('./plan-failure-states.js');

test('plan-failure-states: returns empty array when section is absent', () => {
  const planText = '# Plan\n\n## Steps\n\n1. Do something\n';
  const entries = parseFailureStatesSection(planText);
  assert.deepStrictEqual(entries, []);
});

test('plan-failure-states: parses section with bullet points and arrow notation', () => {
  const planText = `# Plan

## ${SECTION_HEADER}

- Network timeout → Retry with backoff
- Invalid input → Validate and return error
- Database connection lost → Fail over to replica
`;
  const entries = parseFailureStatesSection(planText);
  assert.strictEqual(entries.length, 3);
  assert.strictEqual(entries[0].description, 'Network timeout');
  assert.strictEqual(entries[0].response, 'Retry with backoff');
  assert.strictEqual(entries[1].description, 'Invalid input');
  assert.strictEqual(entries[1].response, 'Validate and return error');
  assert.strictEqual(entries[2].description, 'Database connection lost');
  assert.strictEqual(entries[2].response, 'Fail over to replica');
});

test('plan-failure-states: parses section with Response: field', () => {
  const planText = `# Plan

## ${SECTION_HEADER}

- Memory leak
  Response: Profile and optimize allocation
- Race condition
  Response: Add mutex protection
`;
  const entries = parseFailureStatesSection(planText);
  assert.strictEqual(entries.length, 2);
  assert.strictEqual(entries[0].response, 'Profile and optimize allocation');
  assert.strictEqual(entries[1].response, 'Add mutex protection');
});

test('plan-failure-states: seeds from Failure states: key', () => {
  const planText = `# Plan

## ${SECTION_HEADER}

${FAILURE_STATES_KEY} Authentication failure
- Rate limit exceeded → Block IP for 15 minutes
`;
  const entries = parseFailureStatesSection(planText);
  assert.strictEqual(entries.length, 2);
  assert.strictEqual(entries[0].description, 'Authentication failure');
  assert.strictEqual(entries[0].response, 'Document and triage');
  assert.strictEqual(entries[1].description, 'Rate limit exceeded');
  assert.strictEqual(entries[1].response, 'Block IP for 15 minutes');
});

test('plan-failure-states: throws on empty description', () => {
  const planText = `# Plan

## ${SECTION_HEADER}

-
- Valid entry
`;
  assert.throws(() => {
    parseFailureStatesSection(planText);
  }, /Failure state entry 1 has no description/);
});

test('plan-failure-states: provides default response when missing', () => {
  const planText = `# Plan

## ${SECTION_HEADER}

- Unknown failure mode
`;
  const entries = parseFailureStatesSection(planText);
  assert.strictEqual(entries.length, 1);
  assert.strictEqual(entries[0].response, 'Document and triage');
});

test('plan-failure-states: handles section with only Failure states: key', () => {
  const planText = `# Plan

## ${SECTION_HEADER}

${FAILURE_STATES_KEY} Disk space exhausted
`;
  const entries = parseFailureStatesSection(planText);
  assert.strictEqual(entries.length, 1);
  assert.strictEqual(entries[0].description, 'Disk space exhausted');
  assert.strictEqual(entries[0].response, 'Document and triage');
});

test('plan-failure-states: generates markdown table from entries', () => {
  const entries = [
    { description: 'Network timeout', response: 'Retry' },
    { description: 'Invalid input', response: 'Validate' },
  ];
  const lines = entriesToResponseMapLines(entries, 'task-123');
  assert.ok(lines[0].includes('# Response Map'));
  assert.ok(lines[2].includes('task-123'));
  assert.ok(lines[4].includes('Failure State'));
  assert.ok(lines[6].includes('Network timeout'));
  assert.ok(lines[6].includes('Retry'));
  assert.ok(lines[7].includes('Invalid input'));
  assert.ok(lines[7].includes('Validate'));
});

test('plan-failure-states: handles empty entries', () => {
  const lines = entriesToResponseMapLines([], 'task-456');
  assert.ok(lines[0].includes('# Response Map'));
  assert.ok(lines[2].includes('task-456'));
  assert.strictEqual(lines.length, 7); // header + blank + comment + blank + table header + separator + blank
});

test('plan-failure-states: returns null when no failure emitter added', () => {
  const planText = '# Plan\n\n## Steps\n\n1. Add feature\n';
  const result = checkMissingFailureStates(planText, false);
  assert.strictEqual(result, null);
});

test('plan-failure-states: returns null when section present and failure emitter added', () => {
  const planText = `# Plan

## ${SECTION_HEADER}

- Failure mode → Response
`;
  const result = checkMissingFailureStates(planText, true);
  assert.strictEqual(result, null);
});

test('plan-failure-states: returns error when section missing and failure emitter added', () => {
  const planText = '# Plan\n\n## Steps\n\n1. Add new error handler\n';
  const result = checkMissingFailureStates(planText, true);
  assert.ok(result.includes('missing'));
  assert.ok(result.includes('Failure states'));
});
