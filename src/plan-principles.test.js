'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  MISSING_REASON, parsePrinciplesFile, readPrinciples, buildPrinciplesPromptBlock,
  parsePrinciplesSection, stripPrinciplesSection, isTestFile,
} = require('./plan-principles.js');
const { NOT_A_PLAN_NOTE, ONE_REPLY_RULE } = require('./plan-reply.js');
const { P4_REASON, P4_EXAMPLE, checkP4, sendBackPrompt, enforcePrinciples } = require('./plan-principles.js');

// Gate: every problem of a plan goes into one send-back, and a bad P-4 line is filled from the task's own P-4 line.
const GATE_STEPS = '1. Open the lane module and add the retry handling for a failed claim.\n'
  + '2. Create a new ledger file, lane-retries.jsonl, and append one row per retry.\n'
  + '3. Run the test module and confirm both cases pass without touching other behaviour.\n';
const GATE_LOADED = { principles: [{ id: 'P-4' }, { id: 'P-5' }] };
const P4_BAD = 'P-4: the claim -> caught by the retry';
const P4_GOOD = 'P-4: the retry fails -> caught by the claim check, goes to the lane owner';
const P5_GOOD = 'P-5: shows in the Lanes tab, one card line at 375 px';
const BOTH_BAD = `${GATE_STEPS}\n## Principles\nP-1: the claim event\n${P4_BAD}\n\nCRITERIA:\n- passes\n`;
const P4_ONLY_BAD = `${GATE_STEPS}\n## Principles\nP-1: the claim event\n${P4_BAD}\n${P5_GOOD}\n\nCRITERIA:\n- passes\n`;

async function gate(planText, replies, rawText) {
  const task = { id: 'gate-test', promptContext: { rawText } };
  const events = [];
  const asked = [];
  const replan = async (problem) => {
    asked.push(problem);
    return { response: replies[Math.min(asked.length, replies.length) - 1], degenerate: null };
  };
  const result = await enforcePrinciples(task, {
    loaded: GATE_LOADED,
    planText,
    replan,
    appendHistoryEvent: (t, kind, text) => events.push([kind, text]),
  });
  return { task, result, asked, events };
}

test('gate: a bad P-5 and a bad P-4 line are named in one send-back', async () => {
  const { asked, result } = await gate(BOTH_BAD, [BOTH_BAD], '');
  assert.equal(asked.length, 1);
  const prompt = sendBackPrompt('PLAN PROMPT', asked[0]);
  assert.ok(prompt.includes('missing P-5 visibility answer'), prompt);
  assert.ok(prompt.includes(P4_REASON), prompt);
  assert.match(prompt, /P-4 line must name/);
  assert.equal(result.needsClarification, true);
});

test('gate: a bad P-4 line left after the send-back is replaced by the task text line, with one advisory row', async () => {
  const rawText = `Fix the retry.\n${P4_GOOD}\nP-4: a second line -> caught by x, goes to y`;
  const { task, result, asked, events } = await gate(BOTH_BAD, [P4_ONLY_BAD], rawText);
  assert.equal(asked.length, 1);
  assert.equal(task.needsClarification, undefined);
  assert.ok(result.replacement.includes(P4_GOOD));
  assert.ok(!result.replacement.includes(P4_BAD));
  assert.equal(events.filter(([kind]) => kind === 'advisory').length, 1);
  assert.equal(task.plan.principles.find((p) => p.id === 'P-4').answer, P4_GOOD.slice('P-4: '.length));
});

test('gate: without a good task P-4 line the plan is parked with the same reason', async () => {
  for (const rawText of ['', 'P-4: the retry fails and is caught', 'Fix it.\nP-4: x -> caught by y, goes to']) {
    const { task, result } = await gate(BOTH_BAD, [P4_ONLY_BAD], rawText);
    assert.equal(result.needsClarification, true, rawText);
    assert.equal(task.needsClarification.reason, P4_REASON, rawText);
    assert.equal(task.plan, undefined, rawText);
  }
});

