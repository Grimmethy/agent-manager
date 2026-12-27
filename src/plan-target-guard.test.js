'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { planTargetGuard: guardOutcome, isDeclaredCreateTarget, isRuntimePath } = require('./plan-target-guard.js');
// Most tests below pin the BLOCK outcome, which now happens on a task's second attempt (revisionCount 1). A first attempt returns `revise`;
// that outcome is tested directly in the revise tests below. The assertions in the older tests are unchanged.
const planTargetGuard = (task, ...rest) => guardOutcome({ ...task, revisionCount: 1 }, ...rest);

test('first attempt on a missing non-create target returns revise, not block', () => {
  const repo = tmpRepo();
  const r = guardOutcome({ title: 'Edit src/phantom.js' }, 'EDIT `src/phantom.js` to add the guard.', repo, ['src']);
  assert.equal(r.blocked, false);
  assert.equal(r.revise.revisionCount, 1);
  assert.match(r.revise.feedback, /^plan cites missing-file target\(s\): src\/phantom\.js/);
  assert.match(r.revise.feedback, /mark src\/phantom\.js as create/);
  assert.match(r.revise.feedback, /correct the path to an existing file/);
});

test('second attempt on the same missing target blocks', () => {
  const repo = tmpRepo();
  const r = guardOutcome({ title: 'Edit src/phantom.js', revisionCount: 1 }, 'EDIT `src/phantom.js` to add the guard.', repo, ['src']);
  assert.equal(r.blocked, true);
  assert.equal(r.revise, undefined);
});

test('two missing paths: feedback names both and offers both suggestions', () => {
  const repo = tmpRepo();
  // Explicit type declarations: extractDeclaredTargets reads only one backticked path from prose, but the guard merges every explicit {type, path} entry.
  const plan = 'Edit {type: "modify", path: "src/a-phantom.js"} and also edit {type: "modify", path: "src/b-phantom.js"}.';
  const r = guardOutcome({ title: 'Edit two files' }, plan, repo, ['src']);
  assert.equal(r.blocked, false);
  assert.match(r.revise.feedback, /src\/a-phantom\.js/);
  assert.match(r.revise.feedback, /src\/b-phantom\.js/);
  assert.match(r.revise.feedback, /mark src\/a-phantom\.js as create/);
  assert.match(r.revise.feedback, /mark src\/b-phantom\.js as create/);
  assert.match(r.revise.feedback, /correct the path to an existing file/);
});

test('nearMatches entries appear in the revise feedback', () => {
  const repo = tmpRepo();
  const r = guardOutcome({ title: 'Edit src/phantom.js', nearMatches: ['src/lib/phantom.js'] }, 'EDIT `src/phantom.js`.', repo, ['src']);
  assert.equal(r.blocked, false);
  assert.match(r.revise.feedback, /src\/lib\/phantom\.js/);
});
const { PLAN_TARGET_REASON_RE } = require('./lib/gate-readmit.js');

// 2026-12-27: a shell pattern (star in a file name) in a task command is not a missing file target.
test('shell pattern in rawText (test command, star in the file name) is not a missing target', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit src/real.js to add a guard', promptContext: { rawText: 'Files: src/drain*.test.js\n\nFiles: src/drain*.test.js' } };
  const r = planTargetGuard(task, 'Edit `src/real.js` to add a guard.', repo, ['src']);
  assert.equal(r.blocked, false);
  assert.equal(r.revise, undefined);
});

test('shell pattern in the task title (star in the file name) is not a missing target', () => {
  const repo = tmpRepo();
  const task = { title: 'Run node --test src/*.drain.test.js and edit src/real.js' };
  const r = planTargetGuard(task, 'Edit `src/real.js` to add a guard.', repo, ['src']);
  assert.equal(r.blocked, false);
  assert.equal(r.revise, undefined);
});

test('shell pattern in the task plus a real missing file in the plan: blocked, and missing names only that file', () => {
  const repo = tmpRepo();
  const task = { title: 'Run node --test src/*.drain.test.js and edit src/no-such-file.js', promptContext: { rawText: 'Run node --test src/*.drain.test.js.' } };
  const r = planTargetGuard(task, 'EDIT `src/no-such-file.js` to add the guard.', repo, ['src']);
  assert.equal(r.blocked, true);
  assert.deepEqual(r.missing, ['src/no-such-file.js']);
});

test('a missing dot-file (.no-such-rc.json) is still blocked at revisionCount 1', () => {
  const repo = tmpRepo();
  const r = planTargetGuard({ title: 'Edit .no-such-rc.json' }, 'EDIT `.no-such-rc.json` to add the guard.', repo, ['src']);
  assert.equal(r.blocked, true);
});

test('a missing file named inside a pattern and once on its own in the task text is still a target', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit src/no-such-x.js and run node --test src/no-such-x.*.js' };
  const r = planTargetGuard(task, 'EDIT `src/no-such-x.js`.', repo, ['src']);
  assert.equal(r.blocked, true);
  assert.deepEqual(r.missing, ['src/no-such-x.js']);
});

test('a missing file in Markdown bold is still blocked at revisionCount 1', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit src/no-such-file-x.js' };
  const r = planTargetGuard(task, 'FILES: **src/no-such-file-x.js**', repo, ['src']);
  assert.equal(r.blocked, true);
});

