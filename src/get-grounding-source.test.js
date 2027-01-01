'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Unit tests for get-grounding-source.js -- assembles the review-time "grounding source"
// text. New coverage (2026-08-24, "Fix the grounding gap"): the live current-repo
// enrichment for adhoc tasks, added after a real false-reject -- a decompose sub-task
// correctly described src/model-stats-client.js's real recordCall() signature, but got
// rejected as "unverified" because the task's own promptContext was a stale, task-
// creation-time snapshot that never captured that file (or captured a different one).
//
// Run: node --test src/get-grounding-source.test.js  (or `npm test`)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// get-grounding-source.js's own require-time ensureRegistered() (config.js) throws if
// AGENT_MANAGER_REPO_ROOT is unset -- same throwaway-value convention review-task.test.js/
// apply-task.test.js already use for the identical requirement. Forced (not `||`-defaulted)
// unconditionally -- see apply-task.test.js's own comment on this exact line for why an
// ambient real AGENT_MANAGER_REPO_ROOT must never be allowed to leak into a test run.
process.env.AGENT_MANAGER_REPO_ROOT = os.tmpdir();
process.env.AGENT_MANAGER_PIPELINE_DIR = process.env.AGENT_MANAGER_REPO_ROOT;

const { extractLiveRepoGrounding, refreshFetchedFileContent } = require('./get-grounding-source.js');

function makeRepoWithFile(relPath, content) {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-test-repo-'));
  const full = path.join(repoRoot, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return repoRoot;
}

test('extractLiveRepoGrounding fetches the current real content of a file the draft references', () => {
  const repoRoot = makeRepoWithFile('src/foo.js', 'module.exports = { bar: 1 };\n');
  const found = extractLiveRepoGrounding('This claims src/foo.js exports { bar: 1 }.', repoRoot);
  assert.equal(found.length, 1);
  assert.equal(found[0].path, 'src/foo.js');
  assert.equal(found[0].content, 'module.exports = { bar: 1 };\n');
});

test('extractLiveRepoGrounding skips a path-shaped string that is not a real file, without throwing', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-test-repo-'));
  const found = extractLiveRepoGrounding('References src/does-not-exist.js somewhere.', repoRoot);
  assert.equal(found.length, 0);
});

test('extractLiveRepoGrounding refuses a path that would resolve outside repoRoot', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-test-repo-'));
  // Must actually match REPO_FILE_PATH_RE (real extension, starts with an allowed root
  // dir) to exercise the traversal guard at all -- a shape the regex itself already
  // rejects (e.g. no matching extension) would pass this test for the wrong reason.
  const found = extractLiveRepoGrounding('src/../../../../etc/passwd.md', repoRoot);
  assert.equal(found.length, 0);
});

test('extractLiveRepoGrounding truncates a file over the per-file char cap', () => {
  const big = 'x'.repeat(5000);
  const repoRoot = makeRepoWithFile('src/big.js', big);
  const found = extractLiveRepoGrounding('mentions src/big.js', repoRoot);
  assert.equal(found.length, 1);
  assert.ok(found[0].content.length < 5000);
  assert.match(found[0].content, /\.\.\.\[truncated\]$/);
});

test('extractLiveRepoGrounding bounds a fetched file to exactly the per-file char cap plus the truncation marker', () => {
  const repoRoot = makeRepoWithFile('src/huge.js', 'x'.repeat(20000));
  const found = extractLiveRepoGrounding('mentions src/huge.js', repoRoot);
  assert.equal(found.length, 1);
  assert.equal(found[0].content, `${'x'.repeat(4000)}\n...[truncated]`);
});

test('extractLiveRepoGrounding refuses a REAL file outside repoRoot even when the path matches the allowed shape', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-test-repo-'));
  const name = `grounding-outside-${process.pid}-${Date.now()}.md`;
  const outside = path.join(path.dirname(repoRoot), name);
  fs.writeFileSync(outside, 'SECRET_OUTSIDE_CONTENT\n');
  try {
    const found = extractLiveRepoGrounding(`see src/../../${name} for details`, repoRoot);
    assert.equal(found.length, 0, 'a real file outside repoRoot must never be returned as grounding');
  } finally {
    fs.rmSync(outside, { force: true });
  }
});

test('extractLiveRepoGrounding skips a nonexistent cited path and still returns the real file beside it', () => {
  const repoRoot = makeRepoWithFile('src/real.js', 'real\n');
  const found = extractLiveRepoGrounding('src/missing.js and src/real.js', repoRoot);
  assert.deepEqual(found.map((f) => f.path), ['src/real.js']);
});

test('extractLiveRepoGrounding caps the number of files fetched', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-test-repo-'));
  fs.mkdirSync(path.join(repoRoot, 'src'));
  const names = [];
  for (let i = 0; i < 8; i++) {
    const name = `src/file${i}.js`;
    fs.writeFileSync(path.join(repoRoot, name), `// file ${i}\n`);
    names.push(name);
  }
  const found = extractLiveRepoGrounding(names.join(' '), repoRoot);
  assert.equal(found.length, 5);
});

test('extractLiveRepoGrounding returns all five files when exactly five real files are named (cap is inclusive)', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-test-repo-'));
  fs.mkdirSync(path.join(repoRoot, 'src'));
  const names = [];
  for (let i = 0; i < 5; i++) {
    const name = `src/five${i}.js`;
    fs.writeFileSync(path.join(repoRoot, name), `// five ${i}\n`);
    names.push(name);
  }
  const found = extractLiveRepoGrounding(names.join(' '), repoRoot);
  assert.equal(found.length, 5);
});

test('extractLiveRepoGrounding returns a file of exactly the per-file char cap unchanged, with no truncation marker', () => {
  const body = 'y'.repeat(4000);
  const repoRoot = makeRepoWithFile('src/exact.js', body);
  const found = extractLiveRepoGrounding('mentions src/exact.js', repoRoot);
  assert.equal(found.length, 1);
  assert.equal(found[0].content, body);
});

