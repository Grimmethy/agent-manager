const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exact-patch-repo-'));
process.env.AGENT_MANAGER_REPO_ROOT = root;
const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8' });
git('init', '-q');
fs.mkdirSync(path.join(root, 'src'));
fs.writeFileSync(path.join(root, 'src/a.js'), 'one\n');
git('add', '.');
git('commit', '-qm', 'base');

const { findDiffs, exactPatchOf, splitForbidden } = require('./exact-patch.js');
const { resolveAcceptanceCriteria } = require('../acceptance-criteria.js');
const { setDecomposePassRunner, runDecomposePassIfAvailable } = require('../decompose-pass-route.js');
const { resolveAgenticDraft } = require('../agentic-draft-common.js');
const { skipPlanForExactPatch } = require('../local-draft.js');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const F = '```';
const diff = (from, to) => [F + 'diff', 'diff --git a/src/a.js b/src/a.js', '--- a/src/a.js', '+++ b/src/a.js', '@@ -1 +1 @@', '-' + from, '+' + to,
  'diff --git a/src/a.test.js b/src/a.test.js', 'new file mode 100644', '--- /dev/null', '+++ b/src/a.test.js', '@@ -0,0 +1 @@', '+// t', F].join('\n');
const task = (text) => ({ id: 'x', source: 'adhoc', domain: 'adhoc', generatedForRepoRoot: root, history: [], promptContext: { rawText: 'Fix it.\n\n' + text } });
const good = () => task(diff('one', 'two'));
const stale = () => task(diff('gone', 'two'));
const PLAN = 'CRITERIA:\n- a history event names the record id\n';

test('a diff that applies to main is an exact patch; the checkout is not touched', () => {
  assert.deepStrictEqual(exactPatchOf(good()).files, ['src/a.js', 'src/a.test.js']);
  assert.strictEqual(git('status', '--porcelain'), '');
});

test("on a node the node's own checkout is used: the primary's path need not exist there", () => {
  const onNode = { ...good(), generatedForRepoRoot: path.join(root, 'not-on-this-machine'), nodeRepoPath: root };
  process.env.AGENT_MANAGER_REPO_ROOT = path.join(root, 'nothing-here'); // so the configured root cannot stand in
  try {
    assert.ok(exactPatchOf(onNode));
    delete onNode.nodeRepoPath;
    assert.strictEqual(exactPatchOf(onNode), null);
  } finally { process.env.AGENT_MANAGER_REPO_ROOT = root; }
});

test('a diff that does not apply, a quoted header or a bare fence is not one', () => {
  assert.strictEqual(exactPatchOf(stale()), null);
  assert.strictEqual(exactPatchOf(task('diff --git a/src/a.js b/src/a.js')), null);
  assert.strictEqual(findDiffs(F + 'diff\n-one\n+two\n' + F), null);
  assert.strictEqual(exactPatchOf(task(F + 'diff\ndiff --git a/src/none.js b/src/none.js\n' + F)), null);
});

test('an exact patch is never split, with no phrase in the text', async () => {
  assert.strictEqual(splitForbidden(good()).forbidden, true);
  assert.strictEqual(splitForbidden(stale()).forbidden, false);
  setDecomposePassRunner({ runDecomposePass: async () => ({ subTasks: [{}, {}] }) });
  assert.strictEqual(await runDecomposePassIfAvailable(good(), {}), null);
  assert.ok(await runDecomposePassIfAvailable(stale(), {}));
});

test('a builder that answers decompose on an exact patch is sent back, then the owner is asked', () => {
  const t = good();
  t.turnBudgetExhaustedBefore = true;
  const answer = { result: { response: 'RESOLUTION: decompose\n[{"title":"a","rawText":"a"},{"title":"b","rawText":"b"}]' }, worktreeDir: root };
  const first = resolveAgenticDraft(t, answer);
  assert.match(first.blockedReason, /exact patch/);
  assert.strictEqual(t.subTaskProposals, undefined);
  resolveAgenticDraft(t, answer);
  resolveAgenticDraft(t, answer);
  assert.ok(t.needsClarification);
});

test('an exact patch is not planned and takes no line from a plan', () => {
  const t = good();
  assert.strictEqual(skipPlanForExactPatch(t, {}), true);
  assert.strictEqual(t.acceptanceCriteriaSource, 'exact-patch');
  assert.ok(t.acceptanceCriteria.includes('`node --test src/a.test.js` passes.'));
  assert.strictEqual(skipPlanForExactPatch(stale(), {}), false);
  const out = resolveAcceptanceCriteria({ ...good(), planResponse: PLAN });
  assert.ok(!out.criteria.join(' ').includes('history event'));
  assert.strictEqual(resolveAcceptanceCriteria({ ...stale(), planResponse: PLAN }).source, 'plan-derived');
});

test('lines the task carries still count', () => {
  const t = good();
  t.promptContext.acceptanceCriteria = ['the new line is there'];
  assert.deepStrictEqual(resolveAcceptanceCriteria(t).criteria, ['the new line is there']);
});