test('a missing file at the end of a question is still blocked at revisionCount 1', () => {
  const repo = tmpRepo();
  const task = { title: 'Does src/no-such-q.js exist?' };
  const r = planTargetGuard(task, 'EDIT `src/no-such-q.js`.', repo, ['src']);
  assert.equal(r.blocked, true);
});

test('a name with a star in the middle, appearing in the plan text, is dropped (not blocked)', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit src/real.js' };
  const r = planTargetGuard(task, 'Edit `src/real.js` and run node --test src/*.test.js.', repo, ['src']);
  assert.equal(r.blocked, false);
});

test('isRuntimePath: a .local/state mention without ~/ does not count as a repo hit', () => {
  const repo = tmpRepo();
  assert.equal(isRuntimePath('q.json', '~/.local/state/x/q.json and .local/state/x/q.json', repo), true);
});

test('isRuntimePath: a src/ mention with a real src/ folder is a repo hit, not runtime', () => {
  const repo = tmpRepo();
  assert.equal(isRuntimePath('q.json', 'src/q.json and ~/.local/state/q.json', repo), false);
});

function tmpRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-target-guard-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'real.js'), '// real\n');
  return dir;
}

test('blocked:false when the plan-declared target exists', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit src/real.js to add a guard' };
  const r = planTargetGuard(task, 'Edit `src/real.js` to add a guard.', repo, ['src']);
  assert.equal(r.blocked, false);
});

test('blocked:true + missing list when a declared target does not exist and is not a create mention', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit src/phantom.js to add a guard' };
  const planText = 'EDIT `src/phantom.js` to add the guard.';
  const r = planTargetGuard(task, planText, repo, ['src']);
  assert.equal(r.blocked, true);
  assert.deepEqual(r.missing, ['src/phantom.js']);
  assert.match(r.reason, /^plan cites missing-file target\(s\): src\/phantom\.js/);
  assert.match(r.reason, /mark as a create target/);
});

// 2026-10-30: after a human decision exists on the task the block message says how to correct the target.
const HINT = ' -- a human decision exists on this task: answer it again with a "Files:" line naming the real paths to correct the target';

test('a blocked task WITHOUT a decision block gets the create-target hint', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit src/phantom.js to add a guard', promptContext: { rawText: 'Edit src/phantom.js.' } };
  const r = planTargetGuard(task, 'EDIT `src/phantom.js` to add the guard.', repo, ['src']);
  assert.equal(r.blocked, true);
  assert.match(r.reason, /^plan cites missing-file target\(s\): src\/phantom\.js/);
  assert.match(r.reason, /mark as a create target/);
});

test('the same blocked task WITH a decision block gets both hints appended', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit src/phantom.js to add a guard', promptContext: { rawText: 'Edit src/phantom.js.\n\nHUMAN DESIGN DECISION (answered directly from Chat, 2026-10-30):\nthe file moved\n' } };
  const r = planTargetGuard(task, 'EDIT `src/phantom.js` to add the guard.', repo, ['src']);
  assert.equal(r.blocked, true);
  assert.deepEqual(r.missing, ['src/phantom.js']);
  assert.match(r.reason, /^plan cites missing-file target\(s\): src\/phantom\.js/);
  assert.match(r.reason, /mark as a create target/);
  assert.match(r.reason, /-- a human decision exists on this task/);
});

test('the reason still matches the gate-readmit prefix regex with and without the hint', () => {
  const repo = tmpRepo();
  const plain = planTargetGuard({ title: 'Edit src/phantom.js' }, 'EDIT `src/phantom.js`.', repo, ['src']);
  const decided = planTargetGuard({ title: 'Edit src/phantom.js', promptContext: { rawText: 'HUMAN DESIGN DECISION (x):\ny' } }, 'EDIT `src/phantom.js`.', repo, ['src']);
  assert.match(plain.reason, PLAN_TARGET_REASON_RE);
  assert.match(decided.reason, PLAN_TARGET_REASON_RE);
});

test('a decision block mentioned only in the title does not trigger the hint', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit src/phantom.js (see HUMAN DESIGN DECISION notes)', promptContext: { rawText: 'Edit src/phantom.js.' } };
  const r = planTargetGuard(task, 'EDIT `src/phantom.js` to add the guard.', repo, ['src']);
  assert.equal(r.blocked, true);
  assert.match(r.reason, /^plan cites missing-file target\(s\): src\/phantom\.js/);
  assert.match(r.reason, /mark as a create target/);
  assert.doesNotMatch(r.reason, /-- a human decision exists on this task/);
});

test('a plan that explicitly proposes CREATING the target is not flagged', () => {
  const repo = tmpRepo();
  const task = { title: 'Create src/brand-new.js' };
  const planText = 'Create `src/brand-new.js` with the new helper.';
  const r = planTargetGuard(task, planText, repo, ['src']);
  assert.equal(r.blocked, false);
});

test('no declared targets -> not blocked (nothing to check)', () => {
  const repo = tmpRepo();
  const r = planTargetGuard({ title: 'Investigate the pipeline' }, 'Just some prose with no file mentions.', repo, ['src']);
  assert.equal(r.blocked, false);
});

test('missing repoRoot -> not blocked (advisory no-op)', () => {
  const task = { title: 'Edit src/phantom.js' };
  const r = planTargetGuard(task, 'EDIT `src/phantom.js`.', '', ['src']);
  assert.equal(r.blocked, false);
});