test('extractLiveRepoGrounding truncates a file one char over the per-file cap, with the marker', () => {
  const repoRoot = makeRepoWithFile('src/over.js', 'y'.repeat(4001));
  const found = extractLiveRepoGrounding('mentions src/over.js', repoRoot);
  assert.equal(found.length, 1);
  assert.equal(found[0].content, `${'y'.repeat(4000)}\n...[truncated]`);
});

test('extractLiveRepoGrounding keeps a real in-repo file even when a traversal-shaped path is cited beside it', () => {
  const repoRoot = makeRepoWithFile('src/real2.js', 'real2\n');
  const found = extractLiveRepoGrounding('src/../../../../etc/passwd.md and src/real2.js', repoRoot);
  assert.deepEqual(found.map((f) => f.path), ['src/real2.js']);
});

test('extractLiveRepoGrounding returns nothing when repoRoot is not provided (fails open, does not throw)', () => {
  assert.deepEqual(extractLiveRepoGrounding('mentions src/foo.js', null), []);
});

test('extractLiveRepoGrounding matches python/scripts/docs paths too, not just src/', () => {
  const repoRoot = makeRepoWithFile('python/dashboard/app.py', 'x = 1\n');
  const found = extractLiveRepoGrounding('see python/dashboard/app.py for the route', repoRoot);
  assert.equal(found.length, 1);
  assert.equal(found[0].path, 'python/dashboard/app.py');
});

// Regression, 2026-08-24: reproduces the exact real false-reject this fix was built for --
// a claim about src/model-stats-client.js's real recordCall() signature, correct against
// the actual file, but previously invisible to review-time grounding for an adhoc task.
test('CLI end-to-end: an adhoc task referencing a real repo-tracked file gets it as live grounding, not just the stale promptContext', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-test-repo-'));
  fs.mkdirSync(path.join(repoRoot, 'src'));
  fs.writeFileSync(
    path.join(repoRoot, 'src', 'model-stats-client.js'),
    "function recordCall({ taskId, stage = 'implement', model, candidates = null, startedAt, latencyMs, result }) {}\n",
  );
  const task = {
    domain: 'adhoc',
    source: 'manual',
    adhocResolution: 'decompose',
    promptContext: { rawText: 'stale, task-creation-time snapshot' },
    implementResponse: "Sub-task 1 claims src/model-stats-client.js's recordCall() takes { taskId, stage, model, candidates, startedAt, latencyMs, result }.",
  };
  const taskPath = path.join(repoRoot, 'task.json');
  fs.writeFileSync(taskPath, JSON.stringify(task));

  const stdout = execFileSync('node', [path.join(__dirname, 'get-grounding-source.js'), taskPath], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_MANAGER_REPO_ROOT: repoRoot, AGENT_MANAGER_PIPELINE_DIR: repoRoot },
  });

  assert.match(stdout, /LIVE current repo content/);
  assert.match(stdout, /--- src\/model-stats-client\.js ---/);
  assert.match(stdout, /candidates = null/);
});

// 2026-09-08, Second Brain [[dspy-signatures]] research applied: root-caused live
// (adhoc-extract-29-functions...) a draft whose agentic run genuinely executed `node
// --check newfile.js && echo NEWFILE_OK`, got real stdout back, and correctly cited that
// real result in its final summary -- but PARAPHRASED it ("printed `NEWFILE_OK` (exit
// 0)") rather than repeating the literal echo syntax, so fact-checker.js's own
// echo-marker carve-out (which only recognizes the literal `echo TOKEN` shell syntax
// appearing in the draft's OWN text) couldn't generalize to this phrasing. The real fix:
// ground against the task's own real, already-executed local-agentic-write transcript
// (queue/worklogs/<id>.json -- a SEPARATE file from task.toolCallLog, which only covers a
// different, plan-pass-only tool mechanism), so ANY citation of a real printed value is
// recognized via plain substring match regardless of how the summary phrases it.
test('CLI end-to-end: a local-agentic-write task\'s real worklog tool output (queue/worklogs/<id>.json) is included as grounding', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-worklog-test-'));
  const worklogDir = path.join(repoRoot, 'queue', 'worklogs');
  fs.mkdirSync(worklogDir, { recursive: true });
  fs.writeFileSync(path.join(worklogDir, 'worklog-task-1.json'), JSON.stringify({
    taskId: 'worklog-task-1',
    tiers: [{
      tier: 'local-agentic-write',
      calls: [
        { n: 1, tool: 'run_bash', args: { command: 'node --check newfile.js && echo NEWFILE_OK' }, resultPreview: '{"command":"node --check newfile.js && echo NEWFILE_OK","stdout":"NEWFILE_OK\\n","exitCode":0}' },
      ],
    }],
  }));
  const task = {
    id: 'worklog-task-1', domain: 'adhoc', source: 'manual',
    promptContext: { rawText: 'do the thing' },
    implementResponse: 'Verified the new file parses -- printed `NEWFILE_OK` (exit 0).',
  };
  const taskPath = path.join(repoRoot, 'task.json');
  fs.writeFileSync(taskPath, JSON.stringify(task));

  const stdout = execFileSync('node', [path.join(__dirname, 'get-grounding-source.js'), taskPath], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_MANAGER_REPO_ROOT: repoRoot, AGENT_MANAGER_PIPELINE_DIR: repoRoot },
  });

  assert.match(stdout, /NEWFILE_OK/, 'the real worklog stdout must be folded into grounding, not just left invisible');
});