const TWO_PARTS_ONE_BAD = `${GATE_STEPS}\n## Principles\nP-1: the claim event\nP-4: a retry fails -> caught by the claim check, goes to the lane owner; a lock is held -> caught by the lock timeout\n${P5_GOOD}\n\nCRITERIA:\n- passes\n`;

test('gate: the send-back quotes only the refused P-4 part and says what it lacks', async () => {
  const { asked } = await gate(TWO_PARTS_ONE_BAD, [TWO_PARTS_ONE_BAD], '');
  assert.equal(asked.length, 1);
  const prompt = sendBackPrompt('PLAN PROMPT', asked[0]);
  assert.ok(prompt.includes(`"a lock is held -> caught by the lock timeout" lacks 'goes to <role>'`), prompt);
  assert.ok(!prompt.includes('"a retry fails'), prompt);
});

test('prompt block: the P-4 writing rules and the example line, and the example passes checkP4', () => {
  const block = buildPrinciplesPromptBlock(parsePrinciplesFile('## P-4 Failure states\nPlan question: What can go wrong?\n'));
  assert.ok(block.includes('write one part per real failure and nothing else'), block);
  assert.ok(block.includes('leave out anything that is not a failure'), block);
  assert.ok(block.includes("put no ';' inside a part"), block);
  assert.ok(block.includes("begin the line with exactly 'no new failure state:'"), block);
  assert.ok(block.includes(P4_EXAMPLE), block);
  assert.equal(checkP4(`## Principles\n${P4_EXAMPLE}\n`).ok, true);
});

test('checkP4: same ok or not-ok result for the existing forms and the five kinds of wrong line', () => {
  const cases = [
    ['a retry fails -> caught by the claim check, goes to the lane owner', true],
    ['no new failure state: the change only renames a variable', true],
    ['the claim -> caught by the retry', false],
    ['a retry fails -> caught by , goes to the lane owner', false],
    ['a retry fails -> caught by the claim check, goes to the lane owner; a lock is held -> caught by the lock timeout', false],
    ['a retry fails -> caught by the claim check (uses [a; b]), goes to the lane owner', false],
    ['null result -> not an error; a retry fails -> caught by the claim check, goes to the lane owner', false],
    ['no new failure state the change renames a variable', false],
  ];
  for (const [answer, ok] of cases) assert.equal(checkP4(`## Principles\nP-4: ${answer}\n`).ok, ok, answer);
});

test('gate: a plan right the first time is not sent back and keeps its text', async () => {
  const good = `${GATE_STEPS}\n## Principles\nP-1: the claim event\n${P4_GOOD}\n${P5_GOOD}\n\nCRITERIA:\n- passes\n`;
  const { task, result, asked, events } = await gate(good, [good], P4_GOOD);
  assert.equal(asked.length, 0);
  assert.equal(result.needsClarification, false);
  assert.equal(result.replacement, null);
  assert.equal(events.length, 0);
  assert.equal(task.plan.principles.find((p) => p.id === 'P-4').answer, P4_GOOD.slice('P-4: '.length));
});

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

test('isTestFile: test_ names count only for code files; data files are not tests by name', () => {
  for (const f of ['test_x.py', 'test_x.sh', 'test_x.gd', 'x_test.go', 'tests/data.json']) assert.equal(isTestFile(f), true, f);
  for (const f of ['src/test_state.json', 'data/test_queue.jsonl', 'src/test_runner.js']) assert.equal(isTestFile(f), false, f);
});

test('front matter: a P-n line there is not a principle, and a duplicate id keeps only the first', () => {
  const text = '---\nname: x\nP-9 Fake -- Not a principle\nPlan question: fake?\n---\n# Principles\n\n## P-1 First\nPlan question: First question?\n\n## P-1 Second\nPlan question: Second question?\n';
  const parsed = parsePrinciplesFile(text);
  assert.equal(parsed.principles.some((p) => p.id === 'P-9'), false);
  assert.deepEqual(parsed.principles, [{ id: 'P-1', title: 'First', planQuestion: 'First question?' }]);
});

