'use strict';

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
  const check = runPrincipleCheck({ id: 'P-4', reviewCheck: 'handle errors' }, 'try { foo(); } catch(e) { bar(); }', []);
  assert.equal(check.passed, false);
  assert.match(check.reason, /P-4/);
});

test('runPrincipleCheck: P-4 passes on clean code', () => {
  const check = runPrincipleCheck({ id: 'P-4', reviewCheck: 'handle errors' }, 'console.log("hello");', []);
  assert.equal(check.passed, true);
});

test('runPrincipleReview: returns findings for failed checks', () => {
  const task = { plan: { principles: [{ id: 'P-1', answer: 'No poll' }] } };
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

// Fixture diffs for the touched-but-uncited rule. Built from parts so this file does not itself read as a poll loop.
const POLL = 'diff --git a/src/foo.js b/src/foo.js\n+' + 'set' + 'Interval(() => tick(), 5000);';
const CLEAN = 'diff --git a/src/foo.js b/src/foo.js\n+const x = 1;';
const cite = (...ids) => ({ plan: { principles: ids.map((id) => ({ id, answer: 'a' })) } });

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