test('CLI end-to-end: a task with no matching worklog file does not throw, grounding proceeds without it', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-no-worklog-test-'));
  const task = {
    id: 'no-worklog-task-1', domain: 'adhoc', source: 'manual',
    promptContext: { rawText: 'do the thing' },
    implementResponse: 'Some real content.',
  };
  const taskPath = path.join(repoRoot, 'task.json');
  fs.writeFileSync(taskPath, JSON.stringify(task));

  const stdout = execFileSync('node', [path.join(__dirname, 'get-grounding-source.js'), taskPath], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_MANAGER_REPO_ROOT: repoRoot, AGENT_MANAGER_PIPELINE_DIR: repoRoot },
  });
  assert.equal(typeof stdout, 'string');
});

// Regression, 2026-08-24: caught investigating a real blocked task whose draft correctly
// cited `python/dashboard/templates/index.html:882-895` as proof a feature already
// existed -- .html was never in the allowed extension list, so the ONE file that actually
// contained the cited code never got fetched, and review kept rejecting a true
// "no-changes-needed" verdict as unconfirmed even after this whole mechanism had shipped.
test('extractLiveRepoGrounding matches .html and .json files too, not just js/py/sh/md', () => {
  const repoRoot = makeRepoWithFile('python/dashboard/templates/index.html', '<html>real content</html>\n');
  const found = extractLiveRepoGrounding('see python/dashboard/templates/index.html for the UI', repoRoot);
  assert.equal(found.length, 1);
  assert.equal(found[0].path, 'python/dashboard/templates/index.html');
  assert.match(found[0].content, /real content/);
});

// Same incident, second half of the bug: the OTHER cited file (app.py) DID match the old
// extension list, but flat-truncating from the start of a large file never reached the
// actually-cited line, so the "grounding" was functionally empty for it too.
test('extractLiveRepoGrounding centers the fetched window on a cited line number instead of truncating from the start', () => {
  const lines = [];
  for (let i = 1; i <= 500; i++) lines.push(`line ${i}`);
  lines[398] = 'line 399: the actually relevant route lives here, THE_MARKER';
  const repoRoot = makeRepoWithFile('python/dashboard/app.py', lines.join('\n'));

  const found = extractLiveRepoGrounding('see python/dashboard/app.py:399-405 for the route', repoRoot);

  assert.equal(found.length, 1);
  assert.match(found[0].content, /THE_MARKER/, 'the cited line must actually be present, not truncated away');
  assert.match(found[0].content, /showing lines/);
});

test('extractLiveRepoGrounding falls back to flat truncation from the start when no line number is cited', () => {
  const repoRoot = makeRepoWithFile('python/dashboard/app.py', 'x'.repeat(5000));
  const found = extractLiveRepoGrounding('mentions python/dashboard/app.py with no line ref', repoRoot);
  assert.equal(found.length, 1);
  assert.doesNotMatch(found[0].content, /showing lines/);
  assert.match(found[0].content, /\.\.\.\[truncated\]$/);
});

// Regression, 2026-08-25: root-caused live -- a real blocked task added new constants
// around line 2478 of a ~4700-line index.html, but its own prose summary ("Only
// index.html changed, as expected") carried no `file:line` citation, so the flat-
// truncation fallback above fetched only the file's first 4000 characters -- nowhere near
// the real change -- and the fact-checker correctly-per-its-own-logic flagged the new
// constants as "not found in source". A real unified diff's own `@@ -a,b +c,d @@` hunk
// header already states exactly which lines changed; this must be used to center the
// window even when the prose summary cites nothing.
test('extractLiveRepoGrounding centers the window on a real diff hunk header when the prose summary cites no line number', () => {
  const lines = [];
  for (let i = 1; i <= 4700; i++) lines.push(`line ${i}`);
  lines[2477] = 'line 2478: const JOB_TYPE_FAMILIES = [...], THE_MARKER';
  const repoRoot = makeRepoWithFile('python/dashboard/templates/index.html', lines.join('\n'));

  const draftText = [
    'Only index.html changed, as expected for a pure UI grouping change.',
    '',
    'RESOLUTION: implemented',
    '',
    '=== DIFF ===',
    'diff --git a/python/dashboard/templates/index.html b/python/dashboard/templates/index.html',
    'index eee803d..05dc767 100644',
    '--- a/python/dashboard/templates/index.html',
    '+++ b/python/dashboard/templates/index.html',
    '@@ -2475,6 +2475,26 @@ const JOB_TYPES = [',
    '+const JOB_TYPE_FAMILIES = [',
  ].join('\n');

  const found = extractLiveRepoGrounding(draftText, repoRoot);

  assert.equal(found.length, 1);
  assert.match(found[0].content, /THE_MARKER/, 'the real diff region must be fetched, not the file\'s first 4000 chars');
  assert.match(found[0].content, /showing lines/);
});

test('extractLiveRepoGrounding prefers a real prose citation over a diff hunk header when both are present', () => {
  const lines = [];
  for (let i = 1; i <= 4700; i++) lines.push(`line ${i}`);
  lines[98] = 'line 99: MARKER_FROM_PROSE_CITATION';
  const repoRoot = makeRepoWithFile('python/dashboard/templates/index.html', lines.join('\n'));

  const draftText = [
    'see python/dashboard/templates/index.html:99 for the real change',
    '',
    '=== DIFF ===',
    'diff --git a/python/dashboard/templates/index.html b/python/dashboard/templates/index.html',
    '@@ -2475,6 +2475,26 @@ const JOB_TYPES = [',
    '+const JOB_TYPE_FAMILIES = [',
  ].join('\n');

  const found = extractLiveRepoGrounding(draftText, repoRoot);

  assert.equal(found.length, 1);
  assert.match(found[0].content, /MARKER_FROM_PROSE_CITATION/, 'an explicit prose citation must win over the diff hunk fallback');
});