test('isDeclaredCreateTarget: true only when a creation verb precedes the mention closely', () => {
  assert.equal(isDeclaredCreateTarget('Create `src/new.js` now.', 'src/new.js'), true);
  assert.equal(isDeclaredCreateTarget('Add a new file at `src/new.js`.', 'src/new.js'), true);
  assert.equal(isDeclaredCreateTarget('Edit `src/new.js` carefully.', 'src/new.js'), false);
  assert.equal(isDeclaredCreateTarget('We created something earlier. Now edit `src/new.js`.', 'src/new.js'), false);
});

// Existence-acknowledgment signal (2026-09-18, pipeline hardening -- see
// plan-target-guard.js's own header for the 16-real-attempt incident this closes).
test('isDeclaredCreateTarget: true when the plan states the target does not exist yet, AFTER the mention (the real live phrasing)', () => {
  assert.equal(
    isDeclaredCreateTarget('`src/review-parity.test.js` does **not** exist yet (confirmed by the orientation report).', 'src/review-parity.test.js'),
    true,
  );
});

test('isDeclaredCreateTarget: true for "doesn\'t exist" contraction, and "not yet present/created" phrasing', () => {
  assert.equal(isDeclaredCreateTarget('`src/new.js` doesn\'t exist in the repo.', 'src/new.js'), true);
  assert.equal(isDeclaredCreateTarget('`src/new.js` is not yet present, so this task will add it.', 'src/new.js'), true);
  assert.equal(isDeclaredCreateTarget('`src/new.js` is not yet created.', 'src/new.js'), true);
});

test('isDeclaredCreateTarget: true when the existence-acknowledgment phrase precedes the mention', () => {
  assert.equal(isDeclaredCreateTarget('This file does not exist yet: `src/new.js`.', 'src/new.js'), true);
});

test('isDeclaredCreateTarget: an existence-acknowledgment phrase far away (outside the local window) does not blanket-exempt an unrelated mention', () => {
  const planText = `We confirmed src/other.js does not exist yet. ${'padding '.repeat(20)} Now EDIT \`src/new.js\` carefully.`;
  assert.equal(isDeclaredCreateTarget(planText, 'src/new.js'), false);
});

test('planTargetGuard end to end: the real "does not exist yet" phrasing is not blocked', () => {
  const repo = tmpRepo();
  const task = { title: 'Create src/review-parity.test.js' };
  const planText = '`src/review-parity.test.js` does **not** exist yet (confirmed by the orientation report). Write the parity tests there.';
  const r = planTargetGuard(task, planText, repo, ['src']);
  assert.equal(r.blocked, false);
});

test('does not import from the draft pipeline -- only adhoc-diff-sanity.js and fact-checker.js', () => {
  const src = fs.readFileSync(path.join(__dirname, 'plan-target-guard.js'), 'utf8');
  const requires = [...src.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]).filter((r) => r.startsWith('.'));
  assert.deepEqual(requires.sort(), ['./adhoc-diff-sanity.js', './fact-checker.js'].sort());
});

// --- stacked tasks: a target that exists only on the chain branch is real (2026-09-20, PF HUB0005-01) --------------------------------------------
test('existsAtRef rescues a plan target the working tree lacks but the stacked branch has', () => {
  const repo = tmpRepo();
  const task = { title: 'Add latLngToPx to src/lib/tileGrid.ts' };
  const planText = 'Modify `src/lib/tileGrid.ts` to export latLngToPx.';
  assert.equal(planTargetGuard(task, planText, repo, ['src']).blocked, true, 'without a ref the file reads as fabricated');
  const seen = [];
  const r = planTargetGuard(task, planText, repo, ['src'], (p) => { seen.push(p); return p === 'src/lib/tileGrid.ts'; });
  assert.equal(r.blocked, false);
  assert.deepEqual(seen, ['src/lib/tileGrid.ts']);
});

test('existsAtRef only rescues: false, a throw, or a non-function leaves a fabricated target blocked', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit src/phantom.js to add a guard' };
  const planText = 'EDIT `src/phantom.js` to add the guard.';
  for (const cb of [() => false, () => { throw new Error('git gone'); }, 'nope', () => 'truthy-but-not-true']) {
    const r = planTargetGuard(task, planText, repo, ['src'], cb);
    assert.equal(r.blocked, true);
    assert.deepEqual(r.missing, ['src/phantom.js']);
  }
});

test('existsAtRef is not consulted for a target that exists in the working tree', () => {
  const repo = tmpRepo();
  let called = 0;
  const r = planTargetGuard({ title: 'Edit src/real.js' }, 'Edit `src/real.js` to add a guard.', repo, ['src'], () => { called += 1; return false; });
  assert.equal(r.blocked, false);
  assert.equal(called, 0);
});

// 2026-10-08 (HUB0011-02 "Create test_or_columbia_value.py"): the task's own create verb and an "is absent" acknowledgement both declare a create target.
test('a task titled "Create <file>" makes that file a create target even when the plan only calls the full path "absent"', () => {
  const repo = tmpRepo();
  const task = { title: 'HUB0011 · 2/2 · Create test_or_columbia_value.py', promptContext: { rawText: 'Create or extend enrichers/test_or_columbia_value.py with a test that mocks the Playwright instance.' } };
  const plan = 'A grep for the name returned zero hits, confirming `enrichers/test_or_columbia_value.py` is absent. This step writes the test.';
  assert.equal(planTargetGuard(task, plan, repo, ['src']).blocked, false);
  assert.equal(isDeclaredCreateTarget(plan, 'test_or_columbia_value.py', task.title), true);
});

