'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { detectPrerequisiteStop } = require('../src/agentic-draft-common.js');

test('descriptive list item mentioning needs-clarification is not a stop', () => {
  assert.strictEqual(
    detectPrerequisiteStop('- Renders a search input for needs-clarification, blocked and pending.'),
    null,
  );
});

test('BLOCKER-TYPE line is never a prerequisite stop', () => {
  assert.strictEqual(detectPrerequisiteStop('BLOCKER-TYPE: budget-exhausted'), null);
});

test('STOP line is a prerequisite stop', () => {
  const reason = detectPrerequisiteStop('STOP: needs the X migration first');
  assert.strictEqual(typeof reason, 'string');
  assert.ok(reason.length > 0);
});

test('must go to needs-clarification is a prerequisite stop', () => {
  const reason = detectPrerequisiteStop('This task must go to needs-clarification until Y');
  assert.strictEqual(typeof reason, 'string');
  assert.ok(reason.length > 0);
});