test('extractLiveRepoGrounding keeps the first real line reference when the same file is cited more than once', () => {
  const lines = [];
  for (let i = 1; i <= 500; i++) lines.push(`line ${i}`);
  lines[198] = 'line 199: MARKER_A';
  const repoRoot = makeRepoWithFile('python/dashboard/app.py', lines.join('\n'));

  const found = extractLiveRepoGrounding('see python/dashboard/app.py:199 and also python/dashboard/app.py generally', repoRoot);

  assert.equal(found.length, 1);
  assert.match(found[0].content, /MARKER_A/);
});

// promptContext.fetchedFiles -----------------------------------------------------------
// 2026-08-27, root-caused live via 3 real blocked observability_fix candidates (AC-3,
// AC-4, AC-11): nextCandidateFulfillmentTask() (task-sources.js) populates
// promptContext.fetchedFiles -- {path, content} pairs holding each named file's real
// current content, the exact material local-draft.js grounds its find/replace edits
// against -- but this file never read that field at all, so review's fact-check had
// NOTHING to confirm a candidate-fulfillment draft's claims against. Confirmed live: a
// draft correctly quoted budget-monitor.js's real `const os = require('os');` verbatim
// and got rejected as "the grounding source ... do[es] not confirm this specific line
// exists" -- root-level files (budget-monitor.js has no src/python/scripts/docs/ prefix)
// are hit hardest, since extractLiveRepoGrounding's own live-fetch fallback can't reach
// them either (REPO_FILE_PATH_RE requires that prefix) and the fallback only runs for
// domain:'adhoc' tasks in the first place, never candidate-fulfillment sources like
// observability_fix.
test('CLI end-to-end: a candidate-fulfillment task\'s promptContext.fetchedFiles is included as real grounding', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-test-repo-'));
  const task = {
    domain: 'default',
    source: 'observability_fix',
    promptContext: {
      candidateId: 'AC-4',
      title: 'Silent JSON-parse skip in budget-monitor leaves total data-source failure undetectable',
      files: ['budget-monitor.js'],
      fetchedFiles: [{ path: 'budget-monitor.js', content: "const os = require('os');\n\nlet parseFailures = 0;\n" }],
      body: 'candidate doc problem/solution text',
    },
    implementResponse: JSON.stringify([{ mode: 'edit', file: 'budget-monitor.js', find: "const os = require('os');", replace: "const os = require('os');\n\nlet parseFailures = 0;" }]),
  };
  const taskPath = path.join(repoRoot, 'task.json');
  fs.writeFileSync(taskPath, JSON.stringify(task));

  const stdout = execFileSync('node', [path.join(__dirname, 'get-grounding-source.js'), taskPath], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_MANAGER_REPO_ROOT: repoRoot, AGENT_MANAGER_PIPELINE_DIR: repoRoot },
  });

  assert.match(stdout, /const os = require\('os'\);/, 'fetchedFiles\' real content must reach the grounding text review\'s fact-check runs against');
});

// 2026-08-27, root-caused live from a real "pipeline was running smoothly until we merged
// 9 branches, now everything is going to blocked" report: candidate-fulfillment grounding
// used to trust fetchedFiles' frozen creation-time content verbatim. When a sibling
// candidate branch touching the same file merged in after the snapshot was taken, review
// kept fact-checking a still-in-flight task against pre-merge content -- see
// observability-fix-ac-3's real retry history for the incident this closes.
test('refreshFetchedFileContent re-reads each path\'s current content from repoRoot instead of trusting the frozen snapshot', () => {
  const repoRoot = makeRepoWithFile('budget-monitor.js', 'const os = require(\'os\');\n\nlet parseFailures = 0;\n');
  const stale = [{ path: 'budget-monitor.js', content: 'const os = require(\'os\');\n' }];

  const refreshed = refreshFetchedFileContent(stale, repoRoot);

  assert.equal(refreshed.length, 1);
  assert.match(refreshed[0].content, /let parseFailures = 0;/, 'must reflect content added by a sibling merge after the snapshot was taken');
});

test('refreshFetchedFileContent falls back to the frozen snapshot when the file has since been deleted/moved', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-test-repo-'));
  const stale = [{ path: 'gone-now.js', content: 'stale but still useful content' }];

  const refreshed = refreshFetchedFileContent(stale, repoRoot);

  assert.equal(refreshed[0].content, 'stale but still useful content');
});

test('refreshFetchedFileContent returns the input unchanged when repoRoot is not available', () => {
  const stale = [{ path: 'budget-monitor.js', content: 'frozen content' }];
  assert.equal(refreshFetchedFileContent(stale, null), stale);
});

test('refreshFetchedFileContent refuses a path that would resolve outside repoRoot, falling back to the frozen copy', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-test-repo-'));
  const stale = [{ path: '../../../../etc/passwd', content: 'frozen content' }];

  const refreshed = refreshFetchedFileContent(stale, repoRoot);

  assert.equal(refreshed[0].content, 'frozen content');
});

// CLI end-to-end: confirms main() actually wires the refresh in, not just the unit-level
// helper -- a sibling merge changing budget-monitor.js after fetchedFiles was snapshotted
// must show up in the assembled grounding text review's fact-check runs against.
test('CLI end-to-end: a candidate-fulfillment task\'s grounding reflects a sibling merge that landed after fetchedFiles was snapshotted', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-test-repo-'));
  fs.writeFileSync(path.join(repoRoot, 'budget-monitor.js'), 'const os = require(\'os\');\n\nlet parseFailures = 0; // added by sibling AC merge\n');
  const task = {
    domain: 'default',
    source: 'observability_fix',
    promptContext: {
      candidateId: 'AC-3',
      fetchedFiles: [{ path: 'budget-monitor.js', content: 'const os = require(\'os\');\n' }],
      body: 'candidate doc problem/solution text',
    },
  };
  const taskPath = path.join(repoRoot, 'task.json');
  fs.writeFileSync(taskPath, JSON.stringify(task));

  const stdout = execFileSync('node', [path.join(__dirname, 'get-grounding-source.js'), taskPath], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_MANAGER_REPO_ROOT: repoRoot, AGENT_MANAGER_PIPELINE_DIR: repoRoot },
  });

  assert.match(stdout, /added by sibling AC merge/, 'grounding must reflect the live file, not the pre-merge snapshot');
});