test('the TASK\'s own "Create <file>" exempts the target even when the plan says nothing about creating or absence (isolates the task-level signal)', () => {
  const repo = tmpRepo();
  const task = { title: 'HUB0011 · 2/2 · Create brand_new_check.test.js', promptContext: { rawText: 'Write the first test.' } };
  const plan = 'Add the tests to `brand_new_check.test.js` covering the reset path.';
  assert.equal(isDeclaredCreateTarget(plan, 'brand_new_check.test.js'), false, 'the plan alone gives no signal');
  assert.equal(isDeclaredCreateTarget(plan, 'brand_new_check.test.js', task.title), true, 'the task title does');
  assert.equal(planTargetGuard(task, plan, repo, ['src']).blocked, false);
  assert.equal(planTargetGuard({ title: 'Update brand_new_check.test.js' }, plan, repo, ['src']).blocked, true, 'without the create verb it is a missing target');
});

test('"is absent", "not present", "not found" and "no such file" next to the path are existence acknowledgements', () => {
  for (const phrase of ['`new.js` is absent', '`new.js` is not present', '`new.js` is not found', '`new.js`: no such file', 'the file `new.js` was absent']) {
    assert.equal(isDeclaredCreateTarget(`Note: ${phrase} in the tree.`, 'new.js'), true, phrase);
  }
  assert.equal(isDeclaredCreateTarget('The helper in `new.js` is present and used widely.', 'new.js'), false);
});

test('a fabricated path with no create signal anywhere is STILL blocked, and a create verb about a different file does not exempt it', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit src/invented.js to add a guard', promptContext: { rawText: 'Create a summary of the problem first, then edit src/invented.js.' } };
  const r = planTargetGuard(task, 'Edit `src/invented.js` to add a guard.', repo, ['src']);
  assert.equal(r.blocked, true);
  assert.deepEqual(r.missing, ['src/invented.js']);
  const far = { title: 'Create the docs/overview.md page and then, once a long and detailed description of everything that happens on that page has been written out in full, fix src/invented.js' };
  assert.equal(isDeclaredCreateTarget('Edit `src/invented.js`.', 'src/invented.js', far.title), false, 'the create verb is about another file, > 80 chars away');
});

test('a runtime file named by its home path is not a missing repo target', () => {
  const repo = tmpRepo();
  const task = { title: 'Stop the drain tests overwriting dispatch-queue.json', promptContext: { rawText: 'The overseer writes ~/.local/state/agent-manager/dispatch-queue.json at runtime.' } };
  const r = guardOutcome(task, 'Stop the tests writing `dispatch-queue.json` on every run.', repo, ['src']);
  assert.equal(r.blocked, false);
  assert.equal(r.revise, undefined);
});

test('a missing target with no runtime-path mention is still blocked', () => {
  const repo = tmpRepo();
  const r = planTargetGuard({ title: 'Update src/missing-thing.js' }, 'Update `src/missing-thing.js` to add a guard.', repo, ['src']);
  assert.equal(r.blocked, true);
  assert.deepEqual(r.missing, ['src/missing-thing.js']);
});

test('a repo path the text also names is still checked when a runtime copy shares its basename', () => {
  const repo = tmpRepo();
  const task = { title: 'Update src/x.json', promptContext: { rawText: 'A runtime copy lives at ~/.local/state/agent-manager/x.json.' } };
  const r = planTargetGuard(task, 'Update `src/x.json` to add the field.', repo, ['src']);
  assert.equal(r.blocked, true);
  assert.deepEqual(r.missing, ['src/x.json']);
});

test('planTargetGuard no longer blocks a title that is a call expression (res.json())', () => {
  const repo = tmpRepo();
  const task = { title: '`res.json()` on a non-JSON 200 response throws inside the try', promptContext: { rawText: 'In `real.js` line 3 the body may be HTML.' } };
  assert.equal(planTargetGuard(task, 'Edit `src/real.js` to wrap `await res.json()` in a try.', repo, ['src']).blocked, false);
});

// --- 2026-10-15: design-doc tasks ("write ONE file, Docs/x.md") were blocked because only the FIRST mention of the target was examined ---------------------------

test('isDeclaredCreateTarget: any mention can carry the create signal, not just the first', () => {
  const plan = 'The orient report lists `Docs/x.md` among the cited paths. The plan names exactly one file to create -- `Docs/x.md` -- and nothing more.';
  assert.equal(isDeclaredCreateTarget(plan, 'Docs/x.md'), true, 'only the SECOND mention follows a create verb');
});

test('isDeclaredCreateTarget: the real tuning-loops shape -- first mention follows "write ONE file," -- is a create target', () => {
  const plan = 'The SCOPE RULE is explicit: "write ONE file, `Docs/x.md`, and change nothing else." Draft it in six sections.';
  assert.equal(isDeclaredCreateTarget(plan, 'Docs/x.md'), true);
});

