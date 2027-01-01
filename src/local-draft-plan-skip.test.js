'use strict';

const test = require('node:test');
process.env.AGENT_MANAGER_PRINCIPLES = 'false'; // a principles skill installed on this machine must not gate the stub plans
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
// config.js throws at load unless a repo root is set; the test has no real consumer repo, so point it at this checkout.
process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || process.cwd();
const { isDeterministicChecklist, runPlanPass } = require('./local-draft.js');

const CHECKLIST = [
  'src/foo.js exports bar and `node -e "require(\'./src/foo.js\')"` exits 0',
  'src/foo.test.js contains a case for bar returning 42',
  'src/foo.js contains the string "bar"',
];

const NEW_SH_CHECKLIST = [
  'scripts/new-check.sh exists and `bash scripts/new-check.sh` exits 0',
  'src/foo.js contains the string "bar"',
  'src/foo.test.js contains a case for bar returning 42',
];

const PRINCIPLES_SKILL = `---
name: principles
---
## P-2 Language
Plan question: Which language does a new module use, and why?

## P-4 Failure states
Plan question: What does each failure state do, and what responds to it?

## P-9 Naming
Plan question: Does the change answer the question it is asked?
`;

function makeTask(overrides = {}) {
  return {
    id: 'test-plan-skip',
    source: 'adhoc',
    title: 'test',
    promptContext: { acceptanceCriteria: CHECKLIST, rawText: 'In src/foo.js add bar. In src/foo.test.js add a test.' },
    history: [],
    ...overrides,
  };
}

