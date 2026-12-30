'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  runPrincipleReview,
  runPrincipleCheck,
  extractChangedFiles,
  parsePrinciplesFile,
  readPrinciples,
} = require('./review-principles.js');
const { isTestFile } = require('./plan-principles.js');

const SKILL = `---
name: principles
---
# Principles

## P-1 Triggers, not polls
Rule: Wake on events, not timers.
Why: Polling wastes cycles.
Plan question: What event wakes this?
Review check: no timers
Source: ADR-0024

## P-2: One source of truth
Rule: One module owns the data.
Why: Avoids drift.
Plan question: Where does this state live?
Review check: one owner
Source: ADR-0025

## P-4: Error paths
Rule: Handle every new error path.
Why: Silent failures are worse than crashes.
Plan question: What can fail and how is it handled?
Review check: handle errors
Source: ADR-0026

## P-5: State files
Rule: No new state files without approval.
Why: State is hard to migrate.
Plan question: What state does this create?
Review check: no state files
Source: ADR-0027

## P-9: Limits
Rule: No new limits without review.
Why: Limits change behavior.
Plan question: What limits does this impose?
Review check: no new limits
Source: ADR-0028

## P-12: Model calls
Rule: No direct model-server calls.
Why: Route through the provider.
Plan question: How does this call the model?
Review check: no direct calls
Source: ADR-0029
`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-principles-'));
const skillPath = path.join(dir, 'SKILL.md');
fs.writeFileSync(skillPath, SKILL);
process.env.AGENT_MANAGER_PRINCIPLES_PATH = skillPath;
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('extractChangedFiles: parses diff header', () => {
  const diff = 'diff --git a/src/foo.js b/src/foo.js\n+console.log("hello");\ndiff --git a/src/bar.js b/src/bar.js\n+console.log("world");';
  const files = extractChangedFiles(diff);
  assert.deepEqual(files, ['src/foo.js', 'src/bar.js']);
});

test('extractChangedFiles: empty diff returns empty array', () => {
  assert.deepEqual(extractChangedFiles(''), []);
});

test('runPrincipleCheck: P-1 fails on poll loop', () => {
  const check = runPrincipleCheck({ id: 'P-1', reviewCheck: 'no timers' }, 'while(true) { poll(); }', []);
  assert.equal(check.passed, false);
  assert.match(check.reason, /P-1/);
});

test('runPrincipleCheck: P-1 passes on clean code', () => {
  const check = runPrincipleCheck({ id: 'P-1', reviewCheck: 'no timers' }, 'console.log("hello");', []);
  assert.equal(check.passed, true);
});

test('runPrincipleCheck: P-4 fails on error path', () => {
  const check = runPrincipleCheck({ id: 'P-4', reviewCheck: 'handle errors' }, 'try { foo(); } catch(e) { /* ignored */ }', []);
  assert.equal(check.passed, false);
  assert.match(check.reason, /P-4/);
});

test('runPrincipleCheck: P-4 passes on clean code', () => {
  const check = runPrincipleCheck({ id: 'P-4', reviewCheck: 'handle errors' }, 'console.log("hello");', []);
  assert.equal(check.passed, true);
});

test('runPrincipleReview: returns findings for failed checks', () => {
  const task = { plan: { principles: [{ id: 'P-1' }] } };
  const result = runPrincipleReview({ task, repoRoot: dir, rawDiff: 'diff --git a/src/foo.js b/src/foo.js\n+setInterval();' });
  assert.equal(result.problem, null);
  assert.equal(result.isDraft, false);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].passed, false);
});

test('runPrincipleReview: returns empty findings for clean code', () => {
  const task = { plan: { principles: [{ id: 'P-1', answer: 'No poll' }] } };
  const result = runPrincipleReview({ task, repoRoot: dir, rawDiff: 'diff --git a/src/foo.js b/src/foo.js\n+console.log("hello");' });
  assert.equal(result.problem, null);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].passed, true);
});

test('runPrincipleReview: returns problem when no principles file', () => {
  const task = { plan: { principles: [{ id: 'P-1', answer: 'No poll' }] } };
  // Hermetic: an empty home folder and an env without the path override, so neither this machine's
  // ~/.claude/skills/principles nor any other copy can be found.
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'review-principles-home-'));
  try {
    const result = runPrincipleReview({ task, repoRoot: '/tmp/nonexistent', rawDiff: '', env: {}, homeDir: emptyHome });
    assert.match(result.problem, /no principles skill file/);
    assert.ok(result.problem.includes(path.join(emptyHome, '.claude', 'skills', 'principles', 'SKILL.md')), 'the home fallback path is among those tried');
  } finally {
    fs.rmSync(emptyHome, { recursive: true, force: true });
  }
});