test('the TASK text "write ONE file, <path>" alone exempts the target, with a plan that never says create', () => {
  const repo = tmpRepo();
  const task = { title: 'Design doc', promptContext: { rawText: 'SCOPE RULE: one task. TASK: write ONE file, Docs/x.md, and change nothing else.' } };
  const plan = 'Draft `Docs/x.md` with six sections.';
  assert.equal(isDeclaredCreateTarget(plan, 'Docs/x.md'), false, 'the plan alone gives no signal');
  assert.equal(isDeclaredCreateTarget(plan, 'Docs/x.md', `${task.title}\n${task.promptContext.rawText}`), true, 'the task text carries the signal');
  assert.equal(planTargetGuard(task, plan, repo, ['src']).blocked, false);
});

test('a bare "write to <path>" is NOT a create signal: a fabricated edit target is still blocked', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit src/phantom.js', promptContext: { rawText: 'Write to src/phantom.js the new guard.' } };
  const r = planTargetGuard(task, 'We will write to `src/phantom.js` the new guard.', repo, ['src']);
  assert.equal(r.blocked, true);
  assert.deepEqual(r.missing, ['src/phantom.js']);
});

test('a create verb more than 80 chars before a later mention does not exempt that mention', () => {
  const plan = `Create the notes first. ${'padding '.repeat(20)} Then edit \`src/new.js\` carefully, and again \`src/new.js\`.`;
  assert.equal(isDeclaredCreateTarget(plan, 'src/new.js'), false);
});

// --- 2026-11-01: a create verb DIRECTLY before the path counts at every mention of the task text (questforge HUB0029-08) ----------------------------------------

const LIVE_TITLE = 'Docs: how a host app embeds the service (Docs/SERVICE.md) and the backlog line';
const LIVE_BODY = 'PIECE: document the service for host apps. WHAT: create Docs/SERVICE.md, edit Docs/BACKLOG.md, and add assertions to test/design.test.js ONLY.';
const THIN_PLAN = 'Write the doc, add a backlog line and two tests.';

