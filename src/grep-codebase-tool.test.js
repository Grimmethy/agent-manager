'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { grepCodebase } = require('./grep-codebase-tool.js');

function makeFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grep-codebase-test-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'python'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'worker.js'), 'function draftTask(task) {\n  return reviewGate(task);\n}\n');
  fs.writeFileSync(path.join(dir, 'python', 'app.py'), 'def draft_task(task):\n    return review_gate(task)\n');
  return dir;
}

function withConfig(repoRoot, grepDirs, fn) {
  const prevRoot = process.env.AGENT_MANAGER_REPO_ROOT;
  const prevDirs = process.env.AGENT_MANAGER_GREP_DIRS;
  process.env.AGENT_MANAGER_REPO_ROOT = repoRoot;
  process.env.AGENT_MANAGER_GREP_DIRS = grepDirs;
  try {
    return fn();
  } finally {
    if (prevRoot === undefined) delete process.env.AGENT_MANAGER_REPO_ROOT; else process.env.AGENT_MANAGER_REPO_ROOT = prevRoot;
    if (prevDirs === undefined) delete process.env.AGENT_MANAGER_GREP_DIRS; else process.env.AGENT_MANAGER_GREP_DIRS = prevDirs;
  }
}

test('grepCodebase finds an exact single-token substring match', () => {
  const dir = makeFixtureRepo();
  withConfig(dir, 'src,python', () => {
    const hits = grepCodebase({ query: 'draftTask', dir: 'src' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].file, 'src/worker.js');
  });
});

test('grepCodebase falls back to a token-AND match for a multi-word phrase query (plan prompts explicitly invite these)', () => {
  const dir = makeFixtureRepo();
  withConfig(dir, 'src,python', () => {
    // Not a literal substring anywhere -- the words appear on two different lines.
    const hits = grepCodebase({ query: 'draft review gate', dir: 'src' });
    assert.equal(hits.length, 0); // no single line contains all three tokens
    const hits2 = grepCodebase({ query: 'draft task', dir: 'src' });
    assert.equal(hits2.length, 1); // both tokens appear on the same line ("draftTask")
  });
});

test('grepCodebase searches .py files, not just JS/TS', () => {
  const dir = makeFixtureRepo();
  withConfig(dir, 'src,python', () => {
    const hits = grepCodebase({ query: 'draft_task', dir: 'python' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].file, 'python/app.py');
  });
});

test('grepCodebase returns an error (not []) for a dir outside the allowlist, naming the allowed dirs', () => {
  const dir = makeFixtureRepo();
  withConfig(dir, 'src', () => {
    const res = grepCodebase({ query: 'draft', dir: 'totally-unknown' });
    assert.ok(!Array.isArray(res));
    assert.match(res.error, /unknown dir 'totally-unknown'/);
    assert.match(res.error, /Searchable dirs: src/);
  });
});

test('grepCodebase accepts a subpath of an allowed dir', () => {
  const dir = makeFixtureRepo();
  fs.mkdirSync(path.join(dir, 'python', 'dashboard'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'python', 'dashboard', 'app.py'), 'def _call_chat():\n    pass\n');
  withConfig(dir, 'src,python', () => {
    const hits = grepCodebase({ query: '_call_chat', dir: 'python/dashboard' });
    assert.ok(Array.isArray(hits));
    assert.equal(hits.length, 1);
    assert.equal(hits[0].file, 'python/dashboard/app.py');
  });
});

test('grepCodebase accepts a single FILE path as `dir` -- greps it directly, no ENOTDIR', () => {
  const dir = makeFixtureRepo();
  withConfig(dir, 'src,python', () => {
    const hits = grepCodebase({ query: 'draftTask', dir: 'src/worker.js' });
    assert.ok(Array.isArray(hits));
    assert.equal(hits.length, 1);
    assert.equal(hits[0].file, 'src/worker.js');
  });
});

test('grepCodebase greps a named file regardless of extension (index.html etc.)', () => {
  const dir = makeFixtureRepo();
  fs.writeFileSync(path.join(dir, 'src', 'page.html'), '<div>renderJobListTab</div>\n');
  withConfig(dir, 'src,python', () => {
    const hits = grepCodebase({ query: 'renderJobListTab', dir: 'src/page.html' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].file, 'src/page.html');
  });
});

test('grepCodebase: a directory walk still respects the extension allowlist (a .html inside a dir is not searched)', () => {
  const dir = makeFixtureRepo();
  fs.writeFileSync(path.join(dir, 'src', 'page.html'), '<div>draftTask</div>\n');
  withConfig(dir, 'src,python', () => {
    const hits = grepCodebase({ query: 'draftTask', dir: 'src' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].file, 'src/worker.js', 'the .html is skipped in a dir walk, only the .js matches');
  });
});

test('grepCodebase: a named file that does not exist returns [] (not an ENOTDIR/ENOENT crash)', () => {
  const dir = makeFixtureRepo();
  withConfig(dir, 'src,python', () => {
    assert.deepEqual(grepCodebase({ query: 'x', dir: 'src/nope.js' }), []);
  });
});