test('runPrincipleReview: finds the skill in the home folder when no other copy exists', () => {
  const task = { plan: { principles: [{ id: 'P-1', answer: 'No poll' }] } };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'review-principles-home-'));
  try {
    fs.mkdirSync(path.join(home, '.claude', 'skills', 'principles'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'skills', 'principles', 'SKILL.md'), SKILL);
    const result = runPrincipleReview({ task, repoRoot: '/tmp/nonexistent', rawDiff: '', env: {}, homeDir: home });
    assert.equal(result.problem, null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('parsePrinciplesFile: parses review check field', () => {
  const parsed = parsePrinciplesFile(SKILL);
  assert.equal(parsed.principles.length, 6);
  const p1 = parsed.principles.find((p) => p.id === 'P-1');
  assert.equal(p1.reviewCheck, 'no timers');
});

test('readPrinciples: returns principles and path', () => {
  const loaded = readPrinciples({ repoRoot: dir });
  assert.equal(loaded.problem, undefined);
  assert.equal(loaded.principles.length, 6);
  assert.equal(loaded.path, skillPath);
});

// P-2 with the shared test-file rule: a new test file is not a new module; a new source file still is.
const newFile = (name) => `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+x = 1`;
const p2Checked = (name) => runPrincipleReview({ task: cite(), repoRoot: dir, rawDiff: newFile(name) }).checked.includes('P-2');

test('P-2: a new python test file (test_*.py or *_test.py) is not a new module', () => {
  assert.equal(p2Checked('server/core/test_x.py'), false);
  assert.equal(p2Checked('pkg/x_test.py'), false);
});

test('P-2: a new python source file with no reason is refused with a P-2 message', () => {
  const r = runPrincipleReview({ task: cite(), repoRoot: dir, rawDiff: newFile('server/core/x.py') });
  const f = r.findings.find((x) => x.principle === 'P-2');
  assert.ok(f);
  assert.equal(f.passed, false);
  assert.match(f.reason, /^P-2 /);
});

test('isTestFile: testing.py and contest_x.py are not tests', () => {
  assert.equal(isTestFile('server/core/testing.py'), false);
  assert.equal(isTestFile('contest_x.py'), false);
});

test('shared rule: isTestFile agrees with the review P-2 result for each path', () => {
  const paths = ['foo.test.js', 'tests/a.js', 'test_x.py', 'x_test.py', 'testing.py', 'contest_x.py', 'server/core/x.py'];
  for (const p of paths) {
    assert.equal(isTestFile(p), !p2Checked(p), `isTestFile and the P-2 check disagree on ${p}`);
  }
});

// Fixture diffs for the touched-but-uncited rule. Built from parts so this file does not itself read as a poll loop.
const POLL = 'diff --git a/src/foo.js b/src/foo.js\n+' + 'set' + 'Interval(() => tick(), 5000);';
const CLEAN = 'diff --git a/src/foo.js b/src/foo.js\n+const x = 1;';
const cite = (...ids) => ({ plan: { principles: ids.map((id) => ({ id, answer: '' })) } });

test('runPrincipleReview: a poll loop with a plan citing nothing fails P-1 and says the plan did not cite it', () => {
  const r = runPrincipleReview({ task: cite(), repoRoot: dir, rawDiff: POLL });
  const f = r.findings.find((x) => x.principle === 'P-1');
  assert.equal(f.passed, false);
  assert.equal(f.cited, false);
  assert.match(f.reason, /^P-1 /);
  assert.match(f.reason, /plan did not cite P-1/);
});

test('runPrincipleReview: a clean diff with no citations passes and checks nothing', () => {
  const r = runPrincipleReview({ task: cite(), repoRoot: dir, rawDiff: CLEAN });
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.checked, []);
});

test('runPrincipleReview: a principle both cited and touched is listed once, as cited', () => {
  const r = runPrincipleReview({ task: cite('P-1', 'P-1'), repoRoot: dir, rawDiff: POLL });
  assert.deepEqual(r.checked, ['P-1']);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].cited, true);
  assert.doesNotMatch(r.findings[0].reason, /did not cite/);
});