test('the live case: a title that mentions the path first does not hide "WHAT: create <path>" later in the body', () => {
  const repo = tmpRepo();
  fs.mkdirSync(path.join(repo, 'Docs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'Docs', 'BACKLOG.md'), '# backlog\n');
  const task = { title: LIVE_TITLE, promptContext: { rawText: LIVE_BODY } };
  const r = planTargetGuard(task, `${THIN_PLAN} Docs/SERVICE.md, Docs/BACKLOG.md and test/design.test.js are involved.`, repo, ['Docs', 'src']);
  assert.ok(!(r.missing || []).includes('Docs/SERVICE.md'), `Docs/SERVICE.md is a create target: ${JSON.stringify(r)}`);
});

test('isDeclaredCreateTarget: the live title and body make the path a create target with a plan that never says create', () => {
  assert.equal(isDeclaredCreateTarget(THIN_PLAN, 'Docs/SERVICE.md', `${LIVE_TITLE}\n${LIVE_BODY}`), true);
});

test('the same path named only in the title with no create verb stays a missing edit target', () => {
  assert.equal(isDeclaredCreateTarget(THIN_PLAN, 'Docs/SERVICE.md', LIVE_TITLE), false);
});

test('"create X, edit Y": at a LATER mention Y is not exempted by the create verb before X (the direct rule needs the verb against the path)', () => {
  const text = 'Mentions Docs/OLD.md up front. WHAT: create Docs/NEW.md, edit Docs/OLD.md, and add tests.';
  assert.equal(isDeclaredCreateTarget(THIN_PLAN, 'Docs/NEW.md', text), true);
  assert.equal(isDeclaredCreateTarget(THIN_PLAN, 'Docs/OLD.md', text), false);
});

test('"create the new file <path>", "creates <path>" and a backticked path are create targets at a later mention', () => {
  for (const body of ['Intro mentions src/z.js (see below). Then: create the new file src/z.js now.', 'Intro mentions src/z.js. The piece creates `src/z.js`.', 'See src/z.js. creating src/z.js']) {
    assert.equal(isDeclaredCreateTarget(THIN_PLAN, 'src/z.js', body), true, body);
  }
});

test('a create verb about something else earlier on the line does not exempt a later edit target', () => {
  const body = 'Mentions src/invented.js up front. Create a summary of the problem first, then edit src/invented.js.';
  assert.equal(isDeclaredCreateTarget(THIN_PLAN, 'src/invented.js', body), false);
});

test('a path that exists is never blocked and the stacked-branch rescue still works', () => {
  const repo = tmpRepo();
  const task = { title: LIVE_TITLE, promptContext: { rawText: LIVE_BODY } };
  assert.equal(planTargetGuard({ title: 'Edit src/real.js' }, 'Edit `src/real.js`.', repo, ['src']).blocked, false);
  const missing = planTargetGuard({ title: 'Edit src/only-on-branch.js please' }, 'Edit `src/only-on-branch.js`.', repo, ['src'], (p) => p === 'src/only-on-branch.js');
  assert.equal(missing.blocked, false);
  assert.equal(isDeclaredCreateTarget('x', 'Docs/SERVICE.md', `${task.title}\n${task.promptContext.rawText}`), true);
});


// 2026-11-02 (stalled-task loop: HUB0259-01 "Add src/tool-loop-guard.test.js with tests", HUB0273-01 "src/chat-tool-gate.test.js once it exists").
test('"Add <path> with tests" in the task text makes a missing test file a create target, end to end through planTargetGuard', () => {
  const repo = tmpRepo();
  const task = {
    title: 'HUB0259 · 1/2 · Create src/tool-loop-guard.js module with tests',
    promptContext: { rawText: 'Add src/tool-loop-guard.test.js with tests for every layer, polling detection, escalation, and option overrides.' },
  };
  const plan = '1. Write the module.\n2. Edit `src/tool-loop-guard.test.js` with the cases.';
  assert.equal(planTargetGuard(task, plan, repo, ['src']).blocked, false);
  assert.equal(isDeclaredCreateTarget(plan, 'src/tool-loop-guard.test.js', task.promptContext.rawText), true);
});

test('"Add a summary ..., then edit <path>" does not exempt a fabricated edit target', () => {
  const body = 'Add a summary of the problem first, then edit src/invented.js.';
  assert.equal(isDeclaredCreateTarget(THIN_PLAN, 'src/invented.js', body), false);
});

test('"<path> once it exists" after the path in the task text declares a create target; the phrase elsewhere does not', () => {
  const body = 'Run this piece\'s test file and then src/local-tool-client.test.js (and src/chat-tool-gate.test.js once it exists), report the pass counts.';
  assert.equal(isDeclaredCreateTarget('x', 'src/chat-tool-gate.test.js', body), true);
  assert.equal(isDeclaredCreateTarget('x', 'src/local-tool-client.test.js', body), false, 'a different path in the same sentence is not exempted');
  assert.equal(isDeclaredCreateTarget('x', 'src/invented.js', 'Edit src/invented.js now. Much later the helper is added once it exists elsewhere.'), false);
});

test('plan text "<path> ... once it exists" counts as the existence acknowledgement', () => {
  assert.equal(isDeclaredCreateTarget('Also run `src/new.test.js` once it exists.', 'src/new.test.js'), true);
  assert.equal(isDeclaredCreateTarget('Run it once it is created: `src/new.test.js`.', 'src/new.test.js'), true);
});

// --- 2026-11-08: explicit type field support (create vs modify targets) ----------------------------------------

test('plan with explicit type: create for nonexistent file passes validation', () => {
  const repo = tmpRepo();
  const task = { title: 'Create src/new-module.js' };
  const planText = 'Create the new module: {type: "create", path: "src/new-module.js"} with the helper function.';
  const r = planTargetGuard(task, planText, repo, ['src']);
  assert.equal(r.blocked, false, 'create target should not be blocked');
});

test('plan with explicit type: modify for nonexistent file fails with path in message', () => {
  const repo = tmpRepo();
  const task = { title: 'Modify src/nonexistent.js' };
  const planText = 'Edit the file: {type: "modify", path: "src/nonexistent.js"} to add the guard.';
  const r = planTargetGuard(task, planText, repo, ['src']);
  assert.equal(r.blocked, true, 'modify target for nonexistent file should be blocked');
  assert.ok(r.reason.includes('src/nonexistent.js'), 'reason should include the path');
  assert.ok(r.reason.includes('mark as a create target'), 'reason should suggest create target');
});

test('mixed plan with existing modify and nonexistent create targets passes', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit existing and create new file' };
  const planText = 'Edit `src/real.js` and create: {type: "create", path: "src/new-module.js"} with the helper.';
  const r = planTargetGuard(task, planText, repo, ['src']);
  assert.equal(r.blocked, false, 'mixed plan should not be blocked');
});

test('planTargetGuard returns targetSummary with create and modify arrays', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit existing and create new file' };
  const planText = 'Edit `src/real.js` and create: {type: "create", path: "src/new-module.js"} with the helper.';
  const r = planTargetGuard(task, planText, repo, ['src']);
  assert.equal(r.blocked, false);
  assert.ok(r.targetSummary, 'should have targetSummary');
  assert.ok(Array.isArray(r.targetSummary.create), 'create should be an array');
  assert.ok(Array.isArray(r.targetSummary.modify), 'modify should be an array');
  assert.ok(r.targetSummary.create.includes('src/new-module.js'), 'create should include the new file');
  assert.ok(r.targetSummary.modify.includes('src/real.js'), 'modify should include the existing file');
});

test('blocked plan gives actionable feedback with retry hint', () => {
  const repo = tmpRepo();
  const task = { title: 'Modify src/nonexistent.js' };
  const planText = 'Edit `src/nonexistent.js` to add the guard.';
  const r = planTargetGuard(task, planText, repo, ['src']);
  assert.equal(r.blocked, true);
  assert.ok(r.reason.includes('mark as a create target'), 'should suggest create target');
  assert.ok(r.reason.includes('src/nonexistent.js'), 'should include the path');
  assert.ok(r.reason.includes('or correct the path'), 'should suggest correcting the path');
});

test('explicit type field overrides heuristic create detection', () => {
  const repo = tmpRepo();
  const task = { title: 'Edit src/existing.js' };
  // Even though "create" verb is present, explicit type: modify should be respected
  const planText = 'Create the file {type: "modify", path: "src/existing.js"} with the new guard.';
  const r = planTargetGuard(task, planText, repo, ['src']);
  // src/existing.js exists in tmpRepo, so this should pass
  assert.equal(r.blocked, false);
});

