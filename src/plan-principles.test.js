'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  MISSING_REASON, parsePrinciplesFile, readPrinciples, buildPrinciplesPromptBlock,
  parsePrinciplesSection, stripPrinciplesSection,
} = require('./plan-principles.js');
const { NOT_A_PLAN_NOTE, ONE_REPLY_RULE } = require('./plan-reply.js');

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

// ---- readPrinciplesFromTaskText ----

test('readPrinciplesFromTaskText: empty string returns []', () => {
  const { readPrinciplesFromTaskText } = require('./plan-principles.js');
  assert.deepEqual(readPrinciplesFromTaskText(''), []);
});

test('readPrinciplesFromTaskText: no P- lines returns []', () => {
  const { readPrinciplesFromTaskText } = require('./plan-principles.js');
  assert.deepEqual(readPrinciplesFromTaskText('Hello world\nNo principles here'), []);
});

test('readPrinciplesFromTaskText: single P- line', () => {
  const { readPrinciplesFromTaskText } = require('./plan-principles.js');
  assert.deepEqual(readPrinciplesFromTaskText('P-1'), ['P-1']);
});

test('readPrinciplesFromTaskText: multiple P- lines in order', () => {
  const { readPrinciplesFromTaskText } = require('./plan-principles.js');
  assert.deepEqual(readPrinciplesFromTaskText('P-1\nP-3\nP-7'), ['P-1', 'P-3', 'P-7']);
});

test('readPrinciplesFromTaskText: mixed content keeps only P- lines', () => {
  const { readPrinciplesFromTaskText } = require('./plan-principles.js');
  assert.deepEqual(readPrinciplesFromTaskText('Some text\nP-2\nMore text\nP-4'), ['P-2', 'P-4']);
});

test('readPrinciplesFromTaskText: malformed lines (no dash, no identifier) skipped', () => {
  const { readPrinciplesFromTaskText } = require('./plan-principles.js');
  assert.deepEqual(readPrinciplesFromTaskText('P-abc\nP-1 \nP-3'), ['P-3']);
});

test('readPrinciplesFromTaskText: duplicates preserved in order', () => {
  const { readPrinciplesFromTaskText } = require('./plan-principles.js');
  assert.deepEqual(readPrinciplesFromTaskText('P-1\nP-1\nP-2'), ['P-1', 'P-1', 'P-2']);
});

test('readPrinciplesFromTaskText: P- line with trailing text still matches', () => {
  const { readPrinciplesFromTaskText } = require('./plan-principles.js');
  assert.deepEqual(readPrinciplesFromTaskText('P-5: shows in tab'), ['P-5']);
});

// ---- parsePrinciplesSection with rawTaskText ----

test('parsePrinciplesSection: rawTaskText adds ids not in the section', () => {
  const { parsePrinciplesSection } = require('./plan-principles.js');
  const r = parsePrinciplesSection('## Principles\nP-1: answer one', ['P-1', 'P-2', 'P-3'], 'P-2\nP-3');
  assert.equal(r.found, true);
  const ids = r.principles.map((p) => p.id).sort();
  assert.deepEqual(ids, ['P-1', 'P-2', 'P-3']);
  assert.equal(r.principles.find((p) => p.id === 'P-1').answer, 'answer one');
  assert.equal(r.principles.find((p) => p.id === 'P-2').answer, '');
  assert.equal(r.principles.find((p) => p.id === 'P-3').answer, '');
});

test('parsePrinciplesSection: rawTaskText ignored when section missing but knownIds filters', () => {
  const { parsePrinciplesSection } = require('./plan-principles.js');
  const r = parsePrinciplesSection('no section here', ['P-1', 'P-2'], 'P-1\nP-2\nP-99');
  assert.equal(r.found, true);
  const ids = r.principles.map((p) => p.id).sort();
  assert.deepEqual(ids, ['P-1', 'P-2']);
});

test('parsePrinciplesSection: rawTaskText dedupes ids already in the section', () => {
  const { parsePrinciplesSection } = require('./plan-principles.js');
  const r = parsePrinciplesSection('## Principles\nP-1: from section', ['P-1', 'P-2'], 'P-1\nP-2');
  assert.equal(r.principles.length, 2);
  assert.equal(r.principles.find((p) => p.id === 'P-1').answer, 'from section');
  assert.equal(r.principles.find((p) => p.id === 'P-2').answer, '');
});

// ---- readPrinciples with rawTaskText ----

test('readPrinciples: rawTaskText merges with SKILL.md when file is readable', () => {
  const { readPrinciples } = require('./plan-principles.js');
  const read = readPrinciples({ env: { AGENT_MANAGER_PRINCIPLES_PATH: skillPath }, rawTaskText: 'P-1\nP-2\nP-99' });
  assert.equal(read.problem, undefined);
  const ids = read.principles.map((p) => p.id);
  assert.ok(ids.includes('P-1'));
  assert.ok(ids.includes('P-2'));
  assert.ok(!ids.includes('P-99'));
});

test('readPrinciples: rawTaskText used when skill file missing', () => {
  const { readPrinciples } = require('./plan-principles.js');
  const read = readPrinciples({ env: { AGENT_MANAGER_PRINCIPLES_PATH: path.join(dir, 'nope.md') }, rawTaskText: 'P-1\nP-2' });
  assert.match(read.problem, /no principles skill file/);
  const ids = read.principles.map((p) => p.id).sort();
  assert.deepEqual(ids, ['P-1', 'P-2']);
});

test('readPrinciples: rawTaskText used when skill file has no P-n entries', () => {
  const emptySkill = path.join(dir, 'empty-skill.md');
  fs.writeFileSync(emptySkill, '# Principles\nNo P- lines here.\n');
  const { readPrinciples } = require('./plan-principles.js');
  const read = readPrinciples({ env: { AGENT_MANAGER_PRINCIPLES_PATH: emptySkill }, rawTaskText: 'P-5' });
  assert.match(read.problem, /has no 'P-n' entry/);
  assert.deepEqual(read.principles.map((p) => p.id), ['P-5']);
});