test('a principle with no plan question stays out when a later heading holds one; draftNote is capped at 400', () => {
  const text = '## P-3 Empty\nSome notes only.\n\n## Other\nPlan question: leaked?\n';
  assert.deepEqual(parsePrinciplesFile(text).principles, []);
  const long = `DRAFT: ${'x'.repeat(500)}\n\nUnrelated paragraph here.\n`;
  const note = parsePrinciplesFile(long).draftNote;
  assert.ok(note.length <= 400, String(note.length));
  assert.match(note, /^DRAFT:/);
  assert.doesNotMatch(note, /Unrelated/);
});

test('loader: the .claude skill beats docs/agents under the repo root, and the env path beats both', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-root-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-home-'));
  try {
    const claude = path.join(root, '.claude', 'skills', 'principles');
    const docs = path.join(root, 'docs', 'agents', 'skills', 'principles');
    fs.mkdirSync(claude, { recursive: true });
    fs.mkdirSync(docs, { recursive: true });
    fs.writeFileSync(path.join(claude, 'SKILL.md'), '## P-1 From claude\nPlan question: A?\n');
    fs.writeFileSync(path.join(docs, 'SKILL.md'), '## P-1 From docs\nPlan question: B?\n');
    const r = readPrinciples({ repoRoot: root, env: {}, homeDir: home });
    assert.equal(r.path, path.join(claude, 'SKILL.md'));
    assert.equal(r.principles[0].title, 'From claude');
    const pinned = path.join(root, 'pinned.md');
    fs.writeFileSync(pinned, '## P-1 Pinned\nPlan question: C?\n');
    assert.equal(readPrinciples({ repoRoot: root, env: { AGENT_MANAGER_PRINCIPLES_PATH: pinned }, homeDir: home }).path, pinned);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('prompt block: the P-5 visibility line appears only when P-5 is a loaded principle', () => {
  const withP5 = buildPrinciplesPromptBlock(parsePrinciplesFile('## P-5 Visible\nPlan question: What shows?\n'));
  const without = buildPrinciplesPromptBlock(parsePrinciplesFile(SKILL));
  assert.match(withP5, /P-5: shows in </);
  assert.doesNotMatch(without, /P-5: shows in </);
});

test('isTestFile: a real *.test.js counts; testing.py, contest_x.py and latest.js do not', () => {
  assert.equal(isTestFile('src/x.test.js'), true);
  for (const f of ['testing.py', 'contest_x.py', 'src/latest.js']) assert.equal(isTestFile(f), false, f);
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
  assert.ok(prompts[0].includes(ONE_REPLY_RULE), 'the first call already says there are no tools');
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

const SECTION_ONLY = "## Principles\nP-1: the file change wakes it\nnot applicable: P-2\n";
const FINISHED = `${STEPS}\nCRITERIA:\n- the test passes\n`;

test('draft: a finished plan that lacks only the section is asked for the section alone, and keeps the plan', async () => {
  const { task, prompts } = await draft([FINISHED, SECTION_ONLY]);
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1].includes(FINISHED.trim()), 'the planner is shown the plan it is completing');
  assert.match(prompts[1], /Do not write the plan again/);
  assert.equal(task.needsClarification, undefined);
  assert.ok(task.planResponse.includes(STEPS.trim()));
  assert.ok(task.planResponse.includes('P-1: the file change wakes it'));
  assert.ok(task.lastGoodPlan.includes('## Principles'), 'the reuse source holds the accepted plan');
  assert.deepEqual(task.acceptanceCriteria, ['the test passes']);
});

test('draft: a stub or a plan without CRITERIA: is still asked for the whole plan', async () => {
  for (const first of [STEPS, "I'll start by reading the existing files.\nCRITERIA:\n- the test passes\n"]) {
    // a stub is thin, so the pass rolls it once more before the gate
    const { prompts } = await draft(first === STEPS ? [first, GOOD] : [first, first, GOOD]);
    assert.ok(prompts.every((p) => !p.includes('Do not write the plan again')), first.slice(0, 40));
    assert.ok(prompts[prompts.length - 1].includes('Write the whole plan again'), first.slice(0, 40));
  }
});

test('draft: a reply that only announces reading is told it has no tools, on the re-roll and on the send-back', async () => {
  const stub = "I'll start by reading the existing files.";
  const { task, prompts } = await draft([stub, stub, GOOD]);
  assert.equal(prompts.length, 3);
  assert.ok(!prompts[0].includes(NOT_A_PLAN_NOTE), 'the first call is the plain prompt');
  assert.ok(prompts[1].includes(NOT_A_PLAN_NOTE), 'the thin re-roll says why it is asked again');
  assert.ok(prompts[2].includes(`sent back: ${MISSING_REASON}`));
  assert.ok(prompts[2].includes(NOT_A_PLAN_NOTE), 'the send-back says the reply was not a plan');
  assert.equal(task.needsClarification, undefined);
});

test('draft: a long reply that never reached its CRITERIA: block is told the same', async () => {
  const roleplay = `${STEPS}\n\`\`\`bash\ncat src/cache.js\n\`\`\``;
  const { prompts } = await draft([roleplay, GOOD]);
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1].includes(NOT_A_PLAN_NOTE));
});