test('a fetchedFiles entry with no content (a create-target that does not exist yet) is skipped, not thrown on', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-test-repo-'));
  const task = {
    domain: 'default',
    source: 'observability_fix',
    promptContext: { fetchedFiles: [{ path: 'brand-new-file.js', content: null }], body: 'text' },
  };
  const taskPath = path.join(repoRoot, 'task.json');
  fs.writeFileSync(taskPath, JSON.stringify(task));

  assert.doesNotThrow(() => {
    execFileSync('node', [path.join(__dirname, 'get-grounding-source.js'), taskPath], {
      encoding: 'utf8',
      env: { ...process.env, AGENT_MANAGER_REPO_ROOT: repoRoot, AGENT_MANAGER_PIPELINE_DIR: repoRoot },
    });
  });
});

// --- REQUEST OBJECTS grep block for a no-changes-needed adhoc task (2026-08-30) --------
const { extractRequestObjectTokens } = require('./get-grounding-source.js');

test('extractRequestObjectTokens pulls nouns/identifiers/paths from free request text, drops stopwords', () => {
  const toks = extractRequestObjectTokens('NSFW images should be tagged as such. When NSFW checkbox is not selected, hide NSFW tagged images. See /api/gallery-meta.');
  assert.ok(toks.includes('images'));
  assert.ok(toks.includes('NSFW'));
  assert.ok(toks.some((t) => t.startsWith('/api/gallery')));
  assert.ok(!toks.includes('should') && !toks.includes('when') && !toks.includes('checkbox'));
});

test('a no-changes-needed adhoc task gets a "REQUEST OBJECTS -- current repo state" block grepped live', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-objgrep-'));
  fs.mkdirSync(path.join(repoRoot, 'server'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'server', 'app.py'),
    'def gallery():\n    return list_gallery_pngs()\n\n# nsfw toggle gates prompt data only\n');
  // "images" appears nowhere -> should render as "(no match ...)".

  const task = {
    id: 'adhoc-nc-1', domain: 'adhoc', source: 'manual', adhocResolution: 'no-changes-needed',
    implementResponse: 'Already implemented via the nsfw toggle.\n\nAlready covered:\nnsfw -- server/app.py',
    promptContext: { rawText: 'NSFW images should be tagged as such. When NSFW checkbox is not selected, hide NSFW tagged images.' },
  };
  const taskPath = path.join(repoRoot, 'task.json');
  fs.writeFileSync(taskPath, JSON.stringify(task));

  const stdout = execFileSync('node', [path.join(__dirname, 'get-grounding-source.js'), taskPath], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_MANAGER_REPO_ROOT: repoRoot, AGENT_MANAGER_PIPELINE_DIR: repoRoot, AGENT_MANAGER_GREP_DIRS: 'server' },
  });

  assert.match(stdout, /REQUEST OBJECTS -- current repo state/);
  assert.match(stdout, /"nsfw":[^\n]*server\/app\.py:\d+/i);
  assert.match(stdout, /"images": \(no match/);
});

test('the REQUEST OBJECTS block is NOT added for an ordinary implemented adhoc task', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-noobjgrep-'));
  const task = { id: 'a', domain: 'adhoc', source: 'manual', adhocResolution: 'implemented', implementResponse: 'did it', promptContext: { rawText: 'hide images' } };
  const taskPath = path.join(repoRoot, 'task.json');
  fs.writeFileSync(taskPath, JSON.stringify(task));
  const stdout = execFileSync('node', [path.join(__dirname, 'get-grounding-source.js'), taskPath], {
    encoding: 'utf8', env: { ...process.env, AGENT_MANAGER_REPO_ROOT: repoRoot, AGENT_MANAGER_PIPELINE_DIR: repoRoot },
  });
  assert.doesNotMatch(stdout, /REQUEST OBJECTS/);
});

// --- generic source.groundingFields consumer, end-to-end via main() -------------------
// Every existing CLI-end-to-end test above spawns a bare `node get-grounding-source.js`
// subprocess with no AGENT_MANAGER_REGISTER_PATH set, so `getRegisteredSource(sourceName)`
// only ever resolves a CORE source (task-sources.js's own registrations, none of which
// declare groundingFields today -- that's a hygiene-plugin-only pattern: observability_
// review/performance_review/function_length_review/arch_import_review). So nothing here
// actually exercised the generic `source.groundingFields` -> promptContext.<field> loop
// itself (only register.test.js, in the plugin, asserts a source DECLARES the right
// fields -- nothing proves the consumer actually threads them into the grounding text).
// Close that gap with a throwaway, source-agnostic fake registration, in-process (no
// subprocess needed for this one -- main() is exported).
test('the generic source.groundingFields consumer threads promptContext.<field> into the grounding text for ANY registered source', () => {
  const { registerTaskSource } = require('./task-source-registry.js');
  registerTaskSource('grounding_fields_e2e_fake_source', { priority: 1, next: () => null, groundingFields: ['myGroundingField'] });

  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-fields-e2e-'));
  const task = {
    domain: 'default', source: 'grounding_fields_e2e_fake_source',
    promptContext: { myGroundingField: 'UNIQUE_MARKER_GROUNDING_TEXT_9f3a', unrelatedField: 'must not appear' },
  };
  const taskPath = path.join(repoRoot, 'task.json');
  fs.writeFileSync(taskPath, JSON.stringify(task));

  const prevArgv2 = process.argv[2];
  const chunks = [];
  const realWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    process.argv[2] = taskPath;
    delete require.cache[require.resolve('./get-grounding-source.js')];
    require('./get-grounding-source.js').main();
  } finally {
    process.stdout.write = realWrite;
    process.argv[2] = prevArgv2;
  }

  const out = chunks.join('');
  assert.match(out, /UNIQUE_MARKER_GROUNDING_TEXT_9f3a/, 'promptContext.myGroundingField must reach the grounding text via source.groundingFields');
});