test('prose form with type: create also works', () => {
  const repo = tmpRepo();
  const task = { title: 'Create src/prose-module.js' };
  const planText = 'Create the new file with type: create for src/prose-module.js and add the helper.';
  const r = planTargetGuard(task, planText, repo, ['src']);
  assert.equal(r.blocked, false, 'prose form should also work');
});

// --- 2026-11-09: Files-line + create-title signal (pf-lessons hub pieces) -----------------------------------------------

test('isDeclaredCreateTarget: reproduced case -- title has create verb, Files: line lists path -- returns true', () => {
  const result = isDeclaredCreateTarget(
    'Edit content/chapter-1/c1-u07/01-read.md to add the text',
    'content/chapter-1/c1-u07/01-read.md',
    'HUB0005 · 1/4 · Create unit c1-u07 01-read.md on what a deal is\nFiles: content/chapter-1/c1-u07/01-read.md',
  );
  assert.equal(result, true, 'the reproduced case should return true');
});

test('isDeclaredCreateTarget: same task text but path NOT in Files line returns false', () => {
  const result = isDeclaredCreateTarget(
    'Edit content/chapter-1/c1-u07/01-read.md to add the text',
    'content/chapter-1/c1-u07/01-read.md',
    'HUB0005 · 1/4 · Create unit c1-u07 01-read.md on what a deal is\nFiles: content/chapter-1/c1-u07/02-other.md',
  );
  assert.equal(result, false, 'path not in Files line should return false');
});

test('isDeclaredCreateTarget: title with no create verb (e.g. "Fix the parser") with path in Files returns false', () => {
  const result = isDeclaredCreateTarget(
    'Edit content/chapter-1/c1-u07/01-read.md to add the text',
    'content/chapter-1/c1-u07/01-read.md',
    'HUB0005 · 1/4 · Fix the parser for deal analysis\nFiles: content/chapter-1/c1-u07/01-read.md',
  );
  assert.equal(result, false, 'no create verb in title should return false');
});

test('isDeclaredCreateTarget: existing-file case is unaffected (returns false because guard does not reach this check for existing files)', () => {
  // This test verifies that the new check does not affect the existing behavior for files that DO exist.
  // The guard only reaches the isDeclaredCreateTarget check for missing files, so this is a no-op for existing files.
  // We test the function directly to confirm the logic is sound.
  const result = isDeclaredCreateTarget(
    'Edit content/chapter-1/c1-u07/01-read.md to add the text',
    'content/chapter-1/c1-u07/01-read.md',
    'HUB0005 · 1/4 · Create unit c1-u07 01-read.md on what a deal is\nFiles: content/chapter-1/c1-u07/01-read.md',
  );
  // The function returns true because the conditions are met, but in the actual guard flow,
  // this path would not be checked because the file exists. This test confirms the function
  // logic is correct in isolation.
  assert.equal(result, true, 'the function logic should work correctly in isolation');
});


// 2026-12-04: URL routes are not file targets.
test('a plan naming GET /failures.json (a URL route) is not blocked as a missing file', () => {
  const repo = tmpRepo();
  const r = planTargetGuard({ title: 'Render the page; JSON stays at GET /failures.json' }, 'Add a route so GET `/failures.json` returns the JSON body.', repo, ['src']);
  assert.equal(r.blocked, false);
  assert.equal(r.revise, undefined);
});

test('a plan naming POST /api/task/<id>/archive is not blocked as a missing file', () => {
  const repo = tmpRepo();
  const r = planTargetGuard({ title: 'Archive through the dashboard' }, 'Call POST `/api/task/blocked/abc/archive` with the reason.', repo, ['src']);
  assert.equal(r.blocked, false);
});

test('isUrlRoute: single-segment and method-led routes are routes; a deep absolute path without a method is not', () => {
  const { isUrlRoute } = require('./plan-target-guard.js');
  assert.equal(isUrlRoute('/failures.json', ''), true);
  assert.equal(isUrlRoute('/api/x/y', 'then GET /api/x/y'), true);
  assert.equal(isUrlRoute('/media/repo/src/a.js', 'edit /media/repo/src/a.js'), false);
  assert.equal(isUrlRoute('src/a.js', 'GET src/a.js'), false);
});

// 2026-12-10 (HUB1194): read-only data path exemption.
test('isReadOnlyDataPath: plan read verb exempts a missing target', () => {
  const { isReadOnlyDataPath } = require('./plan-target-guard.js');
  assert.equal(
    isReadOnlyDataPath('features/<slug>/prior-art.md', 'Parse features/<slug>/prior-art.md to summarize.', 'Grill reads prior-art.md.'),
    true,
  );
});

test('isReadOnlyDataPath: task CONTRACT marker + placeholder exempts a missing target', () => {
  const { isReadOnlyDataPath } = require('./plan-target-guard.js');
  assert.equal(
    isReadOnlyDataPath('features/<slug>/prior-art.md', 'Summarize features/<slug>/prior-art.md.', 'CONTRACT: Grill writes features/<slug>/prior-art.md.'),
    true,
  );
});