// A temporary repo with src/foo.js present (so it is not a new module) and a principles file, read through AGENT_MANAGER_PRINCIPLES_PATH.
async function withPrinciplesRepo(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-skip-'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'foo.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(dir, 'src', 'foo.test.js'), '\n');
  const skill = path.join(dir, 'SKILL.md');
  fs.writeFileSync(skill, PRINCIPLES_SKILL);
  const saved = { off: process.env.AGENT_MANAGER_PRINCIPLES, file: process.env.AGENT_MANAGER_PRINCIPLES_PATH };
  delete process.env.AGENT_MANAGER_PRINCIPLES;
  process.env.AGENT_MANAGER_PRINCIPLES_PATH = skill;
  try {
    return await fn(dir);
  } finally {
    if (saved.off === undefined) delete process.env.AGENT_MANAGER_PRINCIPLES; else process.env.AGENT_MANAGER_PRINCIPLES = saved.off;
    if (saved.file === undefined) delete process.env.AGENT_MANAGER_PRINCIPLES_PATH; else process.env.AGENT_MANAGER_PRINCIPLES_PATH = saved.file;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function planOptions(calls, extra = {}) {
  return {
    maybeLocked: (_l, fn) => fn(),
    resolvedCallIsLocal: false,
    resolvedLocalCall: async () => { calls.n += 1; return { text: 'Plan.\n\nCRITERIA:\n- src/foo.js exports bar' }; },
    profileSupportsThink: false,
    attempt: {},
    runOrientPassFn: async () => ({ skipped: true, turnsUsed: 0 }),
    ...extra,
  };
}

test('a 3-item deterministic checklist is recognised', () => {
  assert.equal(isDeterministicChecklist(makeTask()), true);
});

test('a checklist with only 2 items is not skipped', () => {
  assert.equal(isDeterministicChecklist(makeTask({ promptContext: { acceptanceCriteria: CHECKLIST.slice(0, 2) } })), false);
});

test('a checklist with one non-deterministic item is not skipped', () => {
  const criteria = [CHECKLIST[0], CHECKLIST[1], 'the code feels clean and well organised'];
  assert.equal(isDeterministicChecklist(makeTask({ promptContext: { acceptanceCriteria: criteria } })), false);
});

test('a _planCritiqueRevised task still runs the plan pass (not skipped)', () => {
  assert.equal(isDeterministicChecklist(makeTask({ _planCritiqueRevised: true })), false);
});

test('a skipped plan writes a plan-done history event with the skip prefix', async () => {
  const task = makeTask();
  const attempt = {};
  let modelCalls = 0;
  const result = await runPlanPass(task, {
    maybeLocked: (_l, fn) => fn(),
    resolvedCallIsLocal: false,
    resolvedLocalCall: async () => { modelCalls += 1; return { text: '' }; },
    profileSupportsThink: false,
    attempt,
    runOrientPassFn: async () => ({ skipped: true, turnsUsed: 0 }),
  });
  assert.equal(result.blocked, false);
  assert.equal(modelCalls, 0);
  const ev = task.history.find((e) => e.stage === 'plan-done');
  assert.ok(ev, 'expected a plan-done history event');
  assert.match(JSON.stringify(ev), /skipped plan pass: deterministic checklist/);
});

test('a checklist naming a new .sh file with a P-2 line is skipped, and the P-2 answer lands in task.plan.principles', async () => {
  await withPrinciplesRepo(async (dir) => {
    const task = makeTask({
      promptContext: { acceptanceCriteria: NEW_SH_CHECKLIST, rawText: 'P-2: JavaScript and shell, because the repo is JavaScript and the check is a shell script.' },
      generatedForRepoRoot: dir,
    });
    const calls = { n: 0 };
    const result = await runPlanPass(task, planOptions(calls));
    assert.equal(result.blocked, false);
    assert.equal(calls.n, 0, 'the plan pass must not run');
    assert.ok(task.history.find((e) => e.stage === 'plan-done' && /skipped plan pass: deterministic checklist/.test(JSON.stringify(e))));
    assert.equal(task.plan.principles.length, 1);
    assert.equal(task.plan.principles[0].id, 'P-2');
    assert.match(task.plan.principles[0].answer, /^JavaScript and shell/);
    assert.match(task.planResponse, /## Principles\nP-2: JavaScript and shell/);
    assert.doesNotMatch(task.planResponse, /P-9|not applicable/);
  });
});

test('the same checklist without a P-2 line is not skipped, and history names the refused file', async () => {
  await withPrinciplesRepo(async (dir) => {
    const task = makeTask({
      promptContext: { acceptanceCriteria: NEW_SH_CHECKLIST, rawText: 'In scripts/new-check.sh add a check.' },
      generatedForRepoRoot: dir,
    });
    const calls = { n: 0 };
    try { await runPlanPass(task, planOptions(calls)); } catch (_) { /* the model stub's plan may not parse; only the skip decision is under test */ }
    const refused = task.history.find((e) => e.stage === 'plan-skip-refused');
    assert.ok(refused, 'expected a plan-skip-refused history event');
    assert.match(JSON.stringify(refused), /scripts\/new-check\.sh/);
    assert.equal(task.history.some((e) => /skipped plan pass: deterministic checklist/.test(JSON.stringify(e))), false);
    assert.equal(calls.n >= 1, true, 'the plan pass must run');
  });
});

test('a checklist creating no new module with no P- lines is skipped with the same plan text as today', async () => {
  await withPrinciplesRepo(async (dir) => {
    const task = makeTask({ generatedForRepoRoot: dir });
    const calls = { n: 0 };
    const result = await runPlanPass(task, planOptions(calls));
    assert.equal(result.blocked, false);
    assert.equal(calls.n, 0);
    assert.equal(task.planResponse, `CRITERIA:\n${CHECKLIST.map((c) => `- ${c}`).join('\n')}`);
    assert.deepEqual(task.plan.principles, []);
  });
});

test('a named-change skip with a P-9 line gives task.plan.principles P-9', async () => {
  await withPrinciplesRepo(async (dir) => {
    const task = makeTask({
      promptContext: { acceptanceCriteria: ['src/foo.js exports bar', 'src/foo.test.js contains a case for bar'], rawText: 'P-9: the change answers the question it is asked.\nIn src/foo.js export bar.' },
      generatedForRepoRoot: dir,
    });
    const calls = { n: 0 };
    const result = await runPlanPass(task, planOptions(calls, { fileExistsFn: (p) => ['src/foo.js', 'src/foo.test.js'].includes(p) }));
    assert.equal(result.blocked, false);
    assert.equal(calls.n, 0, 'the named-change skip must apply');
    assert.ok(task.history.find((e) => e.stage === 'plan-done' && /skipped plan pass: named change/.test(JSON.stringify(e))));
    assert.equal(task.plan.principles.length, 1);
    assert.equal(task.plan.principles[0].id, 'P-9');
    assert.match(task.planResponse, /## Principles\nP-9:/);
  });
});

test('a reused plan with a Principles section lands its answers in task.plan.principles', async () => {
  await withPrinciplesRepo(async (dir) => {
    const plan = [
      '## Principles',
      'P-2: JavaScript, because the repo is JavaScript.',
      '',
      'CRITERIA:',
      '- src/foo.js exports bar and `node -e "require(\'./src/foo.js\')"` exits 0',
      '- src/foo.test.js contains a case for bar returning 42',
      '',
      'Steps:',
      '1. In src/foo.js add a bar export that returns 42.',
      '2. In src/foo.test.js add a test for bar returning 42.',
      '3. Run the node check in the criteria above.',
    ].join('\n');
    const task = makeTask({
      source: 'adhoc',
      isAgenticContinuation: true,
      lastGoodPlan: plan,
      promptContext: { acceptanceCriteria: CHECKLIST, rawText: 'P-9: the change answers the question it is asked.\nP-2: a second answer.' },
      generatedForRepoRoot: dir,
    });
    const calls = { n: 0 };
    const result = await runPlanPass(task, planOptions(calls));
    assert.equal(result.blocked, false);
    assert.equal(calls.n, 0, 'the reused plan must skip the model call');
    const ids = task.plan.principles.map((p) => p.id);
    assert.deepEqual(ids, ['P-2', 'P-9']);
    assert.equal(task.plan.principles[0].answer, 'JavaScript, because the repo is JavaScript.');
    assert.equal(task.lastGoodPlan, plan);
  });
});

// 2026-12-23: a retry skips the plan pass, so an answer the planner gave earlier must not be lost.
test('a retry keeps the answers the planner gave earlier, twice in a row, and the task text wins an id both name', async () => {
  await withPrinciplesRepo(async (dir) => {
    const task = makeTask({
      promptContext: { acceptanceCriteria: CHECKLIST, rawText: 'P-9: from the text.' },
      generatedForRepoRoot: dir,
      plan: { principles: [{ id: 'P-2', answer: 'from the planner' }, { id: 'P-9', answer: 'older, from the planner' }] },
    });
    for (let retry = 0; retry < 2; retry += 1) {
      const calls = { n: 0 };
      await runPlanPass(task, planOptions(calls));
      assert.equal(calls.n, 0);
      assert.deepEqual(task.plan.principles, [{ id: 'P-9', answer: 'from the text.' }, { id: 'P-2', answer: 'from the planner' }]);
      assert.match(task.planResponse, /^## Principles\nP-9: from the text\.\nP-2: from the planner\n\nCRITERIA:/);
    }
  });
});

test('an earlier P-2 answer of the planner lets a new module skip the plan pass again', async () => {
  await withPrinciplesRepo(async (dir) => {
    const task = makeTask({
      promptContext: { acceptanceCriteria: NEW_SH_CHECKLIST, rawText: 'In scripts/new-check.sh add a check.' },
      generatedForRepoRoot: dir, plan: { principles: [{ id: 'P-2', answer: 'shell' }] },
    });
    const calls = { n: 0 };
    await runPlanPass(task, planOptions(calls));
    assert.equal(calls.n, 0);
    assert.equal(task.history.some((e) => e.stage === 'plan-skip-refused'), false);
  });
});

test('a placeholder, a line in a code block and a P-2 in the middle of a line are no answer', async () => {
  await withPrinciplesRepo(async (dir) => {
    const texts = ['P-2: n/a', 'P-2: <your answer>', 'P-2:', 'P-2: not applicable.', '```\nP-2: shell\n```', 'The refusal said P-2: shell', '> P-2: shell'];
    for (const rawText of texts) {
      const task = makeTask({ promptContext: { acceptanceCriteria: NEW_SH_CHECKLIST, rawText }, generatedForRepoRoot: dir });
      try { await runPlanPass(task, planOptions({ n: 0 })); } catch (_) { /* only the skip decision is under test */ }
      assert.ok(task.history.some((e) => e.stage === 'plan-skip-refused'), rawText);
    }
    const real = makeTask({ promptContext: { acceptanceCriteria: NEW_SH_CHECKLIST, rawText: '```\nx\n```\nP-2: n/a would be wrong, it is shell' }, generatedForRepoRoot: dir });
    await runPlanPass(real, planOptions({ n: 0 }));
    assert.equal(real.plan.principles[0].id, 'P-2');
  });
});

test('a named change that adds a new module without a P-2 answer runs the plan pass', async () => {
  await withPrinciplesRepo(async (dir) => {
    const criteria = ['scripts/new-check.sh prints ok', 'src/foo.js exports bar'];
    const task = makeTask({ promptContext: { acceptanceCriteria: criteria, rawText: 'Create scripts/new-check.sh and in src/foo.js export bar.' }, generatedForRepoRoot: dir });
    const calls = { n: 0 };
    try { await runPlanPass(task, planOptions(calls, { fileExistsFn: () => true })); } catch (_) { /* only the skip decision is under test */ }
    assert.ok(task.history.some((e) => e.stage === 'plan-skip-named-change' && /plan-skipped-named-change/.test(JSON.stringify(e))), 'the named-change path must be the one reached');
    assert.ok(task.history.some((e) => e.stage === 'plan-skip-refused'));
    assert.ok(calls.n >= 1);
  });
});

// 2026-12-24: a review refusal for an uncited P-n reaches the next plan pass, so a skip cannot bypass the answer.
function refusedHistory(id) {
  return [{ stage: 'needs-work', detail: `reasons: (the plan did not cite ${id})` }];
}

test('a review refusal for not citing P-4, with no P-4 answer, does not skip the plan pass', async () => {
  await withPrinciplesRepo(async (dir) => {
    const task = makeTask({ generatedForRepoRoot: dir, history: refusedHistory('P-4') });
    const calls = { n: 0 };
    try { await runPlanPass(task, planOptions(calls)); } catch (_) { /* only the skip decision is under test */ }
    assert.ok(task.history.some((e) => e.stage === 'plan-skip-refused' && /P-4/.test(JSON.stringify(e))));
    assert.equal(task.history.some((e) => /skipped plan pass: deterministic checklist/.test(JSON.stringify(e))), false);
    assert.ok(calls.n >= 1, 'the plan pass must run');
  });
});

test('the same refused task with a real P-4 answer in its text skips the plan pass', async () => {
  await withPrinciplesRepo(async (dir) => {
    const task = makeTask({ generatedForRepoRoot: dir, history: refusedHistory('P-4'), promptContext: { acceptanceCriteria: CHECKLIST, rawText: 'P-4: the change only touches the skip gate' } });
    const calls = { n: 0 };
    const result = await runPlanPass(task, planOptions(calls));
    assert.equal(result.blocked, false);
    assert.equal(calls.n, 0, 'the skip must go on');
    assert.ok(task.history.some((e) => e.stage === 'plan-done' && /skipped plan pass: deterministic checklist/.test(JSON.stringify(e))));
    assert.equal(task.plan.principles[0].id, 'P-4');
  });
});

test('a refusal for P-4 with only a P-2 answer in the text is still refused', async () => {
  await withPrinciplesRepo(async (dir) => {
    const task = makeTask({ generatedForRepoRoot: dir, history: refusedHistory('P-4'), promptContext: { acceptanceCriteria: CHECKLIST, rawText: 'P-2: JavaScript, because the repo is JavaScript.' } });
    const calls = { n: 0 };
    try { await runPlanPass(task, planOptions(calls)); } catch (_) { /* only the skip decision is under test */ }
    assert.ok(task.history.some((e) => e.stage === 'plan-skip-refused' && /P-4/.test(JSON.stringify(e))));
    assert.ok(calls.n >= 1, 'the plan pass must run');
  });
});

test('a refusal older than a real plan pass does not refuse the skip', async () => {
  await withPrinciplesRepo(async (dir) => {
    const task = makeTask({ generatedForRepoRoot: dir, history: [...refusedHistory('P-4'), { stage: 'plan-done', detail: '1 attempt(s), 900 chars' }] });
    const calls = { n: 0 };
    await runPlanPass(task, planOptions(calls));
    assert.equal(calls.n, 0);
    assert.equal(task.history.some((e) => e.stage === 'plan-skip-refused'), false);
  });
});

test('a refusal for a principle the principles file does not name does not refuse the skip', async () => {
  await withPrinciplesRepo(async (dir) => {
    const task = makeTask({ generatedForRepoRoot: dir, history: refusedHistory('P-7') });
    const calls = { n: 0 };
    await runPlanPass(task, planOptions(calls));
    assert.equal(calls.n, 0);
    assert.equal(task.history.some((e) => e.stage === 'plan-skip-refused'), false);
  });
});

test('the plan pass a refused skip runs is told to answer the P-n the review named', async () => {
  await withPrinciplesRepo(async (dir) => {
    const task = makeTask({ generatedForRepoRoot: dir, history: refusedHistory('P-4') });
    const sent = [];
    try {
      await runPlanPass(task, planOptions({ n: 0 }, { resolvedLocalCall: async (...args) => { sent.push(JSON.stringify(args)); return { text: 'Plan.\n\nCRITERIA:\n- src/foo.js exports bar' }; } }));
    } catch (_) { /* only the prompt is under test */ }
    assert.ok(sent.length >= 1, 'the plan pass must call the model');
    assert.match(sent.join('\n'), /The review refused the plan for not citing P-4/);
  });
});

for (const [name, file] of [['a Python file', 'src/bar.py'], ['a JavaScript file', 'src/bar.js']]) {
  test(`a new module named only on the task's Files: line, ${name}, refuses the skip`, async () => {
    await withPrinciplesRepo(async (dir) => {
      const task = makeTask({ promptContext: { acceptanceCriteria: CHECKLIST, rawText: `Add the commands.\nFiles: ${file}, test_role_commands.py` }, generatedForRepoRoot: dir });
      const calls = { n: 0 };
      try { await runPlanPass(task, planOptions(calls)); } catch (_) { /* only the skip decision is under test */ }
      const refused = task.history.find((e) => e.stage === 'plan-skip-refused');
      assert.ok(refused, 'expected a plan-skip-refused history event');
      assert.ok(JSON.stringify(refused).includes(file));
      assert.ok(calls.n >= 1, 'the plan pass must run');
    });
  });
}

test('a Files: line naming only files that exist, or only tests, keeps the skip', async () => {
  await withPrinciplesRepo(async (dir) => {
    const task = makeTask({ promptContext: { acceptanceCriteria: CHECKLIST, rawText: 'Change foo.\nFiles: src/foo.js, test_new.py, notes.md' }, generatedForRepoRoot: dir });
    const calls = { n: 0 };
    await runPlanPass(task, planOptions(calls));
    assert.equal(calls.n, 0);
  });
});

for (const [name, rawText, file] of [
  ['a root-level file', 'Add no timer.  Create role_commands.py.  Facts follow.', 'role_commands.py'],
  ['a file in a folder, in backticks', 'Repo: this repo. Create `src/draft-adoption.js` with a function.', 'src/draft-adoption.js'],
  ['a list line', 'Steps:\n- Create a new module `adoption.py`\n- wire it', 'adoption.py'],
]) {
  test(`a task sentence that says to create ${name} refuses the skip`, async () => {
    await withPrinciplesRepo(async (dir) => {
      const task = makeTask({ promptContext: { acceptanceCriteria: CHECKLIST, rawText }, generatedForRepoRoot: dir });
      const calls = { n: 0 };
      try { await runPlanPass(task, planOptions(calls)); } catch (_) { /* only the skip decision is under test */ }
      const refused = task.history.find((e) => e.stage === 'plan-skip-refused');
      assert.ok(refused, 'expected a plan-skip-refused history event');
      assert.ok(JSON.stringify(refused).includes(file));
    });
  });
}

test('the skip stays for "Do not create", an existing file, a test file and a file only mentioned', async () => {
  await withPrinciplesRepo(async (dir) => {
    const rawText = 'Do not create job_threads.py. Create src/foo.js. Create test_new.py. Read helper.py first.';
    const task = makeTask({ promptContext: { acceptanceCriteria: CHECKLIST, rawText }, generatedForRepoRoot: dir });
    const calls = { n: 0 };
    await runPlanPass(task, planOptions(calls));
    assert.equal(calls.n, 0, JSON.stringify(task.history));
  });
});

test('the AGENT_MANAGER_ADHOC_CHECKLIST_SKIP=false kill switch turns the checklist skip off', async () => {
  const saved = process.env.AGENT_MANAGER_ADHOC_CHECKLIST_SKIP;
  process.env.AGENT_MANAGER_ADHOC_CHECKLIST_SKIP = 'false';
  try {
    assert.equal(isDeterministicChecklist(makeTask()), false);
    await withPrinciplesRepo(async (dir) => {
      const task = makeTask({ generatedForRepoRoot: dir });
      const calls = { n: 0 };
      try { await runPlanPass(task, planOptions(calls)); } catch (_) { /* only the skip decision is under test */ }
      assert.equal(task.history.some((e) => /skipped plan pass: deterministic checklist/.test(JSON.stringify(e))), false);
      assert.ok(calls.n >= 1, 'the plan pass must run when the kill switch is off');
    });
  } finally {
    if (saved === undefined) delete process.env.AGENT_MANAGER_ADHOC_CHECKLIST_SKIP; else process.env.AGENT_MANAGER_ADHOC_CHECKLIST_SKIP = saved;
  }
});

test('a deterministic checklist from a non-adhoc source is not skipped', () => {
  assert.equal(isDeterministicChecklist(makeTask({ source: 'brain_dump' })), false);
});

test('a checklist item with no check wording makes the checklist not deterministic', () => {
  const criteria = [CHECKLIST[0], CHECKLIST[1], 'src/foo.js is well organised'];
  assert.equal(isDeterministicChecklist(makeTask({ promptContext: { acceptanceCriteria: criteria } })), false);
});

test('a checklist item with no file path makes the checklist not deterministic', () => {
  const criteria = [CHECKLIST[0], CHECKLIST[1], 'the bar function contains 42'];
  assert.equal(isDeterministicChecklist(makeTask({ promptContext: { acceptanceCriteria: criteria } })), false);
});

test('a 4-item deterministic checklist is skipped and its history line counts 4 items', async () => {
  await withPrinciplesRepo(async (dir) => {
    const criteria = [...CHECKLIST, 'src/foo.js exports bar and `node -e "require(\'./src/foo.js\')"` exits 0'];
    const task = makeTask({ promptContext: { acceptanceCriteria: criteria, rawText: 'In src/foo.js add bar.' }, generatedForRepoRoot: dir });
    const calls = { n: 0 };
    const result = await runPlanPass(task, planOptions(calls));
    assert.equal(result.blocked, false);
    assert.equal(calls.n, 0, 'the 4-item checklist must skip the plan pass');
    assert.ok(task.history.some((e) => e.stage === 'plan-done' && /skipped plan pass: deterministic checklist \(4 items\)/.test(JSON.stringify(e))));
  });
});

test('a skipped plan stores the criteria as lastGoodPlan and planResponse, with no principles section when none apply', async () => {
  await withPrinciplesRepo(async (dir) => {
    const task = makeTask({ generatedForRepoRoot: dir });
    const calls = { n: 0 };
    await runPlanPass(task, planOptions(calls));
    const expected = `CRITERIA:\n${CHECKLIST.map((c) => `- ${c}`).join('\n')}`;
    assert.equal(calls.n, 0);
    assert.equal(task.lastGoodPlan, expected);
    assert.equal(task.planResponse, expected);
    assert.doesNotMatch(task.planResponse, /## Principles/);
  });
});