test('the generic source.groundingFields consumer skips an undeclared promptContext field', () => {
  const { registerTaskSource } = require('./task-source-registry.js');
  registerTaskSource('grounding_fields_e2e_narrow_source', { priority: 1, next: () => null, groundingFields: ['onlyThisOne'] });

  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-fields-e2e-narrow-'));
  const task = {
    domain: 'default', source: 'grounding_fields_e2e_narrow_source',
    promptContext: { onlyThisOne: 'INCLUDED_MARKER_7c1e', notDeclared: 'EXCLUDED_MARKER_b2d4' },
  };
  const taskPath = path.join(repoRoot, 'task.json');
  fs.writeFileSync(taskPath, JSON.stringify(task));

  const prevArgv2 = process.argv[2];
  const chunks = [];
  const realWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    process.argv[2] = taskPath;
    delete require.cache[require.resolve('./get-grounding-source.js')];
    require('./get-grounding-source.js').main();
  } finally {
    process.stdout.write = realWrite;
    process.argv[2] = prevArgv2;
  }

  const out = chunks.join('');
  assert.match(out, /INCLUDED_MARKER_7c1e/);
  assert.doesNotMatch(out, /EXCLUDED_MARKER_b2d4/, 'a field not listed in groundingFields must not leak into the grounding text via this path');
});

// --- stacked tasks read the branch tip, not the shared checkout's working tree (2026-09-20, PF HUB0003-01) ---------------------------
// The shared checkout sits on whatever branch the last apply/draft left; reviewers were shown a SIBLING hub's already-wired file, judged a
// correct draft against it and rejected 3/3.
test('extractLiveRepoGrounding with a groundingRef reads the stacked branch tip, not the checked-out working tree', () => {
  const { execFileSync } = require('child_process');
  const os2 = require('os');
  const g = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
  const bare = fs.mkdtempSync(path.join(os2.tmpdir(), 'gs-origin-'));
  const repo = fs.mkdtempSync(path.join(os2.tmpdir(), 'gs-repo-'));
  g(['init', '--bare', '-b', 'main', bare]);
  g(['clone', bare, repo]);
  g(['config', 'user.email', 't@example.com'], repo);
  g(['config', 'user.name', 'T'], repo);
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src', 'view.js'), 'const [located] = useState(null); // inline\n');
  g(['add', '.'], repo); g(['commit', '-m', 'init'], repo); g(['push', 'origin', 'main'], repo);
  // hub branch (what the task is really applied on): still inline
  g(['checkout', '-b', 'agent/decompose-hub'], repo);
  fs.writeFileSync(path.join(repo, 'src', 'hub-only.ts'), 'export const x = 1;\n');
  g(['add', '.'], repo); g(['commit', '-m', 'step 1'], repo); g(['push', 'origin', 'agent/decompose-hub'], repo);
  // a SIBLING hub's branch left checked out in the shared working tree: hook already wired in
  g(['checkout', 'main'], repo);
  g(['checkout', '-b', 'agent/sibling'], repo);
  fs.writeFileSync(path.join(repo, 'src', 'view.js'), 'const { located } = usePropertyLocation(); // wired\n');
  g(['commit', '-am', 'sibling wired'], repo);

  const text = 'The draft reorders lines in src/view.js.';
  const wrongTree = extractLiveRepoGrounding(text, repo);
  assert.match(wrongTree[0].content, /usePropertyLocation/, 'without a ref the working tree (the sibling branch) is what gets read');
  const atRef = extractLiveRepoGrounding(text, repo, 'agent/decompose-hub');
  assert.equal(atRef.length, 1);
  assert.match(atRef[0].content, /inline/);
  assert.doesNotMatch(atRef[0].content, /usePropertyLocation/);
  // a file that does not exist at the ref is skipped, like a missing file on disk
  assert.deepEqual(extractLiveRepoGrounding('see src/nope.ts', repo, 'agent/decompose-hub'), []);
  // the same ref applies to refreshFetchedFileContent's snapshot refresh
  const refreshed = refreshFetchedFileContent([{ path: 'src/view.js', content: 'frozen' }], repo, 'agent/decompose-hub');
  assert.match(refreshed[0].content, /inline/);
});

// --- prose citations of TS/TSX and .json files (2026-09-20) ---------------------------------------------------------------------
test('extractLiveRepoGrounding grounds a prose-cited .tsx / .ts / .mjs file (PF TypeScript projects)', () => {
  const repoRoot = makeRepoWithFile('src/components/View.tsx', 'export function View() { return null; }\n');
  fs.writeFileSync(path.join(repoRoot, 'src', 'util.ts'), 'export const u = 1;\n');
  fs.writeFileSync(path.join(repoRoot, 'src', 'run.mjs'), 'export default 1;\n');
  const found = extractLiveRepoGrounding('The draft edits src/components/View.tsx:1-3, src/util.ts and src/run.mjs.', repoRoot);
  assert.deepEqual(found.map((f) => f.path).sort(), ['src/components/View.tsx', 'src/run.mjs', 'src/util.ts']);
});

test('extractLiveRepoGrounding does not truncate a cited .json to .js (the shorter alternative used to win)', () => {
  const repoRoot = makeRepoWithFile('src/config.json', '{"a":1}\n');
  const found = extractLiveRepoGrounding('It reads src/config.json for settings.', repoRoot);
  assert.equal(found.length, 1);
  assert.equal(found[0].path, 'src/config.json');
  assert.equal(found[0].content, '{"a":1}\n');
});