test('draft: a finished plan and a P-5 miss are not told they wrote no plan', async () => {
  const { prompts } = await draft([FINISHED, SECTION_ONLY]);
  assert.ok(prompts.every((p) => !p.includes(NOT_A_PLAN_NOTE)));
});

test('draft: a section-only send-back that brings no section still parks', async () => {
  const { task, result, implemented } = await draft([FINISHED, 'Sure.']);
  assert.equal(result.needsClarification, true);
  assert.equal(implemented, 0);
  assert.equal(task.needsClarification.reason, MISSING_REASON);
});

// FF-4: the P-5 visibility gate, run against a fixture copy of the real skill file's shape (22 principles).
const P5_SKILL = path.join(__dirname, '..', 'test', 'fixtures', 'p5-principles-skill.md');
const LEDGER_STEPS = '1. Open the lane module and add the retry handling for a failed claim.\n'
  + '2. Create a new ledger file, lane-retries.jsonl, and append one row per retry.\n'
  + '3. Run the test module and confirm both cases pass without touching other behaviour.\n';

async function draftWithSkill(skill, plans) {
  const prev = process.env.AGENT_MANAGER_PRINCIPLES_PATH;
  process.env.AGENT_MANAGER_PRINCIPLES_PATH = skill;
  try { return await draft(plans); } finally { process.env.AGENT_MANAGER_PRINCIPLES_PATH = prev; }
}

test('P-5 fixture: the skill file parses with 22 principles including P-5', () => {
  const parsed = parsePrinciplesFile(fs.readFileSync(P5_SKILL, 'utf8'));
  assert.equal(parsed.principles.length, 22);
  assert.ok(parsed.principles.some((p) => p.id === 'P-5'));
  assert.match(buildPrinciplesPromptBlock(parsed), /P-5: shows in </);
});

test('P-5 gate: new ledger and no P-5 line is sent back with the evidence, then accepted with one', async () => {
  const fixed = `${LEDGER_STEPS}\n## Principles\nP-1: the claim event\nP-5: shows in the Lanes tab, one card line at 375 px\nnot applicable: P-2\n\nCRITERIA:\n- passes\n`;
  const bad = `${LEDGER_STEPS}\n## Principles\nP-1: the claim event\nnot applicable: P-5\n\nCRITERIA:\n- passes\n`;
  const { task, prompts } = await draftWithSkill(P5_SKILL, [bad, fixed]);
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1].includes(`sent back: ${'missing P-5 visibility answer'}`));
  assert.match(prompts[1], /ledger/);
  assert.equal(task.plan.principles.find((p) => p.id === 'P-5').answer.startsWith('shows in'), true);
});

test('P-5 gate: two misses go to needs-clarification', async () => {
  const bad = `${LEDGER_STEPS}\n## Principles\nP-1: the claim event\n\nCRITERIA:\n- passes\n`;
  const { task, result, implemented } = await draftWithSkill(P5_SKILL, [bad]);
  assert.equal(result.needsClarification, true);
  assert.equal(implemented, 0);
  assert.equal(task.needsClarification.reason, 'missing P-5 visibility answer');
});