test('runPrincipleReview: cited-and-clean plus touched-uncited are both listed, cited first', () => {
  const r = runPrincipleReview({ task: cite('P-9'), repoRoot: dir, rawDiff: POLL });
  assert.deepEqual(r.checked, ['P-9', 'P-1']);
  assert.equal(r.findings[0].passed, true);
  assert.equal(r.findings[1].passed, false);
});

test('runPrincipleReview: only added lines outside test files count as touching a principle', () => {
  const removed = 'diff --git a/src/foo.js b/src/foo.js\n-' + 'set' + 'Interval(tick, 5);\n context';
  assert.deepEqual(runPrincipleReview({ task: cite(), repoRoot: dir, rawDiff: removed }).checked, []);
  const inTest = 'diff --git a/src/foo.test.js b/src/foo.test.js\n+' + 'set' + 'Interval(tick, 5);';
  assert.deepEqual(runPrincipleReview({ task: cite(), repoRoot: dir, rawDiff: inTest }).checked, []);
});

test('runPrincipleReview: a touched principle missing from the principles file is not checked', () => {
  const only = fs.mkdtempSync(path.join(os.tmpdir(), 'review-principles-only-'));
  const f = path.join(only, 'SKILL.md');
  fs.writeFileSync(f, SKILL.replace(/## P-1 [\s\S]*?(?=## P-2)/, ''));
  const r = runPrincipleReview({ task: cite(), repoRoot: only, rawDiff: POLL, env: { AGENT_MANAGER_PRINCIPLES_PATH: f }, homeDir: only });
  fs.rmSync(only, { recursive: true, force: true });
  assert.deepEqual(r.checked, []);
});

test('runPrincipleReview: editing an existing json or lock file does not touch P-5, creating a ledger file does', () => {
  const edit = 'diff --git a/package-lock.json b/package-lock.json\n+  "x": 1';
  assert.deepEqual(runPrincipleReview({ task: cite(), repoRoot: dir, rawDiff: edit }).checked, []);
  const create = 'diff --git a/src/run-ledger.json b/src/run-ledger.json\nnew file mode 100644\n+{}';
  const r = runPrincipleReview({ task: cite(), repoRoot: dir, rawDiff: create });
  assert.deepEqual(r.checked, ['P-5']);
  assert.match(r.findings[0].reason, /plan did not cite P-5/);
});

// ---- 2026-12-12 detector fixes (owner: "Yes, fix the detector immediately."). Fixtures are built from parts so this file does not itself add an error path or a poll loop.
const T = 'tr' + 'y';
const C = 'cat' + 'ch';
const fileDiff = (name, body, created) => `diff --git a/${name} b/${name}\n${created ? 'new file mode 100644\n' : ''}--- a/${name}\n+++ b/${name}\n@@ -1,3 +1,8 @@\n` + body.split('\n').map((l) => '+' + l).join('\n') + '\n';
const ctxDiff = (name, lines) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1,9 +1,9 @@\n` + lines.join('\n') + '\n';
const p4 = (diff, principles = []) => runPrincipleReview({ task: { plan: { principles } }, repoRoot: dir, rawDiff: diff }).findings.find((f) => f.principle === 'P-4');
const FIX = path.join(__dirname, '..', 'tests', 'fixtures', 'principle-review', 'ff5-drafting-model.diff');

test('P-4: a catch with a response inside an app route passes', () => {
  const bodies = [
    'return { ok: false, reason: e.message };',
    'throw e;',
    'console.error(e); return { error: e.message };',
    'res.status(500).send(e.message);',
  ];
  for (const b of bodies) {
    const d = fileDiff('src/foo.js', `app.get('/x', (req, res) => {\n${T} {\n  work();\n} ${C} (e) {\n  ${b}\n}`);
    assert.equal(p4(d), undefined, `should not touch P-4: ${b}`);
  }
});

test('P-4: a catch that only logs, only has a comment, is empty, or returns nothing still fails and says the plan did not cite P-4', () => {
  const bodies = ['', '/* closing a failed open */', 'console.warn(e.message);', 'console.log("x", e);', '// ignore', 'return;', 'void e;'];
  for (const b of bodies) {
    const d = fileDiff('src/foo.js', `${T} {\n  work();\n} ${C} (e) {\n  ${b}\n}`);
    const f = p4(d);
    assert.ok(f, `should touch P-4: ${JSON.stringify(b)}`);
    assert.equal(f.passed, false);
    assert.match(f.reason, /plan did not cite P-4/);
  }
  assert.ok(p4(fileDiff('src/foo.js', `${T} { work(); } ${C} {}`)));
  assert.ok(p4(fileDiff('src/foo.js', `${T} { work(); } ${C} { /* x */ }`)));
  assert.ok(p4(fileDiff('src/foo.js', 'p.' + C + '(() => {});')));
  assert.ok(p4(fileDiff('src/foo.js', 'p.' + C + '(console.error);')));
  const handler = p4(fileDiff('src/foo.js', 'p.' + C + '((e) => record(e));'));
  assert.equal(handler.passed, false);
  assert.match(handler.reason, /no response/);
});

test('P-4: a catch body that spans unchanged context lines is judged on the whole body', () => {
  const d = ctxDiff('src/foo.js', [' function f() {', ` ${T} {`, '   work();', `+  } ${C} (e) {`, '+     return task.error;', '   }', ' }']);
  const f = p4(d);
  assert.equal(f.passed, false);
  assert.match(f.reason, /no route/);
});

test('P-4: an existing catch (context or removed line) and a catch in a test file do not touch P-4', () => {
  const ctx = ctxDiff('src/foo.js', [` ${T} { a(); } ${C} {}`, '+const x = 1;']);
  assert.equal(p4(ctx), undefined);
  assert.equal(p4(`diff --git a/src/foo.js b/src/foo.js\n@@ -1 +1 @@\n-${T} { a(); } ${C} {}\n+const x = 1;`), undefined);
  assert.equal(p4(fileDiff('src/foo.test.js', `${T} { a(); } ${C} {}`)), undefined);
});

test('P-4: a comment that mentions a catch is not an error path', () => {
  assert.equal(p4(fileDiff('src/foo.js', `// handled by ${T} { a(); } ${C} {} below\n/* .${C}(() => {}) */\n * ${C} (e) {}`)), undefined);
});

test('P-4: cited with a plan answer passes and records the answer as the response; cited without one still runs the detector', () => {
  const d = fileDiff('src/foo.js', `${T} { a(); } ${C} {}`);
  const answer = 'catch blocks return a reason shown on the page';
  const ok = p4(d, [{ id: 'P-4', answer }]);
  assert.equal(ok.passed, true);
  assert.equal(ok.cited, true);
  assert.equal(ok.response, answer);
  for (const principles of [[{ id: 'P-4', answer: '   ' }], [{ id: 'P-4' }]]) {
    const f = p4(d, principles);
    assert.equal(f.passed, false);
    assert.equal(f.cited, true);
    assert.match(f.reason, /^P-4 /);
  }
});

test('an answered P-4 does not excuse another principle on the same diff', () => {
  const both = fileDiff('src/foo.js', `${T} { a(); } ${C} {}\nset` + 'Interval(tick, 5);');
  const r = runPrincipleReview({ task: { plan: { principles: [{ id: 'P-4', answer: 'shown on the page' }] } }, repoRoot: dir, rawDiff: both });
  assert.deepEqual(r.findings.map((f) => [f.principle, f.passed]), [['P-4', true], ['P-1', false]]);
});

test('P-4: a malformed hunk header is quoted in the reason and never passes', () => {
  const d = 'diff --git a/src/foo.js b/src/foo.js\n--- a/src/foo.js\n+++ b/src/foo.js\n@@ bogus @@\n+x = 1;';
  const f = p4(d);
  assert.equal(f.passed, false);
  assert.match(f.reason, /unparseable hunk header/);
});

test('runPrincipleCheck: P-4 names only the missing route when the response is present', () => {
  const d = 'diff --git a/src/handler.js b/src/handler.js\n--- a/src/handler.js\n+++ b/src/handler.js\n@@ -0,0 +1,1 @@\n+try { run(); } catch (e) { return null; }';
  const r = runPrincipleCheck({ id: 'P-4', reviewCheck: 'handle errors' }, d, []);
  assert.equal(r.passed, false);
  assert.equal(r.reason, 'P-4 handle errors: no route at src/handler.js:1');
});

test('runPrincipleCheck: P-4 names only the missing response when the route is present', () => {
  const d = 'diff --git a/src/handler.js b/src/handler.js\n--- a/src/handler.js\n+++ b/src/handler.js\n@@ -0,0 +1,2 @@\n+app.get("/x", handler);\n+try { run(); } catch (e) { console.log(e); }';
  const r = runPrincipleCheck({ id: 'P-4', reviewCheck: 'handle errors' }, d, []);
  assert.equal(r.passed, false);
  assert.equal(r.reason, 'P-4 handle errors: no response at src/handler.js:2');
});

test('runPrincipleCheck: P-4 names both when neither a response nor a route is present', () => {
  const d = 'diff --git a/src/handler.js b/src/handler.js\n--- a/src/handler.js\n+++ b/src/handler.js\n@@ -0,0 +1,1 @@\n+try { run(); } catch (e) { console.log(e); }';
  const r = runPrincipleCheck({ id: 'P-4', reviewCheck: 'handle errors' }, d, []);
  assert.equal(r.passed, false);
  assert.equal(r.reason, 'P-4 handle errors: no response and no route at src/handler.js:1');
});

test('runPrincipleCheck: P-9 fails on a new numeric limit constant', () => {
  const check = runPrincipleCheck({ id: 'P-9', reviewCheck: 'no new limits' }, 'const MAX_RETRIES = 3;', []);
  assert.equal(check.passed, false);
  assert.match(check.reason, /P-9/);
});

test('runPrincipleCheck: P-9 fails on a limit constant whose value is a bare word', () => {
  const check = runPrincipleCheck({ id: 'P-9', reviewCheck: 'no new limits' }, 'const MAX_RETRIES = three;', []);
  assert.equal(check.passed, false);
  assert.match(check.reason, /P-9/);
});

test('runPrincipleCheck: P-9 fails on a setTimeout with a millisecond literal', () => {
  const check = runPrincipleCheck({ id: 'P-9', reviewCheck: 'no new limits' }, 'setTimeout(tick, 500ms);', []);
  assert.equal(check.passed, false);
  assert.match(check.reason, /P-9/);
});

test('runPrincipleCheck: P-9 passes on clean code and on a non-limit constant', () => {
  const p9 = { id: 'P-9', reviewCheck: 'no new limits' };
  assert.equal(runPrincipleCheck(p9, 'console.log("hello");', []).passed, true);
  assert.equal(runPrincipleCheck(p9, "const NAME = 'foo';", []).passed, true);
  assert.equal(runPrincipleCheck(p9, 'const count = 3;', []).passed, true);
});

test('P-9: a limit name assigned a quoted string with no digit passes; a number, call, digit string or next-line value is flagged', () => {
  const p9 = (body) => runPrincipleReview({ task: cite('P-9'), repoRoot: dir, rawDiff: fileDiff('src/foo.js', body) }).findings.find((x) => x.principle === 'P-9');
  assert.equal(p9("const TIMEOUT_FAILURE_KIND = 'timeout';").passed, true);
  for (const body of ['const MAX_X = 5;', 'const TIMEOUT_MS = Number(env.X);', "const LIMIT_X = '30s';", "const TIMEOUT_NEXT =\n  'kind';"]) {
    assert.equal(p9(body).passed, false, body);
  }
});

test('P-1: a new poll loop still fails; a removed or context poll line does not', () => {
  const f = runPrincipleReview({ task: cite(), repoRoot: dir, rawDiff: fileDiff('src/foo.js', 'wh' + 'ile (true) { await sle' + 'ep(5); }') }).findings.find((x) => x.principle === 'P-1');
  assert.equal(f && f.passed, false);
  const cited = runPrincipleReview({ task: cite('P-1'), repoRoot: dir, rawDiff: ctxDiff('src/foo.js', [' set' + 'Interval(tick, 5);', '+const x = 1;']) });
  assert.equal(cited.findings[0].passed, true);
});

test('P-5: editing package-lock.json or package.json passes; a new lock file passes; a new ledger or state data file fails', () => {
  const touches = (d) => runPrincipleReview({ task: cite(), repoRoot: dir, rawDiff: d }).checked.includes('P-5');
  assert.equal(touches(fileDiff('package-lock.json', '"x": 1')), false);
  assert.equal(touches(fileDiff('package-lock.json', '{}', true)), false);
  assert.equal(touches(fileDiff('yarn.lock', 'x', true)), false);
  assert.equal(touches(fileDiff('src/.run.lock', 'x', true)), false);
  assert.equal(touches(fileDiff('config/settings.json', '{}', true)), false);
  assert.equal(touches(fileDiff('src/lib/state-reader.js', 'x', true)), false);
  assert.equal(touches(fileDiff('data/queue-lock.json', '{}', true)), false);
  assert.equal(touches(fileDiff('test-fixtures/run-ledger.json', '{}', true)), false);
  assert.equal(touches(fileDiff('src/run-ledger.json', '{}', true)), true);
  assert.equal(touches(fileDiff('data/worker-state.jsonl', '{}', true)), true);
  assert.equal(touches(fileDiff('data/failures-cache.json', '{}', true)), true);
  const cited = runPrincipleReview({ task: { plan: { principles: [{ id: 'P-5', answer: 'shown on the Failures tab at 375 px' }] } }, repoRoot: dir, rawDiff: fileDiff('src/run-ledger.json', '{}', true) });
  assert.equal(cited.findings[0].passed, true);
});

test('P-2: a diff that creates a js, ts, py or sh module fails when uncited; editing one, creating Rust, docs, json or a test does not', () => {
  const touches = (d) => runPrincipleReview({ task: cite(), repoRoot: dir, rawDiff: d }).checked.includes('P-2');
  for (const n of ['src/new-thing.js', 'src/new-thing.ts', 'python/new_thing.py', 'scripts/new-thing.sh']) assert.equal(touches(fileDiff(n, 'x', true)), true, n);
  for (const n of ['src/new-thing.rs', 'Cargo.toml', 'docs/new.md', 'config/new.json', 'src/new-thing.test.js', 'tests/new_thing.py']) assert.equal(touches(fileDiff(n, 'x', true)), false, n);
  assert.equal(touches(fileDiff('src/old.js', 'x', false)), false);
  assert.equal(runPrincipleCheck({ id: 'P-2', reviewCheck: 'r' }, '', ['src/a.test.js', 'src/b.rs', 'README.md']).passed, true);
  assert.equal(runPrincipleCheck({ id: 'P-2', reviewCheck: 'r' }, '', ['src/a.js']).passed, false);
  const f = runPrincipleReview({ task: cite(), repoRoot: dir, rawDiff: fileDiff('src/new-thing.js', 'x', true) }).findings[0];
  assert.match(f.reason, /plan did not cite P-2/);
  const cited = runPrincipleReview({ task: { plan: { principles: [{ id: 'P-2', answer: 'node:sqlite reader beside failure-reader.js' }] } }, repoRoot: dir, rawDiff: fileDiff('src/new-thing.js', 'x', true) });
  assert.equal(cited.findings[0].passed, true);
});

test('real diff: the Failures-tab drafting-model patch (FF-5) passes with P-4 and P-2 cited, raises no P-5 and no P-1, and an uncited run names P-4 and P-2', () => {
  const diff = fs.readFileSync(FIX, 'utf8');
  const cited = runPrincipleReview({ task: { plan: { principles: [{ id: 'P-4', answer: 'catch blocks return a reason shown on the page' }, { id: 'P-2', answer: 'reads node:sqlite beside failure-reader.js' }] } }, repoRoot: dir, rawDiff: diff });
  assert.deepEqual(cited.findings.map((f) => [f.principle, f.passed]), [['P-4', true], ['P-2', true]]);
  const uncited = runPrincipleReview({ task: cite(), repoRoot: dir, rawDiff: diff });
  assert.deepEqual(uncited.checked.sort(), ['P-2', 'P-4']);
  assert.ok(uncited.findings.every((f) => /plan did not cite P-\d/.test(f.reason)));
});

test('real diff: the catches of the FF-5 patch that return or record a reason are responses (the two empty cleanup catches are the only P-4 hits)', () => {
  const diff = fs.readFileSync(FIX, 'utf8');
  const { unansweredCatchCount } = require('./review-principles.js');
  assert.equal(unansweredCatchCount(diff), 2);
});

test('a cited principle with an answer whose check passes anyway records no response', () => {
  const r = runPrincipleReview({ task: { plan: { principles: [{ id: 'P-4', answer: 'nothing can fail here' }] } }, repoRoot: dir, rawDiff: CLEAN });
  assert.equal(r.findings[0].passed, true);
  assert.equal(r.findings[0].response, undefined);
});

test('P-4: a malformed hunk header is a skipped record: its reason is quoted and it never passes', () => {
  const d = 'diff --git a/src/foo.js b/src/foo.js\n--- a/src/foo.js\n+++ b/src/foo.js\n@@ garbage @@\n+const x = 1;';
  const check = runPrincipleCheck({ id: 'P-4', reviewCheck: 'handle errors' }, d, []);
  assert.equal(check.passed, false);
  assert.match(check.reason, /unparseable hunk header/);
  assert.match(check.reason, /@@ garbage @@/);
});