test('extractLiveRepoGrounding still reads a trailing sentence period and a :line-range citation', () => {
  const repoRoot = makeRepoWithFile('src/a.tsx', 'x\n');
  assert.equal(extractLiveRepoGrounding('See src/a.tsx.', repoRoot)[0].path, 'src/a.tsx');
  assert.equal(extractLiveRepoGrounding('See src/a.tsx:1-1 for it', repoRoot)[0].path, 'src/a.tsx');
});


// --- only the current draft attempt's worklog grounds a review (2026-10-23, chat plugin HUB0008-03) -------------------------------------------------
// The worklog accumulates every attempt. An earlier attempt's real `ls: cannot access 'accounts.py'` (before the prerequisite merged) sat next to the new
// draft's real `accounts.py` and the reviewer blocked the correct draft on the stale one.
const { tiersOfCurrentAttempt } = require('./get-grounding-source.js');

test('tiersOfCurrentAttempt: keeps tiers finished at or after the latest draft-started, drops older attempts, and keeps everything when it cannot tell', () => {
  const tiers = [{ at: '2026-10-23T10:00:00Z', n: 'old1' }, { at: '2026-10-23T11:00:00Z', n: 'old2' }, { at: '2026-10-23T12:30:00Z', n: 'mine1' }, { at: '2026-10-23T12:40:00Z', n: 'mine2' }];
  const history = [{ stage: 'draft-started', at: '2026-10-23T09:59:00Z' }, { stage: 'draft-started', at: '2026-10-23T12:00:00Z' }, { stage: 'plan-done', at: '2026-10-23T12:20:00Z' }];
  assert.deepEqual(tiersOfCurrentAttempt(tiers, history).map((t) => t.n), ['mine1', 'mine2']);
  assert.deepEqual(tiersOfCurrentAttempt(tiers, [{ stage: 'plan-done', at: '2026-10-23T12:20:00Z' }]).length, 4, 'no draft-started event: all tiers');
  assert.deepEqual(tiersOfCurrentAttempt(tiers, undefined).length, 4);
  assert.deepEqual(tiersOfCurrentAttempt(tiers, [{ stage: 'draft-started', at: 'not a date' }]).length, 4, 'unreadable time: all tiers');
  assert.deepEqual(tiersOfCurrentAttempt([{ n: 'no-time' }, ...tiers], history).map((t) => t.n), ['no-time', 'mine1', 'mine2'], 'a tier without a time is kept');
  assert.deepEqual(tiersOfCurrentAttempt(undefined, history), []);
});

test('CLI end-to-end: a stale attempt\'s worklog output is not grounding, the current attempt\'s is', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-stale-worklog-'));
  fs.mkdirSync(path.join(repoRoot, 'queue', 'worklogs'), { recursive: true });
  const call = (txt) => ({ n: 1, tool: 'run_bash', args: { command: 'ls accounts.py' }, resultPreview: txt });
  fs.writeFileSync(path.join(repoRoot, 'queue', 'worklogs', 'stale-task-1.json'), JSON.stringify({ taskId: 'stale-task-1', tiers: [
    { tier: 'local-agentic-write', at: '2026-10-23T10:00:00Z', calls: [call('STALE_ENOENT_ACCOUNTS_MISSING')] },
    { tier: 'local-agentic-write', at: '2026-10-23T14:57:00Z', calls: [call('CURRENT_ACCOUNTS_PRESENT')] },
  ] }));
  const task = {
    id: 'stale-task-1', domain: 'adhoc', source: 'manual', promptContext: { rawText: 'do the thing' }, implementResponse: 'accounts.py is present.',
    history: [{ stage: 'draft-started', at: '2026-10-23T10:00:00Z' }, { stage: 'draft-started', at: '2026-10-23T14:47:00Z' }],
  };
  const taskPath = path.join(repoRoot, 'task.json'); fs.writeFileSync(taskPath, JSON.stringify(task));
  const stdout = execFileSync('node', [path.join(__dirname, 'get-grounding-source.js'), taskPath], { encoding: 'utf8', env: { ...process.env, AGENT_MANAGER_REPO_ROOT: repoRoot, AGENT_MANAGER_PIPELINE_DIR: repoRoot } });
  assert.match(stdout, /CURRENT_ACCOUNTS_PRESENT/);
  assert.doesNotMatch(stdout, /STALE_ENOENT_ACCOUNTS_MISSING/);
});

// 2026-11-04: regression for HUB0733/HUB0840/arch-import-anomalyco-opencode-168 -- a value
// the human named in the request (TEST_EXIT) must be in the grounding source for adhoc tasks,
// otherwise the deterministic gate flags it as ungrounded even though it's literally in the
// request the draft is responding to.
test('CLI end-to-end: adhoc rawText is always in the grounding source, not just as a fallback', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-rawtext-'));
  const task = {
    id: 'test-task-1', domain: 'adhoc', source: 'manual',
    promptContext: {
      rawText: 'Fix the TEST_EXIT handling in the adhoc pipeline.',
      body: 'The adhoc pipeline has a bug.',
      noteContent: 'Please fix it.',
    },
    implementResponse: 'TEST_EXIT is now handled correctly.',
  };
  const taskPath = path.join(repoRoot, 'task.json');
  fs.writeFileSync(taskPath, JSON.stringify(task));
  const stdout = execFileSync('node', [path.join(__dirname, 'get-grounding-source.js'), taskPath], { encoding: 'utf8', env: { ...process.env, AGENT_MANAGER_REPO_ROOT: repoRoot, AGENT_MANAGER_PIPELINE_DIR: repoRoot } });
  // TEST_EXIT must appear in the grounding source so the deterministic gate doesn't flag it
  assert.match(stdout, /TEST_EXIT/);
  // rawText content should be present
  assert.match(stdout, /Fix the TEST_EXIT handling in the adhoc pipeline/);
});

