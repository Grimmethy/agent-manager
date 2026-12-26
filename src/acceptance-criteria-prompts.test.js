/**
 * Node tests for the plan-prompt behavioural-criteria rules and the verdict-prompt naming-mismatch clause.
 *
 * Run with: node --test src/acceptance-criteria-prompts.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const srcDir = __dirname;
if (!process.env.AGENT_MANAGER_REPO_ROOT) process.env.AGENT_MANAGER_REPO_ROOT = path.join(srcDir, '..');
const { buildPlanPrompt } = require(path.join(srcDir, 'prompts.js'));
const { buildVerdictPrompt } = require(path.join(srcDir, 'review-task.js'));

function adhocTask() {
  return {
    id: 'prompt-clause-test',
    title: 'Fix the card tap',
    source: 'adhoc',
    domain: 'adhoc',
    promptContext: { rawText: 'fix the card tap' },
    history: [],
  };
}

function verdictTask(ev) {
  const t = {
    id: 'verdict-clause-test',
    title: 'Fix the card tap',
    source: 'adhoc',
    domain: 'adhoc',
    promptContext: { rawText: 'fix the card tap' },
    planResponse: 'PLAN text',
    implementResponse: 'IMPLEMENT text',
    history: [],
  };
  if (ev) t.executedVerification = ev;
  return t;
}

const CLAUSE = 'NAMING-MISMATCH RULE';

describe('plan prompt criteria rules', () => {
  it('holds the behavioural-criteria rules', () => {
    const p = buildPlanPrompt(adhocTask());
    assert.ok(p.includes('what the code does'));
    assert.ok(p.includes('checked by running tests in this repo'));
    assert.ok(p.includes('must not require a grep for an identifier name'));
    assert.ok(p.includes('from a sentence of the request'));
    assert.ok(p.includes('the lines the change ADDS'));
    assert.ok(p.includes('asks to remove, rename or replace something, a "no match" grep for it over the whole files is the right check'));
    assert.ok(!p.includes('never the whole file'));
    assert.ok(p.includes('a grep or a file check is enough when the request changes only comments, docs or config'));
    assert.ok(p.includes('AFTER MERGE:'));
  });
});

describe('verdict prompt naming-mismatch clause', () => {
  it('is present when the verification passed', () => {
    const p = buildVerdictPrompt(verdictTask({ status: 'passed' }), {}, '');
    assert.ok(p.includes(CLAUSE));
    assert.ok(p.includes('invented identifier'));
    assert.ok(p.includes('missing or wrong behaviour'));
  });

  it('is absent when the verification failed', () => {
    const p = buildVerdictPrompt(verdictTask({ status: 'failed' }), {}, '');
    assert.ok(!p.includes(CLAUSE));
  });

  it('is absent when the verification was inconclusive', () => {
    const p = buildVerdictPrompt(verdictTask({ status: 'inconclusive' }), {}, '');
    assert.ok(!p.includes(CLAUSE));
  });

  it('is absent when no verification ran', () => {
    const p = buildVerdictPrompt(verdictTask(null), {}, '');
    assert.ok(!p.includes(CLAUSE));
  });
});