test('isReadOnlyDataPath: edit verb in plan does NOT exempt', () => {
  const { isReadOnlyDataPath } = require('./plan-target-guard.js');
  assert.equal(
    isReadOnlyDataPath('features/<slug>/prior-art.md', 'Edit features/<slug>/prior-art.md.', ''),
    false,
  );
});

test('isReadOnlyDataPath: read+edit in plan does NOT exempt', () => {
  const { isReadOnlyDataPath } = require('./plan-target-guard.js');
  assert.equal(
    isReadOnlyDataPath('features/<slug>/prior-art.md', 'Parse features/<slug>/prior-art.md and edit features/<slug>/prior-art.md.', ''),
    false,
  );
});

test('isReadOnlyDataPath: no placeholder in path does NOT exempt via CONTRACT branch', () => {
  const { isReadOnlyDataPath } = require('./plan-target-guard.js');
  assert.equal(
    isReadOnlyDataPath('features/slug/prior-art.md', 'Summarize features/slug/prior-art.md.', 'CONTRACT: Grill writes features/slug/prior-art.md.'),
    false,
  );
});

test('planTargetGuard: read-only data path with plan read verb + task CONTRACT marker + placeholder -> not blocked', () => {
  const repo = tmpRepo();
  const r = planTargetGuard(
    { title: 'Summarize prior-art.md' },
    'Parse features/<slug>/prior-art.md to summarize the key points.',
    repo,
    ['src'],
  );
  // The task text below is the second arg to planTargetGuard, which is planText.
  // We need taskText to carry the CONTRACT marker. Use a task with promptContext.
  const r2 = planTargetGuard(
    { title: 'Summarize prior-art.md', promptContext: { rawText: 'CONTRACT: Grill writes features/<slug>/prior-art.md.' } },
    'Parse features/<slug>/prior-art.md to summarize the key points.',
    repo,
    ['src'],
  );
  assert.equal(r2.blocked, false);
  assert.equal(r2.revise, undefined);
});

test('planTargetGuard: edit target still blocked', () => {
  const repo = tmpRepo();
  const r = planTargetGuard({ title: 'Edit src/missing.js' }, 'Edit src/missing.js to add a guard.', repo, ['src']);
  assert.equal(r.blocked, true);
});

test('planTargetGuard: plan that both reads and edits same target still blocked', () => {
  const repo = tmpRepo();
  const r = planTargetGuard(
    { title: 'Edit prior-art.md' },
    'Parse features/<slug>/prior-art.md and edit features/<slug>/prior-art.md.',
    repo,
    ['src'],
  );
  assert.equal(r.blocked, true);
});

test('a product name and a bare data file name are no missing target; a path with a folder, a code file and a repo .json still are (2026-12-23)', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-target-names-'));
  fs.mkdirSync(path.join(repo, 'src')); fs.writeFileSync(path.join(repo, 'src', 'real.js'), '//\n');
  const guard = (name) => planTargetGuard({ title: 't', revisionCount: 1, promptContext: { rawText: '' } }, `Edit \`src/real.js\`. Edit \`${name}\` to change it.`, repo);
  for (const name of ['Node.js', 'branch-verdicts.json', 'dispatch-queue.json']) assert.equal(guard(name).blocked, false, name);
  for (const name of ['src/Missing.js', 'missing.js', 'node.js', 'src/branch-verdicts.json', 'package.json', 'build_graph.py']) assert.equal(guard(name).blocked, true, name);
});

test('a short name the plan path stage corrected to one file is not blocked as ambiguous; without that correction, or with a newer ambiguous one, it is', () => {
  const fsx = require('node:fs');
  const px = require('node:path');
  const { execFileSync } = require('node:child_process');
  const { planTargetGuard: guard } = require('./plan-target-guard.js');
  const root = fsx.mkdtempSync(px.join(require('node:os').tmpdir(), 'ptg-short-'));
  try {
    for (const d of ['src', 'bin']) { fsx.mkdirSync(px.join(root, d)); fsx.writeFileSync(px.join(root, d, 'nw-tick.js'), '1;\n'); }
    execFileSync('git', ['init', '-q'], { cwd: root }); execFileSync('git', ['add', '.'], { cwd: root });
    const plan = '# PLAN: pick order in nw-tick.js\n\n1. Edit `src/nw-tick.js`: add the state.\n2. Edit `nw-tick.js`: report the count.\n';
    const run = (rows) => guard({ id: 't', title: 'pick order in nw-tick.js', revisionCount: 1, promptContext: { rawText: 'x' }, planPathResolutions: rows }, plan, root);
    const fixed = { path: 'nw-tick.js', action: 'corrected', from: 'nw-tick.js', to: 'src/nw-tick.js' };
    const open = { path: 'nw-tick.js', action: 'ambiguous', candidates: ['bin/nw-tick.js', 'src/nw-tick.js'] };
    assert.equal(run([open, fixed]).blocked, false);
    assert.deepEqual(run([fixed]).targetSummary && run([fixed]).targetSummary.modify, run([fixed]).targetSummary && ['src/nw-tick.js']);
    assert.equal(run([]).blocked, true);
    assert.equal(run([fixed, open]).blocked, true);
    assert.match(run([{ ...fixed, to: 'src/gone.js' }]).reason, /nw-tick\.js => /);
    assert.equal(run([{ ...fixed, action: 'existing' }]).blocked, true);
  } finally { fsx.rmSync(root, { recursive: true, force: true }); }
});
