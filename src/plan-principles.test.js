'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  MISSING_REASON, parsePrinciplesFile, readPrinciples, buildPrinciplesPromptBlock,
  parsePrinciplesSection, stripPrinciplesSection,
} = require('./plan-principles.js');

const SKILL = `---
name: principles
---
# Principles

DRAFT: these principles are not final.

## P-1 Triggers, not polls
Rule: LONG-RULE-TEXT wake on events.
Why: LONG-WHY-TEXT
Plan question: What event wakes this?
Review check: no timers
Source: ADR-0024

## P-2: One source of truth
**Plan question:** Where does this state live?
`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-principles-'));
const skillPath = path.join(dir, 'SKILL.md');
fs.writeFileSync(skillPath, SKILL);
process.env.AGENT_MANAGER_REPO_ROOT = dir;
process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
process.env.AGENT_MANAGER_PRINCIPLES_PATH = skillPath;
process.env.AGENT_MANAGER_ADHOC_ORIENT = 'false';
process.env.LOCAL_MODEL = 'test-local-model';
delete process.env.AGENT_MANAGER_PRINCIPLES;
delete process.env.AGENT_MANAGER_FORCE_PROVIDER;
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const STEPS = '1. Open the widget module and change the cache update so it records the new value correctly.\n'
  + '2. Add a focused test that calls the update twice and asserts the second value is the one that is kept.\n'
  + '3. Run the test module and confirm that both cases pass without touching any other behaviour at all.\n';
const GOOD = `${STEPS}\n## Principles\nP-1: the file change wakes it\nnot applicable: P-2\n\nCRITERIA:\n- the test passes\n`;

test('prompt block: ids, titles, plan questions and the DRAFT note, not the whole file', () => {
  const block = buildPrinciplesPromptBlock(parsePrinciplesFile(SKILL));
  assert.match(block, /P-1 Triggers, not polls -- What event wakes this\?/);
  assert.match(block, /P-2 One source of truth -- Where does this state live\?/);
  assert.match(block, /DRAFT: these principles are not final\./);
  assert.match(block, /## Principles/);
  assert.doesNotMatch(block, /LONG-RULE-TEXT|LONG-WHY-TEXT|ADR-0024/);
});

test('loader: a missing file is reported, and the check can be turned off', () => {
  const missing = readPrinciples({ env: { AGENT_MANAGER_PRINCIPLES_PATH: path.join(dir, 'nope.md') } });
  assert.deepEqual(missing.principles, []);
  assert.match(missing.problem, /no principles skill file/);
  assert.equal(readPrinciples({ env: { AGENT_MANAGER_PRINCIPLES: 'false' } }), null);
});

test('parser: section found, with bullets and bold ids; unknown ids ignored', () => {
  const r = parsePrinciplesSection('## Principles\n- **P-1**: a file event\nP-9: unknown\n\nSIDE-FINDING:\nP-2: not this', ['P-1', 'P-2']);
  assert.deepEqual(r, { found: true, principles: [{ id: 'P-1', answer: 'a file event' }] });
});

test('parser: section missing, empty, or P-n lines outside it', () => {
  for (const text of [STEPS, 'P-1: stray answer', '## Principles\n\nCRITERIA:\n- x']) {
    assert.equal(parsePrinciplesSection(text, ['P-1']).found, false, text);
  }
});

test('parser: only not-applicable is found with an empty list', () => {
  assert.deepEqual(parsePrinciplesSection('## Principles\nnot applicable: P-1, P-2', ['P-1', 'P-2']), { found: true, principles: [] });
});

test('strip: removes the section and keeps the rest', () => {
  const out = stripPrinciplesSection(GOOD);
  assert.doesNotMatch(out, /P-1:/);
  assert.match(out, /CRITERIA:/);
});

// Runs the real draftTask with a stubbed planner; the implement tier is a stub that only counts.
async function draft(plans) {
  require('./task-sources.js');
  require('./prompts.js');
  const { draftTask } = require('./local-draft.js');
  const prompts = [];
  let implemented = 0;
  const task = { id: 'adhoc-principles', domain: 'adhoc', source: 'manual', title: 'tweak the cache', promptContext: { rawText: 'tweak the cache update' } };
  const result = await draftTask(task, {
    localCall: async ({ prompt, stage }) => {
      if (stage !== 'plan') return { response: '', degenerate: 'empty', attempts: 1 };
      prompts.push(prompt);
      return { response: plans[Math.min(prompts.length, plans.length) - 1], degenerate: null, attempts: 1 };
    },
    withLockFn: async (key, fn) => fn(),
    draftAdhocViaLocalAgenticWriteFn: async () => { implemented += 1; return { succeeded: false, reason: 'stub' }; },
    recordModelCall: () => {},
  });
  return { task, result, prompts, implemented };
}

test('draft: the plan prompt carries the principles and an accepted plan stores them', async () => {
  const { task, prompts } = await draft([GOOD]);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /P-1 Triggers, not polls -- What event wakes this\?/);
  assert.match(prompts[0], /DRAFT: these principles are not final/);
  assert.deepEqual(task.plan, { principles: [{ id: 'P-1', answer: 'the file change wakes it' }] });
});

test('draft: one send-back, then the second plan is accepted', async () => {
  const { task, prompts } = await draft([STEPS, GOOD]);
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1].includes(`sent back: ${MISSING_REASON}`));
  assert.equal(task.plan.principles[0].id, 'P-1');
  assert.equal(task.planResponse.includes('## Principles'), true);
  assert.equal(task.needsClarification, undefined);
  assert.equal(task.principlesSendBack, undefined);
});

test('draft: two misses go to needs-clarification, not blocked, and nothing is implemented', async () => {
  const { task, result, prompts, implemented } = await draft([STEPS]);
  assert.equal(prompts.length, 2);
  assert.equal(result.needsClarification, true);
  assert.equal(result.blocked, false);
  assert.equal(implemented, 0);
  assert.equal(task.needsClarification.reason, MISSING_REASON);
});