test('grepCodebase with dir "." (or omitted) searches every allowed dir', () => {
  const dir = makeFixtureRepo();
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'const beacon = 1;\n');
  fs.mkdirSync(path.join(dir, 'python'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'python', 'b.py'), 'beacon = 2\n');
  withConfig(dir, 'src,python', () => {
    const dot = grepCodebase({ query: 'beacon', dir: '.' });
    assert.deepEqual(dot.map((h) => h.file).sort(), ['python/b.py', 'src/a.js']);
    const omitted = grepCodebase({ query: 'beacon' });
    assert.equal(omitted.length, 2);
  });
});

test('grepCodebase contextLines attaches before/after around each hit', () => {
  const dir = makeFixtureRepo();
  fs.writeFileSync(path.join(dir, 'src', 'c.js'), 'line1\nline2\nNEEDLE\nline4\nline5\n');
  withConfig(dir, 'src', () => {
    const [hit] = grepCodebase({ query: 'NEEDLE', dir: 'src', contextLines: 2 });
    assert.deepEqual(hit.before, ['line1', 'line2']);
    assert.deepEqual(hit.after, ['line4', 'line5']);
  });
});

test('grepCodebase caps at MAX_MATCHES', () => {
  const dir = makeFixtureRepo();
  const lines = Array.from({ length: 30 }, () => 'const marker = 1;').join('\n');
  fs.writeFileSync(path.join(dir, 'src', 'many.js'), lines);
  withConfig(dir, 'src', () => {
    const hits = grepCodebase({ query: 'marker', dir: 'src' });
    assert.equal(hits.length, 20);
  });
});

// --- alternate `root` (2026-08-31, system-wide Chat panel) ----------------------------

test('grepCodebase with an alternate `root` searches that repo and tags hits with it', () => {
  const primary = makeFixtureRepo();
  const other = makeFixtureRepo();
  fs.writeFileSync(path.join(other, 'src', 'other.js'), 'const COMFY_LEASE_PATH = 1;\n');
  withConfig(primary, 'src,python', () => {
    const hits = grepCodebase({ query: 'COMFY_LEASE_PATH', dir: 'src', root: other });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].file, 'src/other.js');       // relative to `other`, not `primary`
    assert.equal(hits[0].root, path.resolve(other));  // round-trip anchor
  });
});

test('grepCodebase with an alternate `root` ignores the AGENT_MANAGER_GREP_DIRS allowlist', () => {
  const primary = makeFixtureRepo();
  const other = makeFixtureRepo();  // has python/app.py with "draft_task"
  withConfig(primary, 'src', () => {  // "python" is NOT allowlisted
    const hits = grepCodebase({ query: 'draft_task', dir: 'python', root: other });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].file, 'python/app.py');
  });
});

test('grepCodebase with an alternate `root` and no dir walks the whole repo', () => {
  const primary = makeFixtureRepo();
  const other = makeFixtureRepo();
  withConfig(primary, 'src', () => {
    const hits = grepCodebase({ query: 'draftTask', dir: '.', root: other });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].file, 'src/worker.js');
  });
});

test('grepCodebase without `root` is byte-identical to before (no root field, allowlist enforced)', () => {
  const dir = makeFixtureRepo();
  withConfig(dir, 'src,python', () => {
    const hits = grepCodebase({ query: 'draftTask', dir: 'src' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].root, undefined);
    assert.ok(!Array.isArray(grepCodebase({ query: 'draftTask', dir: 'nope' })));
  });
});

test('grepCodebase on a whole-repo walk skips .venv / build output but finds repo-root files', () => {
  const dir = makeFixtureRepo();
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'volumes:\n  - backend-storage:/app/storage\n');
  fs.writeFileSync(path.join(dir, 'Dockerfile'), 'VOLUME backend-storage\n');
  fs.writeFileSync(path.join(dir, '.env.tower.example'), '# backend-storage\n');
  for (const skipped of ['.venv/lib/site-packages', 'build/static', 'dist']) {
    fs.mkdirSync(path.join(dir, skipped), { recursive: true });
    fs.writeFileSync(path.join(dir, skipped, 'noise.txt'), 'backend-storage noise\n');
  }
  withConfig(dir, '.', () => {
    const files = grepCodebase({ query: 'backend-storage' }).map((h) => h.file);
    assert.deepEqual(files.sort(), ['.env.tower.example', 'Dockerfile', 'docker-compose.yml']);
  });
});

test('grepCodebase with grepAllowedDirs ["."] accepts a relative subfolder (dir "web") and returns its hit', () => {
  const dir = makeFixtureRepo();
  fs.mkdirSync(path.join(dir, 'web'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'web', 'index.js'), 'const webMarker = 1;\n');
  withConfig(dir, '.', () => {
    const hits = grepCodebase({ query: 'webMarker', dir: 'web' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].file, 'web/index.js');
  });
});

test('grepCodebase with grepAllowedDirs ["."] rejects a dir that escapes the repo ("../outside")', () => {
  const dir = makeFixtureRepo();
  withConfig(dir, '.', () => {
    const res = grepCodebase({ query: 'x', dir: '../outside' });
    assert.ok(!Array.isArray(res));
    assert.match(res.error, /may not contain '\.\.' segments/);
  });
});