test('P-5 gate: a no-person-would-ask answer passes; "ledger" inside Principles and plain plans do not trigger', async () => {
  const ask = `${LEDGER_STEPS}\n## Principles\nP-5: no person would ask: internal retry bookkeeping\n\nCRITERIA:\n- passes\n`;
  assert.equal((await draftWithSkill(P5_SKILL, [ask])).prompts.length, 1);
  const plain = `${STEPS}\n## Principles\nP-1: the file change wakes it\nP-5: no new ledger, nothing new to show\n\nCRITERIA:\n- passes\n`;
  const r = await draftWithSkill(P5_SKILL, [plain]);
  assert.equal(r.prompts.length, 1);
  assert.equal(r.task.needsClarification, undefined);
});

test('P-5 gate: a skill file without P-5 behaves as before', async () => {
  const { prompts, task } = await draft([`${LEDGER_STEPS}\n## Principles\nP-1: the claim event\n\nCRITERIA:\n- passes\n`]);
  assert.equal(prompts.length, 1);
  assert.equal(task.needsClarification, undefined);
});

// 2026-12-13: a plan that creates a new non-Rust module always carries the P-2 line (deterministic fix, no model call).
const NEW_JS_STEPS = '1. Create src/widget-cache.js with the cache update function that records the new value correctly.\n'
  + '2. Add src/widget-cache.test.js that calls the update twice and asserts the second value is kept.\n'
  + '3. Run the test module and confirm both cases pass without touching any other behaviour at all.\n';
const NEW_JS_PLAN = `${NEW_JS_STEPS}\n## Principles\nP-1: the file change wakes it\nnot applicable: P-2\n\nCRITERIA:\n- the test passes\n`;

test('P-2: the prompt tells the planner to name the language and why', () => {
  const block = buildPrinciplesPromptBlock(parsePrinciplesFile(SKILL));
  assert.match(block, /the P-2 line must name the language and why.*P-2: JavaScript, because this repo is JavaScript/);
});

test('P-2: the language line appears only when P-2 is a loaded principle', () => {
  const withP2 = buildPrinciplesPromptBlock(parsePrinciplesFile('## P-2 One source of truth\nPlan question: Where does this state live?\n'));
  const withoutP2 = buildPrinciplesPromptBlock(parsePrinciplesFile('## P-5 Visible\nPlan question: What shows?\n'));
  assert.match(withP2, /the P-2 line must name the language and why/);
  assert.doesNotMatch(withoutP2, /the P-2 line must name the language and why/);
});

test('P-2: a plan creating a new .js module without a P-2 line gets one, once, before review; no model call', async () => {
  fs.writeFileSync(path.join(dir, 'package.json'), '{}');
  const { task, prompts } = await draft([NEW_JS_PLAN]);
  assert.equal(prompts.length, 1); // no send-back: the fix is deterministic
  assert.equal(task.needsClarification, undefined);
  assert.match(task.planResponse, /^P-2: JavaScript, because this repo is JavaScript \(new module: src\/widget-cache\.js\)$/m);
  assert.doesNotMatch(task.planResponse, /not applicable: P-2/);
  assert.equal(task.plan.principles.find((p) => p.id === 'P-2').answer.startsWith('JavaScript, because this repo is JavaScript'), true);
  assert.equal(task.plan.principles.filter((p) => p.id === 'P-2').length, 1);
  assert.ok(task.history.some((h) => /added the P-2 line/.test(h.detail || '')));
});

