'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { detectStaleDecomposePremise } = require('./decompose-premise-check.js');

// Temp repos with synthetic names. repo-a is the task's own repo; repo-b is a sibling
// registered project. Each file gets 40 numbered lines so a `line 20` citation is in range.
function makeRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xrepo-premise-'));
  for (const rel of files) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, Array.from({ length: 40 }, (_, i) => `// line ${i + 1}`).join('\n'));
  }
  return root;
}

function withRepos(setup, fn) {
  const repos = setup();
  try {
    return fn(repos);
  } finally {
    for (const r of Object.values(repos)) fs.rmSync(r, { recursive: true, force: true });
  }
}

const citing = (text) => ({ promptContext: { decomposedFrom: 'parent-1', rawText: text } });

const twoRepos = (bFiles) => ({
  a: makeRepo(['src/a.js']),
  b: makeRepo(bFiles),
});

function projectsFor(repos) {
  return [
    { name: 'repo-a', repoRoot: repos.a },
    { name: 'repo-b', repoRoot: repos.b },
  ];
}

test('(a) task in repo-a naming repo-b and citing src/x.js that exists in repo-b is not stale and is dismissed as cross-repo-path', () => {
  withRepos(() => twoRepos(['src/x.js']), (repos) => {
    const result = detectStaleDecomposePremise(
      citing('In repo-b, src/x.js at line 20 needs the fix.'),
      { repoRoot: repos.a, projects: projectsFor(repos) },
    );
    assert.ok(result, 'a result object is returned');
    assert.equal(result.stale, false);
    assert.equal(result.findings.some((f) => f.kind === 'missing-file'), false, 'no missing-file finding');
    assert.equal(result.dismissed.length, 1, 'exactly one cross-repo-path dismissal');
    assert.equal(result.dismissed[0].kind, 'cross-repo-path');
    assert.equal(result.dismissed[0].path, 'src/x.js');
    assert.equal(result.dismissed[0].repo, 'repo-b');
    assert.match(result.dismissed[0].sentence, /repo-b/);
  });
});

test('(b) same text with no src/x.js in repo-b is stale with missing-file', () => {
  withRepos(() => twoRepos(['src/other.js']), (repos) => {
    const result = detectStaleDecomposePremise(
      citing('In repo-b, src/x.js at line 20 needs the fix.'),
      { repoRoot: repos.a, projects: projectsFor(repos) },
    );
    assert.ok(result, 'a result object is returned');
    assert.equal(result.stale, true);
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].kind, 'missing-file');
    assert.equal(result.findings[0].relPath, 'src/x.js');
    assert.deepEqual(result.dismissed, []);
  });
});

test('(c) sentence in repo-a naming no repo, citing src/x.js that exists only in repo-b, is still a finding', () => {
  withRepos(() => twoRepos(['src/x.js']), (repos) => {
    const result = detectStaleDecomposePremise(
      citing('In src/x.js at line 20, fix it.'),
      { repoRoot: repos.a, projects: projectsFor(repos) },
    );
    assert.ok(result && result.stale, 'stays stale: no repo is named in the sentence');
    assert.equal(result.findings[0].kind, 'missing-file');
    assert.equal(result.findings[0].relPath, 'src/x.js');
    assert.deepEqual(result.dismissed, []);
  });
});

test('(d) a create-of-src/x.js in repo-a is not dismissed by the cross-repo path, even though the file exists in repo-b', () => {
  // A bare "Create src/x.js in repo-a" is suppressed by the create-verb guard before the
  // cross-repo lookup runs (no finding at all). To exercise the cross-repo path against a
  // create phrase, the cited mention sits in its own sentence that names repo-a, not repo-b.
  withRepos(() => twoRepos(['src/x.js']), (repos) => {
    const result = detectStaleDecomposePremise(
      citing('Create src/x.js in repo-a. repo-a also cites src/x.js at line 20.'),
      { repoRoot: repos.a, projects: projectsFor(repos) },
    );
    assert.ok(result && result.stale, 'the cited src/x.js is still a finding');
    assert.equal(result.findings[0].kind, 'missing-file');
    assert.equal(result.findings[0].relPath, 'src/x.js');
    assert.deepEqual(result.dismissed, [], 'not recorded as cross-repo-path');
  });
});

test('(e) repo-b has only nested/src/x.js and the task cites src/x.js: still a finding', () => {
  withRepos(() => twoRepos(['nested/src/x.js']), (repos) => {
    const result = detectStaleDecomposePremise(
      citing('In repo-b, src/x.js at line 20 needs the fix.'),
      { repoRoot: repos.a, projects: projectsFor(repos) },
    );
    assert.ok(result && result.stale, 'a nested match is not the cited path');
    assert.equal(result.findings[0].kind, 'missing-file');
    assert.equal(result.findings[0].relPath, 'src/x.js');
    assert.deepEqual(result.dismissed, []);
  });
});

test('(f) no projects argument: result has no dismissed key and gives the same missing-file output as before', () => {
  withRepos(() => twoRepos(['src/x.js']), (repos) => {
    const result = detectStaleDecomposePremise(
      citing('In repo-b, src/x.js at line 20 needs the fix.'),
      { repoRoot: repos.a },
    );
    assert.ok(result && result.stale, 'without projects the cross-repo file is still missing');
    assert.equal(result.findings[0].kind, 'missing-file');
    assert.equal(result.findings[0].relPath, 'src/x.js');
    assert.equal(Object.prototype.hasOwnProperty.call(result, 'dismissed'), false);
  });
});
