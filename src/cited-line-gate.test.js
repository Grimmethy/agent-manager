'use strict';
require('./test-tmp-cleanup');

// A request whose plan is skipped, or that is filed with a patch, has its own P- lines checked before any build.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cited-line-'));
process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || root;
const skill = path.join(root, 'principles.md');
fs.writeFileSync(skill, '## P-4 Failures\nPlan question: what can fail?\n\n## P-5 Visible state\nPlan question: where does it show?\n');
process.env.AGENT_MANAGER_PRINCIPLES_PATH = skill;
const { requestLines, requestLineProblem } = require('./plan-principles.js');
const { queueAdhocTask } = require('./queue-adhoc-task.js');
const { runPlanPass } = require('./local-draft.js');

const BAD = 'P-4: a stuck command -> caught by the try, nothing to do';
const GOOD = 'P-4: a stuck command -> caught by the supervisor, goes to the lane owner';
const PATCH = ['```diff', 'diff --git a/a.txt b/a.txt', 'new file mode 100644', '--- /dev/null', '+++ b/a.txt', '@@ -0,0 +1 @@', '+x', '```'].join('\n');

function file(rawText) {
  const pipelineDir = fs.mkdtempSync(path.join(root, 'pipe-'));
  const domainsPath = path.join(pipelineDir, 'task-domains.json');
  fs.writeFileSync(domainsPath, JSON.stringify({ adhoc: {} }));
  return queueAdhocTask({ title: 'T', promptContext: { rawText }, domain: 'adhoc', generatedForRepoRoot: root }, { pipelineDir, domainsPath });
}

test('a request with a patch and a bad P-4 line is refused, naming the line', () => {
  assert.throws(() => file(`${BAD}\n${PATCH}`), /not filed, missing P-4 failure-state answer.*nothing to do/);
});

test('a good line, no line, or a request without a patch is filed', () => {
  assert.ok(file(`${GOOD}\n${PATCH}`).filePath);
  assert.ok(file(PATCH).filePath);
  assert.ok(file(BAD).filePath);
});

test('a line written in a later answer replaces the old one, and a line in a code block is not read', () => {
  const answered = `${BAD}\n\nHUMAN DESIGN DECISION (x):\n${GOOD}`;
  assert.strictEqual(requestLines(answered)[0], GOOD);
  assert.strictEqual(requestLineProblem(answered, { repoRoot: root }), null);
  assert.deepStrictEqual(requestLines(`\`\`\`\n${BAD}\n\`\`\``), []);
});

// A git repo the exact patch applies to, so the plan pass is skipped with no model call.
function patchTask(rawText) {
  const repo = fs.mkdtempSync(path.join(root, 'repo-'));
  const git = (...a) => require('child_process').execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'ignore' });
  git('init');
  git('commit', '--allow-empty', '-m', 'base');
  return { id: 't', title: 'T', domain: 'adhoc', source: 'manual', generatedForRepoRoot: repo, promptContext: { rawText, acceptanceCriteria: ['a.txt exists'] }, history: [] };
}

test('a skipped plan with a bad P-4 line parks before the build', async () => {
  const task = patchTask(`${BAD}\n${PATCH}`);
  const out = await runPlanPass(task, { attempt: {} });
  assert.deepStrictEqual(out, { blocked: false, needsClarification: true });
  assert.match(task.needsClarification.openQuestions, /Refused part: "a stuck command -> caught by the try, nothing to do"/);
});

test('a skipped plan with a good P-4 line goes on to the build', async () => {
  assert.deepStrictEqual(await runPlanPass(patchTask(`${GOOD}\n${PATCH}`), { attempt: {} }), { blocked: false });
});

test('an answer is read after a patch that holds a ``` context line, and after a block left open', () => {
  const md = ['```diff', 'diff --git a/d.md b/d.md', '--- a/d.md', '+++ b/d.md', '@@ -1,2 +1,3 @@', ' ```', ' b', '+c', '```'].join('\n');
  for (const head of [md, '```\nleft open']) {
    assert.strictEqual(requestLines(`${BAD}\n${head}\n\nHUMAN DESIGN DECISION (x):\n${GOOD}`)[0], GOOD);
  }
});

test('a continuation whose earlier plan holds a bad line is planned again, not parked on a line no answer can replace', async () => {
  const plan = ['## Principles', BAD, '', 'CRITERIA:', '- src/foo.js exports bar and `node -e "require(1)"` exits 0', '- src/foo.test.js contains a case for bar returning 42', '',
    'Steps:', '1. In src/foo.js add a bar export that returns 42.', '2. In src/foo.test.js add a test for bar returning 42.', '3. Run the node check in the criteria above.'].join('\n');
  // No patch: the exact-patch skip would come first and never reach the reused plan.
  const task = { ...patchTask(`do it\n\nHUMAN DESIGN DECISION (x):\n${GOOD}`), source: 'adhoc', isAgenticContinuation: true, lastGoodPlan: plan };
  try { await runPlanPass(task, { attempt: {}, maybeLocked: (_l, f) => f(), resolvedLocalCall: async () => ({ text: '' }), runOrientPassFn: async () => ({ skipped: true, turnsUsed: 0 }) }); } catch (_) { /* the stub plan pass may not finish */ }
  assert.strictEqual(task.history.some((h) => /reused the prior plan/.test(String(h.detail))), false);
});

test('a patch with no P- line is filed when no repo folder is given or set', () => {
  const prev = process.env.AGENT_MANAGER_REPO_ROOT;
  delete process.env.AGENT_MANAGER_REPO_ROOT;
  try {
    const pipelineDir = fs.mkdtempSync(path.join(root, 'pipe-'));
    const domainsPath = path.join(pipelineDir, 'task-domains.json');
    fs.writeFileSync(domainsPath, JSON.stringify({ adhoc: {} }));
    assert.ok(queueAdhocTask({ title: 'T', promptContext: { rawText: PATCH }, domain: 'adhoc' }, { pipelineDir, domainsPath }).filePath);
  } finally { if (prev !== undefined) process.env.AGENT_MANAGER_REPO_ROOT = prev; }
});