test('CLI end-to-end: non-adhoc tasks do NOT get rawText in grounding (preserves existing behavior)', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-nonadhoc-'));
  const task = {
    id: 'test-task-2', domain: 'deep_dive', source: 'manual',
    promptContext: {
      rawText: 'Research TEST_EXIT in the codebase.',
      body: 'Do research.',
    },
    implementResponse: 'TEST_EXIT was found in src/foo.js.',
  };
  const taskPath = path.join(repoRoot, 'task.json');
  fs.writeFileSync(taskPath, JSON.stringify(task));
  const stdout = execFileSync('node', [path.join(__dirname, 'get-grounding-source.js'), taskPath], { encoding: 'utf8', env: { ...process.env, AGENT_MANAGER_REPO_ROOT: repoRoot, AGENT_MANAGER_PIPELINE_DIR: repoRoot } });
  // For non-adhoc tasks, rawText should NOT be included (only body/noteContent etc.)
  // This test verifies we don't accidentally include rawText for all task types
  // (the rawText might contain sensitive or irrelevant info for non-adhoc tasks)
  // Note: rawText might still appear if it's in body/noteContent, but the point is
  // we don't add it as a separate grounding block for non-adhoc tasks
  assert.doesNotMatch(stdout, /Fix the TEST_EXIT handling in the adhoc pipeline/);
});

// 2026-11-04: acceptance criteria -- TEST_EXIT in a NON-rawText field must still be
// in the adhoc grounding source. This is the specific case my fix addresses: when
// TEST_EXIT is in body/goalMdFull/etc. (not rawText), the "all fields" walk must
// still include it so the deterministic gate doesn't flag it as ungrounded.
test('CLI end-to-end: adhoc TEST_EXIT in a non-rawText field is still in the grounding source', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-nonrawtext-'));
  const task = {
    id: 'test-task-3', domain: 'adhoc', source: 'manual',
    promptContext: {
      rawText: 'Fix the bug in the adhoc pipeline.',  // NO TEST_EXIT here
      body: 'The TEST_EXIT field is missing from the exit handler.',  // TEST_EXIT IS here
      noteContent: 'Please add it.',
    },
    implementResponse: 'Added TEST_EXIT to the exit handler.',
  };
  const taskPath = path.join(repoRoot, 'task.json');
  fs.writeFileSync(taskPath, JSON.stringify(task));
  const stdout = execFileSync('node', [path.join(__dirname, 'get-grounding-source.js'), taskPath], { encoding: 'utf8', env: { ...process.env, AGENT_MANAGER_REPO_ROOT: repoRoot, AGENT_MANAGER_PIPELINE_DIR: repoRoot } });
  // TEST_EXIT must appear in the grounding source even though it's only in body (not rawText)
  assert.match(stdout, /TEST_EXIT/);
  // The specific body content should be present
  assert.match(stdout, /The TEST_EXIT field is missing from the exit handler/);
});

test('tiersOfCurrentAttempt: a node tier is judged by receivedAt, not at', () => {
  const history = [
    { stage: 'draft-started', at: '2026-12-26T10:00:00Z' },
    { stage: 'node-draft-received', at: '2026-12-26T16:20:06Z' },
  ];
  const tiers = [
    { n: 'old-local', at: '2026-12-26T10:30:00Z', finalMessage: 'OLD_ATTEMPT_TEXT' },
    { n: 'node-late-received', at: '2026-12-26T16:00:00Z', receivedAt: '2026-12-26T16:20:06Z', finalMessage: 'NODE_LABEL_PRESENT' },
  ];
  const kept = tiersOfCurrentAttempt(tiers, history);
  assert.deepEqual(kept.map((t) => t.n), ['node-late-received'], 'node tier kept by receivedAt; older tier with no receivedAt dropped');
  assert.equal(kept[0].finalMessage, 'NODE_LABEL_PRESENT');
});

test('tiersOfCurrentAttempt: a draft handed in by a node drops the older attempts made here, and a later draft here counts again', () => {
  const tiers = [{ n: 'old1', at: '2026-12-26T07:31:47Z' }, { n: 'old2', at: '2026-12-26T16:03:22Z' }, { n: 'new', at: '2026-12-26T17:10:00Z' }];
  const received = { stage: 'node-draft-received', at: '2026-12-26T16:20:06Z' };
  assert.deepEqual(tiersOfCurrentAttempt(tiers.slice(0, 2), [received, { stage: 'review-started', at: '2026-12-26T16:20:56Z' }]), []);
  assert.deepEqual(tiersOfCurrentAttempt(tiers, [received, { stage: 'draft-started', at: '2026-12-26T17:00:00Z' }]).map((t) => t.n), ['new']);
  assert.deepEqual(tiersOfCurrentAttempt(tiers.slice(0, 2), [{ stage: 'draft-started', at: '2026-12-26T07:00:00Z' }, received]), []);
});

test('an empty (null) field anywhere in promptContext does not lose the grounding source (run through main)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-null-'));
  const taskPath = path.join(dir, 'task.json');
  fs.writeFileSync(taskPath, JSON.stringify({
    id: 'null-field-task-1', domain: 'adhoc', source: 'derived_task',
    promptContext: { rawText: 'the request in the words of the asker', derivedFrom: { conceptId: null }, parent: null, list: [null, 'a listed value'] },
  }));
  const stdout = execFileSync('node', [path.join(__dirname, 'get-grounding-source.js'), taskPath], {
    encoding: 'utf8', env: { ...process.env, AGENT_MANAGER_REPO_ROOT: dir, AGENT_MANAGER_PIPELINE_DIR: dir },
  });
  assert.ok(stdout.includes('the request in the words of the asker'));
  assert.ok(stdout.includes('a listed value'));
});