test('P-2: a plan that already cites P-2 is left alone; an existing module or only a test file adds nothing', () => {
  const { ensureP2Line } = require('./plan-principles.js');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'old.js'), '');
  const ids = ['P-1', 'P-2'];
  const cited = NEW_JS_PLAN.replace('not applicable: P-2', 'P-2: JavaScript, because the repo is JS');
  assert.equal(ensureP2Line(cited, { repoRoot: dir, knownIds: ids }).added, false);
  const existing = NEW_JS_PLAN.replace(/widget-cache\.js/g, 'old.js');
  assert.equal(ensureP2Line(existing, { repoRoot: dir, knownIds: ids }).added, false);
  const testOnly = NEW_JS_PLAN.replace('Create src/widget-cache.js', 'Edit the cache').replace(/src\/widget-cache\.js/g, 'the cache');
  assert.equal(ensureP2Line(testOnly, { repoRoot: dir, knownIds: ids }).added, false);
  assert.equal(ensureP2Line(NEW_JS_PLAN, { repoRoot: dir, knownIds: ['P-1'] }).added, false); // skill file has no P-2
  assert.equal(ensureP2Line(NEW_JS_PLAN, { repoRoot: undefined, knownIds: ids }).added, false);
});

test('P-2: a P-2 line kept when other principles share the not-applicable line', () => {
  const { ensureP2Line } = require('./plan-principles.js');
  const plan = NEW_JS_PLAN.replace('not applicable: P-2', 'not applicable: P-2, P-5');
  const out = ensureP2Line(plan, { repoRoot: dir, knownIds: ['P-1', 'P-2', 'P-5'] });
  assert.equal(out.added, true);
  assert.match(out.text, /not applicable: P-5/);
  assert.doesNotMatch(out.text, /not applicable:.*P-2/);
});

test('P-2: an absolute path counts as its path under the repo, and a path outside the repo is ignored', () => {
  const { plannedNewNonRustModules } = require('./plan-principles.js');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'old.js'), '');
  const existing = `1. Edit ${path.join(dir, 'src', 'old.js')} to keep the value.`;
  assert.deepEqual(plannedNewNonRustModules(existing, dir), []);
  const created = `1. Create ${path.join(dir, 'src', 'fresh.js')} for the value.`;
  assert.deepEqual(plannedNewNonRustModules(created, dir), ['src/fresh.js']);
  const outside = '1. Read /srv/other-repo/src/helper.js for the pattern.';
  assert.deepEqual(plannedNewNonRustModules(outside, dir), []);
});

test('withP2Line returns the same text ensureP2Line does for a plan that needs the line', () => {
  const { withP2Line, ensureP2Line } = require('./plan-principles.js');
  const ids = ['P-1', 'P-2', 'P-5'];
  const out = withP2Line(NEW_JS_PLAN, { repoRoot: dir, knownIds: ids });
  assert.equal(out, ensureP2Line(NEW_JS_PLAN, { repoRoot: dir, knownIds: ids }).text);
  assert.notEqual(out, NEW_JS_PLAN);
  assert.match(out, /^P-2: /m);
});

test('withP2Line returns the plan unchanged when no new non-Rust module is planned', () => {
  const { withP2Line } = require('./plan-principles.js');
  const testOnly = NEW_JS_PLAN.replace('Create src/widget-cache.js', 'Edit the cache').replace(/src\/widget-cache\.js/g, 'the cache');
  assert.equal(withP2Line(testOnly, { repoRoot: dir, knownIds: ['P-1', 'P-2'] }), testOnly);
});

test('withP2Line throws a TypeError when knownIds is omitted, rather than swallowing it', () => {
  const { withP2Line } = require('./plan-principles.js');
  assert.throws(() => withP2Line(NEW_JS_PLAN, { repoRoot: dir }), TypeError);
});

test('P-2: a section-only answer after a send-back gets the P-2 line on the appended plan', async () => {
  fs.writeFileSync(path.join(dir, 'package.json'), '{}');
  const first = `${NEW_JS_STEPS}\nCRITERIA:\n- the test passes\n`;
  const sectionOnly = '## Principles\nP-1: the file change wakes it\n';
  const { task, prompts } = await draft([first, sectionOnly]);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Answer with ONLY the '## Principles' section/);
  assert.equal(task.needsClarification, undefined);
  assert.match(task.planResponse, /Create src\/widget-cache\.js/);
  assert.match(task.planResponse, /^P-2: JavaScript, because this repo is JavaScript/m);
  assert.deepEqual(task.plan.principles.map((p) => p.id).sort(), ['P-1', 'P-2']);
});

