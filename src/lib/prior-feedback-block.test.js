'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { priorFeedbackBlock } = require('./prior-feedback-block.js');

const PLAN_HEAD = 'HARD CONSTRAINT: This task has been attempted 2 time(s) before and rejected each time. You MUST NOT repeat any of the specific mistakes listed below. If a rejection reason states that a particular line, field, or piece of content already exists, you MUST NOT re-derive or restate that line -- do not produce it again. Read each entry below and ensure your new attempt genuinely avoids the stated mistake:';
const IMPL_HEAD = 'HARD CONSTRAINT -- this task has been attempted 2 time(s) and rejected each time. You MUST NOT repeat the same approach. Address each rejection below:';

const REJ = { priorRejectionFeedback: ['too vague', 'wrong file'] };

test('plan rejections-only output is a literal match of the original template', () => {
  assert.equal(
    priorFeedbackBlock(REJ, 'plan'),
    ['', PLAN_HEAD, '', '1. too vague', '2. wrong file', ''].join('\n'),
  );
});

test('implement rejections-only output is a literal match of the original template', () => {
  assert.equal(
    priorFeedbackBlock(REJ, 'implement'),
    [IMPL_HEAD, '  1. too vague', '  2. wrong file', ''].join('\n'),
  );
});

test('correction plus rejections (one automatic note, newer correction) puts the correction first, in both modes', () => {
  const task = {
    priorRejectionFeedback: ['too vague', 'AUTO NOTE: wrong file'],
    priorCorrections: [
      { text: 'Use the existing helper', by: 'a', at: '2026-01-01T00:00:00Z' },
      { text: 'Use the new helper', by: 'a', at: '2026-02-01T00:00:00Z' },
    ],
  };
  assert.equal(
    priorFeedbackBlock(task, 'plan'),
    ['', 'CURRENT INSTRUCTION FROM A PERSON:', 'Use the new helper', '', 'EARLIER REJECTIONS AND AUTOMATIC NOTES:', '1. too vague', '2. AUTO NOTE: wrong file', ''].join('\n'),
  );
  assert.equal(
    priorFeedbackBlock(task, 'implement'),
    ['CURRENT INSTRUCTION FROM A PERSON:', 'Use the new helper', '', 'EARLIER REJECTIONS AND AUTOMATIC NOTES:', '  1. too vague', '  2. AUTO NOTE: wrong file', ''].join('\n'),
  );
  assert.ok(priorFeedbackBlock(task, 'plan').trimStart().startsWith('CURRENT INSTRUCTION FROM A PERSON'));
  assert.ok(priorFeedbackBlock(task, 'implement').startsWith('CURRENT INSTRUCTION FROM A PERSON'));
  assert.ok(!priorFeedbackBlock(task, 'implement').includes('MUST NOT repeat the same approach'));
});

test('correction only: correction heading present, rejections heading absent', () => {
  const task = { priorCorrections: [{ text: 'Do X', by: 'a', at: '2026-01-01T00:00:00Z' }] };
  assert.equal(priorFeedbackBlock(task, 'plan'), ['', 'CURRENT INSTRUCTION FROM A PERSON:', 'Do X', ''].join('\n'));
  assert.equal(priorFeedbackBlock(task, 'implement'), ['CURRENT INSTRUCTION FROM A PERSON:', 'Do X', ''].join('\n'));
  assert.ok(!priorFeedbackBlock(task, 'plan').includes('EARLIER REJECTIONS'));
});

test('newest correction is chosen by at, not by array position', () => {
  const task = { priorCorrections: [
    { text: 'new one', by: 'a', at: '2026-02-01T00:00:00Z' },
    { text: 'old one', by: 'a', at: '2026-01-01T00:00:00Z' },
  ] };
  assert.match(priorFeedbackBlock(task, 'implement'), /new one/);
  assert.doesNotMatch(priorFeedbackBlock(task, 'implement'), /old one/);
});

test('blank correction is ignored and falls back to the older non-blank entry', () => {
  const task = { priorCorrections: [
    { text: 'older real', by: 'a', at: '2026-01-01T00:00:00Z' },
    { text: '   ', by: 'a', at: '2026-03-01T00:00:00Z' },
  ] };
  assert.equal(priorFeedbackBlock(task, 'implement'), ['CURRENT INSTRUCTION FROM A PERSON:', 'older real', ''].join('\n'));
});

test('blank-only correction with rejections falls back to rejections-only output', () => {
  const task = { priorRejectionFeedback: ['too vague', 'wrong file'], priorCorrections: [{ text: '  ', by: 'a', at: '2026-01-01T00:00:00Z' }] };
  assert.equal(priorFeedbackBlock(task, 'implement'), priorFeedbackBlock(REJ, 'implement'));
  assert.equal(priorFeedbackBlock(task, 'plan'), priorFeedbackBlock(REJ, 'plan'));
});

test('empty input returns empty string', () => {
  assert.equal(priorFeedbackBlock(null, 'plan'), '');
  assert.equal(priorFeedbackBlock({}, 'implement'), '');
});

test('unknown mode throws', () => {
  assert.throws(() => priorFeedbackBlock(REJ, 'review'), /unknown mode/);
});