// Task-named new modules: a plan that names only the test file still gets the P-2 line when the task's Files line names a new module.
const { ensureP2Line, taskNamedNewModules } = require('./plan-principles.js');
const p2Repo = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-p2-'));
fs.writeFileSync(path.join(p2Repo, 'package.json'), '{}');
fs.mkdirSync(path.join(p2Repo, 'src'));
after(() => fs.rmSync(p2Repo, { recursive: true, force: true }));
const P2_IDS = ['P-1', 'P-2'];
const TEST_ONLY_PLAN = '1. Add a focused test in src/stall-rule-facts.test.js.\n2. Run it.\n\n## Principles\nnot applicable: P-1\n\nCRITERIA:\n- the test passes\n';
const FILES_TASK = { promptContext: { rawText: 'add the stall rule\nFiles: src/stall-rule-facts.test.js, src/widget-cache.js' } };

test('task-named: a plan that names only a test file gets the P-2 line once for the task\'s new module', () => {
  const taskFiles = taskNamedNewModules(FILES_TASK, p2Repo);
  assert.deepEqual(taskFiles, ['src/widget-cache.js']);
  const out = ensureP2Line(TEST_ONLY_PLAN, { repoRoot: p2Repo, knownIds: P2_IDS, taskFiles });
  assert.equal(out.added, true);
  assert.equal(out.text.match(/^P-2: /gm).length, 1);
  assert.match(out.text, /^P-2: JavaScript, because this repo is JavaScript \(new module: src\/widget-cache\.js\)$/m);
});

test('task-named: a module that already exists in the checkout gets no P-2 line', () => {
  fs.writeFileSync(path.join(p2Repo, 'src', 'existing-cache.js'), 'module.exports = {};\n');
  const task = { promptContext: { rawText: 'Files: src/existing-cache.js, src/stall-rule-facts.test.js' } };
  assert.deepEqual(taskNamedNewModules(task, p2Repo), []);
  const out = ensureP2Line(TEST_ONLY_PLAN, { repoRoot: p2Repo, knownIds: P2_IDS, taskFiles: taskNamedNewModules(task, p2Repo) });
  assert.equal(out.added, false);
  assert.equal(out.text, TEST_ONLY_PLAN);
});

test('task-named: a plan with its own P-2 answer is unchanged even when the task names a new module', () => {
  const planWithP2 = '1. Add a focused test in src/stall-rule-facts.test.js.\n\n## Principles\nP-2: JavaScript, because the cache is JavaScript\n\nCRITERIA:\n- the test passes\n';
  const out = ensureP2Line(planWithP2, { repoRoot: p2Repo, knownIds: P2_IDS, taskFiles: taskNamedNewModules(FILES_TASK, p2Repo) });
  assert.equal(out.added, false);
  assert.equal(out.text, planWithP2);
});

test('task-named: a task with no Files line behaves exactly as before', () => {
  const task = { promptContext: { rawText: 'tweak the cache update' } };
  assert.deepEqual(taskNamedNewModules(task, p2Repo), []);
  assert.deepEqual(taskNamedNewModules({}, p2Repo), []);
  const before = ensureP2Line(TEST_ONLY_PLAN, { repoRoot: p2Repo, knownIds: P2_IDS });
  const after2 = ensureP2Line(TEST_ONLY_PLAN, { repoRoot: p2Repo, knownIds: P2_IDS, taskFiles: taskNamedNewModules(task, p2Repo) });
  assert.deepEqual(after2, before);
  assert.equal(after2.added, false);
});

test("a P-line in a chat's answer is read, the newest first, and never wins over a person's decision", () => {
  const { requestLines } = require('./plan-principles.js');
  const chat = (n) => `ANSWER FROM A CHAT (c, t):\nP-4: chat ${n}`;
  assert.deepStrictEqual(requestLines(['P-4: old', chat(1), chat(2)].join('\n')), ['P-4: chat 2', 'P-4: chat 1', 'P-4: old']);
  assert.deepStrictEqual(requestLines(['P-4: old', 'HUMAN DESIGN DECISION (x):\nP-4: person', chat(1)].join('\n')), ['P-4: person', 'P-4: chat 1', 'P-4: old']);
});
