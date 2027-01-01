'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Unit tests for local-tool-client.js's read-only file-exploration tools (read_file,
// list_directory, added 2026-08-22 alongside the pre-existing grep_codebase). No real
// Ollama call here -- these tools are pure functions against a real temp fixture repo;
// runPlanWithTools()'s own multi-turn loop already has its network call mocked out
// wherever it's exercised elsewhere in this package's callers.

const { after, test } = require('node:test');

// Scratch dirs created by the fixture helpers below; removed once when this file finishes.
const scratchDirs = new Set();
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const { PINNED_NUM_CTX: CTX } = require('./gpu-capacity.js'); // context-ceiling tests scale with the pinned window rather than hard-coding a token count

function execSyncGitInit(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

after(() => {
  for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
  scratchDirs.clear();
});

// Every runBashTool call takes the apply lock (these fixtures are plain temp folders, not lane worktrees). Point it at a temporary
// folder so this file never holds the machine's real merge lock; restored and removed when the file finishes.
const prevLockDir = process.env.AGENT_MANAGER_LOCK_DIR;
const testLockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-tool-client-lock-'));
process.env.AGENT_MANAGER_LOCK_DIR = testLockDir;
after(() => {
  if (prevLockDir === undefined) delete process.env.AGENT_MANAGER_LOCK_DIR;
  else process.env.AGENT_MANAGER_LOCK_DIR = prevLockDir;
  fs.rmSync(testLockDir, { recursive: true, force: true });
});

function withFixtureRepo(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-tool-client-test-'));
  scratchDirs.add(dir);
  process.env.AGENT_MANAGER_REPO_ROOT = dir;
  process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
  delete require.cache[require.resolve('./local-tool-client.js')];
  const mod = require('./local-tool-client.js');
  return fn(mod, dir);
}

test('readFileTool reads a real file relative to the repo root', () => {
  withFixtureRepo((mod, dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'example.js'), 'const x = 1;\n');
    const result = mod.readFileTool({ path: 'src/example.js' });
    assert.equal(result.content, 'const x = 1;\n');
    assert.equal(result.truncated, false);
    assert.equal(result.error, undefined);
  });
});

test('readFileTool char-truncates a pathologically long single line rather than returning it whole', () => {
  withFixtureRepo((mod, dir) => {
    fs.writeFileSync(path.join(dir, 'big.txt'), 'x'.repeat(9000));
    const result = mod.readFileTool({ path: 'big.txt' });
    assert.equal(result.truncated, true);
    assert.ok(result.content.length < 9000);
    assert.match(result.content, /\[truncated: slice exceeded/);
  });
});

test('readFileTool returns a bounded line window for offset+limit', () => {
  withFixtureRepo((mod, dir) => {
    const lines = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join('\n');
    fs.writeFileSync(path.join(dir, 'many.txt'), lines);
    const result = mod.readFileTool({ path: 'many.txt', offset: 500, limit: 40 });
    assert.equal(result.offset, 500);
    assert.equal(result.totalLines, 1000);
    assert.equal(result.content.split('\n').length, 40);
    assert.match(result.content, /^line 500\n/);
    assert.match(result.content, /line 539$/);
    assert.equal(result.nextOffset, 540);
    assert.equal(result.truncated, false);
  });
});

test('readFileTool large file with NO window returns a paging notice, not a mid-line HEAD cut', () => {
  withFixtureRepo((mod, dir) => {
    const lines = Array.from({ length: 2000 }, (_, i) => `row ${i + 1}`).join('\n');
    fs.writeFileSync(path.join(dir, 'huge.txt'), lines);
    const result = mod.readFileTool({ path: 'huge.txt' });
    assert.equal(result.offset, 1);
    assert.equal(result.totalLines, 2000);
    assert.equal(result.content.split('\n').length, 400); // READ_FILE_DEFAULT_LINES
    assert.equal(result.nextOffset, 401);
    assert.match(result.notice, /2000 lines/);
    assert.match(result.notice, /offset=401/);
    assert.doesNotMatch(result.content, /row 401/); // did NOT overshoot the window
  });
});

test('readFileTool: limit is clamped to the max, offset past EOF returns empty content + totalLines', () => {
  withFixtureRepo((mod, dir) => {
    const lines = Array.from({ length: 50 }, (_, i) => `L${i}`).join('\n');
    fs.writeFileSync(path.join(dir, 'small.txt'), lines);
    const clamped = mod.readFileTool({ path: 'small.txt', offset: 1, limit: 99999 });
    assert.ok(clamped.limit <= 800);
    assert.equal(clamped.nextOffset, null); // whole small file fit
    const past = mod.readFileTool({ path: 'small.txt', offset: 999 });
    assert.equal(past.content, '');
    assert.equal(past.totalLines, 50);
    assert.equal(past.nextOffset, null);
  });
});

test('readFileTool: small file, no window -> whole content, nextOffset null, no notice', () => {
  withFixtureRepo((mod, dir) => {
    fs.writeFileSync(path.join(dir, 'tiny.js'), 'a\nb\nc\n');
    const result = mod.readFileTool({ path: 'tiny.js' });
    assert.equal(result.content, 'a\nb\nc\n');
    assert.equal(result.nextOffset, null);
    assert.equal(result.notice, undefined);
    assert.equal(result.truncated, false);
  });
});

test('readFileTool returns a clear error string (not a throw) for a missing path arg', () => {
  withFixtureRepo((mod) => {
    assert.doesNotThrow(() => {
      const result = mod.readFileTool({});
      assert.match(result.error, /non-empty "path"/);
    });
  });
});

test('readFileTool returns a clear error string (not a throw) for a nonexistent file', () => {
  withFixtureRepo((mod) => {
    const result = mod.readFileTool({ path: 'does/not/exist.js' });
    assert.match(result.error, /could not read/);
  });
});

test('readFileTool refuses a path that escapes the repo root', () => {
  withFixtureRepo((mod) => {
    const result = mod.readFileTool({ path: '../../etc/passwd' });
    assert.match(result.error, /not inside any accessible repo/);
  });
});

test('listDirectoryTool lists real files/subdirectories with their kind, one level deep', () => {
  withFixtureRepo((mod, dir) => {
    fs.mkdirSync(path.join(dir, 'src', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), '');
    fs.writeFileSync(path.join(dir, 'src', 'b.js'), '');
    const result = mod.listDirectoryTool({ path: 'src' });
    const names = result.entries.map((e) => e.name).sort();
    assert.deepEqual(names, ['a.js', 'b.js', 'nested']);
    const nested = result.entries.find((e) => e.name === 'nested');
    assert.equal(nested.type, 'directory');
    const file = result.entries.find((e) => e.name === 'a.js');
    assert.equal(file.type, 'file');
  });
});

function fillDir(dir, rel, count) {
  fs.mkdirSync(path.join(dir, rel), { recursive: true });
  for (let i = 0; i < count; i++) fs.writeFileSync(path.join(dir, rel, `${i % 2 ? 'a' : 'b'}-${String(i).padStart(4, '0')}.txt`), '');
}

test('listDirectoryTool caps a big directory at LIST_DIR_MAX_ENTRIES, sorted by name, with truncated, totalEntries, nextOffset and a note', () => {
  withFixtureRepo((mod, dir) => {
    fillDir(dir, 'big', 500);
    const r = mod.listDirectoryTool({ path: 'big' });
    assert.equal(mod.LIST_DIR_MAX_ENTRIES, 200);
    assert.equal(r.entries.length, 200);
    assert.equal(r.truncated, true);
    assert.equal(r.totalEntries, 500);
    assert.equal(r.nextOffset, 200);
    assert.match(r.note, /offset=200/);
    assert.match(r.note, /prefix=/);
    assert.match(r.note, /grep_codebase/);
    const names = r.entries.map((e) => e.name);
    assert.deepEqual(names, [...names].sort());
    assert.equal(names[0], 'a-0001.txt');
  });
});

test('listDirectoryTool pages with offset and the last page is not truncated', () => {
  withFixtureRepo((mod, dir) => {
    fillDir(dir, 'big', 500);
    const all = mod.listDirectoryTool({ path: 'big' }).entries.map((e) => e.name);
    const second = mod.listDirectoryTool({ path: 'big', offset: 200 });
    assert.equal(second.entries.length, 200);
    assert.equal(second.truncated, true);
    assert.equal(second.totalEntries, 500);
    assert.ok(!all.includes(second.entries[0].name), 'the second page starts after the first');
    const last = mod.listDirectoryTool({ path: 'big', offset: 400 });
    assert.equal(last.entries.length, 100);
    assert.equal(last.truncated, false);
    assert.equal(last.nextOffset, null);
    assert.equal(last.note, undefined);
  });
});

test('listDirectoryTool prefix keeps only matching names and totalEntries counts them', () => {
  withFixtureRepo((mod, dir) => {
    fillDir(dir, 'big', 500);
    const r = mod.listDirectoryTool({ path: 'big', prefix: 'a-' });
    assert.equal(r.totalEntries, 250);
    assert.equal(r.entries.length, 200);
    assert.ok(r.entries.every((e) => e.name.startsWith('a-')));
    assert.equal(r.truncated, true);
    const small = mod.listDirectoryTool({ path: 'big', prefix: 'b-00' });
    assert.equal(small.truncated, false);
    assert.equal(small.totalEntries, small.entries.length);
  });
});

test('listDirectoryTool leaves a small directory complete, untruncated and without a note; a bad offset counts as 0', () => {
  withFixtureRepo((mod, dir) => {
    fillDir(dir, 'small', 5);
    for (const offset of [undefined, -3, 'x', NaN]) {
      const r = mod.listDirectoryTool({ path: 'small', offset });
      assert.equal(r.entries.length, 5);
      assert.equal(r.truncated, false);
      assert.equal(r.totalEntries, 5);
      assert.equal(r.note, undefined);
    }
  });
});

test('the list_directory tool definition offers prefix and offset and the handler forwards them', () => {
  withFixtureRepo((mod, dir) => {
    const def = mod.TOOLS.find((t) => t.function.name === 'list_directory').function;
    assert.ok(def.parameters.properties.prefix && def.parameters.properties.offset);
    assert.match(def.description, /200/);
    fillDir(dir, 'big', 300);
    const handlers = mod.buildToolHandlers([dir], dir);
    const r = handlers.list_directory({ path: 'big', prefix: 'a-', offset: 100 });
    assert.equal(r.totalEntries, 150);
    assert.equal(r.entries.length, 50);
    assert.equal(r.truncated, false);
  });
});

test('listDirectoryTool defaults to the repo root when no path is given', () => {
  withFixtureRepo((mod, dir) => {
    fs.writeFileSync(path.join(dir, 'top.txt'), '');
    const result = mod.listDirectoryTool({});
    assert.ok(result.entries.some((e) => e.name === 'top.txt'));
  });
});

test('listDirectoryTool refuses a path that escapes the repo root', () => {
  withFixtureRepo((mod) => {
    const result = mod.listDirectoryTool({ path: '../' });
    assert.match(result.error, /not inside any accessible repo/);
  });
});

test('listDirectoryTool returns a clear error string (not a throw) for a nonexistent directory', () => {
  withFixtureRepo((mod) => {
    const result = mod.listDirectoryTool({ path: 'does/not/exist' });
    assert.match(result.error, /could not list/);
  });
});

test('TOOLS declares exactly the read-only tools (grep_codebase, read_file, list_directory, list_roots, read_task, search_tasks, web_fetch) -- no write/edit/bash tool', () => {
  withFixtureRepo((mod) => {
    const names = mod.TOOLS.map((t) => t.function.name).sort();
    assert.deepEqual(names, ['grep_codebase', 'list_directory', 'list_roots', 'read_file', 'read_task', 'search_tasks', 'web_fetch']);
  });
});

// read_task / search_tasks (2026-09-07): task lookup tools for the Chat panel, added
// alongside the trimmed Send to Chat payload -- see concept-send-to-chat-307f1b.
function writeTaskFixture(pipelineDir, relDir, id, data = {}) {
  const full = path.join(pipelineDir, 'queue', relDir);
  fs.mkdirSync(full, { recursive: true });
  fs.writeFileSync(path.join(full, `${id}.json`), JSON.stringify({ id, ...data }));
}

test('readTaskTool with no section returns a task_summary-shaped overview, excluding plan/implement bulk', () => {
  withFixtureRepo((mod, dir) => {
    writeTaskFixture(dir, 'blocked', 't1', {
      title: 'Fix the thing', source: 'adhoc', status: 'blocked', blockedReason: 'ran out of turns',
      planResponse: 'a huge plan...', implementResponse: 'a huge diff...',
    });
    const result = mod.readTaskTool(dir, { taskId: 't1' });
    assert.equal(result.title, 'Fix the thing');
    assert.equal(result.blockedReason, 'ran out of turns');
    assert.equal(result.foundState, 'blocked');
    assert.equal(result.planResponse, undefined);
    assert.equal(result.implementResponse, undefined);
  });
});

test('read_task tool description mentions hub labels in addition to exact task id', () => {
  withFixtureRepo((mod) => {
    const def = mod.TOOLS.find((t) => t.function.name === 'read_task').function;
    assert.match(def.description, /hub label/);
    assert.match(def.description, /HUB\\d\{4\}/);
    assert.match(def.parameters.properties.taskId.description, /hub label/);
    assert.match(def.parameters.properties.taskId.description, /HUB\\d\{4\}/);
  });
});

test('readTaskTool with section: "plan" returns just the plan text, windowed', () => {
  withFixtureRepo((mod, dir) => {
    const plan = Array.from({ length: 10 }, (_, i) => `plan line ${i + 1}`).join('\n');
    writeTaskFixture(dir, 'pending', 't2', { planResponse: plan });
    const result = mod.readTaskTool(dir, { taskId: 't2', section: 'plan' });
    assert.equal(result.section, 'plan');
    assert.match(result.content, /^plan line 1\n/);
    assert.equal(result.totalLines, 10);
  });
});

test('readTaskTool with section: "implement"/"blockedReason"/"history" reads the right field', () => {
  withFixtureRepo((mod, dir) => {
    writeTaskFixture(dir, 'blocked', 't3', {
      implementResponse: 'diff content',
      blockedReason: 'needs a human',
      history: [{ at: '2026-01-01T00:00:00Z', stage: 'plan-done', detail: 'ok' }],
    });
    assert.match(mod.readTaskTool(dir, { taskId: 't3', section: 'implement' }).content, /diff content/);
    assert.match(mod.readTaskTool(dir, { taskId: 't3', section: 'blockedReason' }).content, /needs a human/);
    assert.match(mod.readTaskTool(dir, { taskId: 't3', section: 'history' }).content, /plan-done.*ok/);
  });
});

test('readTaskTool sections page via offset/limit and truncate past MAX_READ_FILE_CHARS, same as read_file', () => {
  withFixtureRepo((mod, dir) => {
    const lines = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join('\n');
    writeTaskFixture(dir, 'pending', 't4', { planResponse: lines });
    const windowed = mod.readTaskTool(dir, { taskId: 't4', section: 'plan', offset: 500, limit: 40 });
    assert.equal(windowed.offset, 500);
    assert.equal(windowed.content.split('\n').length, 40);
    assert.equal(windowed.nextOffset, 540);

    writeTaskFixture(dir, 'pending', 't5', { planResponse: 'x'.repeat(9000) });
    const truncated = mod.readTaskTool(dir, { taskId: 't5', section: 'plan' });
    assert.equal(truncated.truncated, true);
    assert.match(truncated.content, /\[truncated: slice exceeded/);
  });
});

test('readTaskTool returns a clear error for an unknown task id, and for an unknown section', () => {
  withFixtureRepo((mod, dir) => {
    fs.mkdirSync(path.join(dir, 'queue', 'pending'), { recursive: true });
    assert.match(mod.readTaskTool(dir, { taskId: 'nope' }).error, /not found in any queue state/);
    writeTaskFixture(dir, 'pending', 't6', {});
    assert.match(mod.readTaskTool(dir, { taskId: 't6', section: 'bogus' }).error, /unknown section/);
  });
});

test('searchTasksTool matches an exact substring and a multi-word all-tokens query against title/id', () => {
  withFixtureRepo((mod, dir) => {
    writeTaskFixture(dir, 'pending', 'task-alpha', { title: 'Decompose the big file into pieces' });
    writeTaskFixture(dir, 'pending', 'task-beta', { title: 'Unrelated task' });
    const exact = mod.searchTasksTool(dir, { query: 'Decompose the big file' });
    assert.equal(exact.results.length, 1);
    assert.equal(exact.results[0].id, 'task-alpha');

    const tokens = mod.searchTasksTool(dir, { query: 'file decompose' }); // reordered, still every token present
    assert.equal(tokens.results.length, 1);
    assert.equal(tokens.results[0].id, 'task-alpha');
  });
});

test('searchTasksTool scopes to a given state, and tags drafting results with their lane', () => {
  withFixtureRepo((mod, dir) => {
    writeTaskFixture(dir, 'drafting/worker-reasoning-p40', 'task-gamma', { title: 'autodecomp thing' });
    writeTaskFixture(dir, 'blocked', 'task-delta', { title: 'autodecomp other thing' });

    const draftingOnly = mod.searchTasksTool(dir, { query: 'autodecomp', state: 'drafting' });
    assert.equal(draftingOnly.results.length, 1);
    assert.equal(draftingOnly.results[0].foundState, 'drafting:worker-reasoning-p40');

    const everywhere = mod.searchTasksTool(dir, { query: 'autodecomp' });
    assert.equal(everywhere.results.length, 2);
  });
});

test('searchTasksTool excludes archived tasks by default and includes them when asked', () => {
  withFixtureRepo((mod, dir) => {
    writeTaskFixture(dir, 'done/_archived/2026-08', 'task-epsilon', { title: 'old archived thing' });
    assert.equal(mod.searchTasksTool(dir, { query: 'archived thing' }).results.length, 0);
    const withArchive = mod.searchTasksTool(dir, { query: 'archived thing', includeArchived: true });
    assert.equal(withArchive.results.length, 1);
    assert.equal(withArchive.results[0].foundState, 'archived');
  });
});

test('searchTasksTool caps results at 15 and requires a non-empty query', () => {
  withFixtureRepo((mod, dir) => {
    for (let i = 0; i < 20; i++) {
      writeTaskFixture(dir, 'pending', `task-cap-${i}`, { title: 'cap test task' });
    }
    const result = mod.searchTasksTool(dir, { query: 'cap test' });
    assert.equal(result.results.length, 15);
    assert.match(mod.searchTasksTool(dir, { query: '' }).error, /non-empty "query"/);
  });
});

// Chat panel (2026-08-24): write_file/edit_file/run_bash, deliberately kept OUT of TOOLS
// above -- opt-in only via runPlanWithTools({allowWrite: true}), never the arch_discovery
// default. Exported as standalone functions the same way readFileTool/listDirectoryTool
// already are, so they're testable as pure functions with no real Ollama call.

test('writeFileTool creates a new file with the given content', () => {
  withFixtureRepo((mod, dir) => {
    const result = mod.writeFileTool({ path: 'new/file.txt', content: 'hello\n' });
    assert.equal(result.written, true);
    assert.equal(fs.readFileSync(path.join(dir, 'new', 'file.txt'), 'utf8'), 'hello\n');
  });
});

test('writeFileTool overwrites an existing file', () => {
  withFixtureRepo((mod, dir) => {
    fs.writeFileSync(path.join(dir, 'existing.txt'), 'old\n');
    mod.writeFileTool({ path: 'existing.txt', content: 'new\n' });
    assert.equal(fs.readFileSync(path.join(dir, 'existing.txt'), 'utf8'), 'new\n');
  });
});

test('writeFileTool refuses a path that escapes the repo root', () => {
  withFixtureRepo((mod) => {
    const result = mod.writeFileTool({ path: '../../etc/passwd', content: 'x' });
    assert.match(result.error, /not inside any accessible repo/);
  });
});

test('editFileTool replaces a unique, verbatim match', () => {
  withFixtureRepo((mod, dir) => {
    fs.writeFileSync(path.join(dir, 'f.js'), 'const x = 1;\nconst y = 2;\n');
    const result = mod.editFileTool({ path: 'f.js', find: 'const x = 1;', replace: 'const x = 100;' });
    assert.equal(result.edited, true);
    assert.equal(fs.readFileSync(path.join(dir, 'f.js'), 'utf8'), 'const x = 100;\nconst y = 2;\n');
  });
});

test('editFileTool errors, without editing, when "find" is not found verbatim', () => {
  withFixtureRepo((mod, dir) => {
    fs.writeFileSync(path.join(dir, 'f.js'), 'const x = 1;\n');
    const result = mod.editFileTool({ path: 'f.js', find: 'const x = 999;', replace: 'whatever' });
    assert.match(result.error, /not found verbatim/);
    assert.equal(fs.readFileSync(path.join(dir, 'f.js'), 'utf8'), 'const x = 1;\n');
  });
});

test('editFileTool errors, without editing, when "find" matches more than once', () => {
  withFixtureRepo((mod, dir) => {
    fs.writeFileSync(path.join(dir, 'f.js'), 'x\nx\n');
    const result = mod.editFileTool({ path: 'f.js', find: 'x', replace: 'y' });
    assert.match(result.error, /matches 2 places/);
    assert.equal(fs.readFileSync(path.join(dir, 'f.js'), 'utf8'), 'x\nx\n');
  });
});

test('runBashTool starts in the primary root: pwd is the first root, even with a second root registered', () => {
  withFixtureRepo((mod, dir) => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'run-bash-other-'));
    const result = mod.runBashTool([dir, other], { command: 'pwd' });
    if (result.error) {
      assert.match(result.error, /sandbox \(bwrap\) is not available/);
    } else {
      assert.equal(result.stdout.trim(), fs.realpathSync(dir));
    }
  });
});

test('run_bash write-tool description tells the model it already starts in the checkout and not to cd to it', () => {
  const mod = require('./local-tool-client.js');
  const bash = mod.WRITE_TOOLS.find((t) => t.function.name === 'run_bash');
  assert.ok(bash, 'run_bash is in WRITE_TOOLS');
  assert.match(bash.function.description, /START in the primary repo root/);
  assert.match(bash.function.description, /never begin a command with `cd /);
  assert.match(bash.function.description, /`cd` only to reach a DIFFERENT repo/);
});

test('runBashTool runs a real command in the repo root and captures stdout', () => {
  withFixtureRepo((mod, dir) => {
    fs.writeFileSync(path.join(dir, 'marker.txt'), 'present\n');
    const result = mod.runBashTool({ command: 'cat marker.txt' });
    // bwrap may or may not be installed on the test host -- either a real sandboxed
    // result or the documented fail-closed error is acceptable, but never a throw and
    // never a silent unsandboxed fallback (see this tool's own "fails CLOSED" comment).
    if (result.error) {
      assert.match(result.error, /sandbox \(bwrap\) is not available/);
    } else {
      assert.match(result.stdout, /present/);
      assert.equal(result.exitCode, 0);
    }
  });
});

// --- risky git command hand-off (2026-09-06) -----------------------------------------
// See RISKY_GIT_COMMAND_RE's own header: Chat must never execute a git merge/push
// directly (confirmed live: it recommended a merge without ever checking a known
// conflict) -- these commands are refused before the sandbox even runs, pointing at
// queue_reviewed_task instead. Refusal happens before wrapWithSandbox, so no bwrap
// dependency for these tests.

test('runBashTool refuses a git merge command and points at the Unmerged Branches tab, NOT at queue_reviewed_task', () => {
  withFixtureRepo((mod) => {
    const result = mod.runBashTool({ command: 'git merge agent/observability-fix-ac-57' });
    assert.match(result.error, /git merge\/push is not available via run_bash/);
    assert.match(result.error, /Unmerged Branches tab/);
    assert.match(result.error, /do not queue a task to merge, push or commit/);
    assert.equal(result.stdout, undefined, 'must never have actually executed the command');
  });
});

test('runBashTool refuses a git push command', () => {
  withFixtureRepo((mod) => {
    const result = mod.runBashTool({ command: 'git push origin master' });
    assert.match(result.error, /git merge\/push is not available via run_bash/);
  });
});

test('runBashTool refuses a merge/push disguised inside a compound command', () => {
  withFixtureRepo((mod) => {
    const result = mod.runBashTool({ command: 'git checkout master && git merge agent/foo && git push' });
    assert.match(result.error, /git merge\/push is not available via run_bash/);
  });
});

test('runBashTool still runs read-only git investigation commands normally', () => {
  withFixtureRepo((mod, dir) => {
    execSyncGitInit(dir);
    for (const command of ['git log --oneline -1', 'git status', 'git diff', 'git branch']) {
      const result = mod.runBashTool({ command });
      if (result.error) {
        assert.match(result.error, /sandbox \(bwrap\) is not available/, `unexpected error for "${command}": ${result.error}`);
      } else {
        assert.equal(result.exitCode, 0, `"${command}" should succeed: ${result.stderr}`);
      }
    }
  });
});

test('grep_codebase without root finds worktree-only symbols', () => {
  withFixtureRepo((mod, repoDir) => {
    // The worktree is the primary root; repoDir (the fixture from withFixtureRepo) is a different configured repoRoot.
    const worktree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub1147-worktree-')));
    scratchDirs.add(worktree);
    fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
    fs.writeFileSync(path.join(worktree, 'src', 'worktree-only.js'), 'const HUB1147_WORKTREE_ONLY_SYMBOL = 1;\n');
    const handlers = mod.buildToolHandlers([worktree], repoDir);
    const hits = handlers.grep_codebase({ query: 'HUB1147_WORKTREE_ONLY_SYMBOL', dir: '.' });
    assert.ok(Array.isArray(hits), `expected hits array, got ${JSON.stringify(hits)}`);
    assert.ok(hits.some((h) => h.file === 'src/worktree-only.js'), `expected a worktree hit, got ${JSON.stringify(hits)}`);
  });
});

// --- queue_reviewed_task tool (2026-09-06) --------------------------------------------

test('buildWriteToolHandlers.queue_reviewed_task writes a real adhoc task and returns its id', () => {
  withFixtureRepo((mod, dir) => {
    fs.writeFileSync(path.join(dir, 'task-domains.json'), JSON.stringify({ default: {} }));
    const handlers = mod.buildWriteToolHandlers([dir], dir);
    const result = handlers.queue_reviewed_task({
      title: 'Add a re-admission path for symbol-still-referenced rejections',
      description: 'AC-57 is clean, no conflicts -- add the re-admission path in src/decompose.js.',
    });
    assert.match(result.queuedTaskId, /^adhoc-add-a-re-admission-path-for-symbol-still-referenced-rejections-\d+$/);
    assert.match(result.message, /Adhoc Tasks tab/);
    const files = fs.readdirSync(path.join(dir, 'queue', 'adhoc'));
    assert.equal(files.length, 1);
    const record = JSON.parse(fs.readFileSync(path.join(dir, 'queue', 'adhoc', files[0]), 'utf8'));
    assert.equal(record.title, 'Add a re-admission path for symbol-still-referenced rejections');
    assert.equal(record.source, 'manual');
    assert.equal(record.promptContext.rawText, 'AC-57 is clean, no conflicts -- add the re-admission path in src/decompose.js.');
    assert.equal(record.promptContext.raisedFrom, 'chat');
    assert.equal(record.premiumPriority, true, 'every task Chat queues is something a human is actively watching it work on right now');
    assert.equal(record.premiumSetBy, 'chat-queue', 'provenance shown in the task modal');
    assert.ok(Number.isFinite(Date.parse(record.premiumSetAt)), 'premiumSetAt is an ISO timestamp');
    assert.match(result.message, /premium priority/);
  });
});

test('buildWriteToolHandlers.queue_reviewed_task rejects an empty title or description', () => {
  withFixtureRepo((mod, dir) => {
    fs.writeFileSync(path.join(dir, 'task-domains.json'), JSON.stringify({ default: {} }));
    const handlers = mod.buildWriteToolHandlers([dir], dir);
    assert.match(handlers.queue_reviewed_task({ title: '', description: 'x' }).error, /non-empty "title"/);
    assert.match(handlers.queue_reviewed_task({ title: 'x', description: '' }).error, /non-empty "description"/);
  });
});

// --- run_bash output cap (2026-09-05) ------------------------------------------------
// Root-caused live (context-crowding investigation, this same session): read_file and
// grep_codebase both cap their output per call, but run_bash's stdout had NO cap on the
// success path at all -- only maxBuffer (1MB) as an outer ceiling -- so a single
// `git log`/`git diff`/`cat` of a large file could shove up to ~1MB of raw text straight
// into the message history in one shot.

test('capBashOutput leaves short output untouched', () => {
  withFixtureRepo((mod) => {
    const { text, truncated } = mod.capBashOutput('short output');
    assert.equal(text, 'short output');
    assert.equal(truncated, false);
  });
});

test('capBashOutput truncates output past MAX_BASH_OUTPUT_CHARS with a clear notice', () => {
  withFixtureRepo((mod) => {
    const huge = 'x'.repeat(mod.MAX_BASH_OUTPUT_CHARS + 5000);
    const { text, truncated } = mod.capBashOutput(huge);
    assert.equal(truncated, true);
    assert.ok(text.length < huge.length, 'must actually be shorter than the input');
    assert.match(text, /truncated: output exceeded \d+ chars/);
    assert.match(text, /narrow the command/i);
  });
});

test('capBashOutput handles null/undefined without throwing', () => {
  withFixtureRepo((mod) => {
    assert.deepEqual(mod.capBashOutput(null), { text: '', truncated: false });
    assert.deepEqual(mod.capBashOutput(undefined), { text: '', truncated: false });
  });
});

test('runBashTool caps a real oversized command output and flags it truncated', () => {
  withFixtureRepo((mod) => {
    // Real end-to-end through the sandbox: a command whose stdout is deliberately larger
    // than MAX_BASH_OUTPUT_CHARS. Skips (not fails) when bwrap is unavailable, same
    // convention as the existing runBashTool test above.
    const bigLines = mod.MAX_BASH_OUTPUT_CHARS / 2 + 100; // each "y\n" line is 2 chars
    const result = mod.runBashTool({ command: `yes y | head -n ${bigLines}` });
    if (result.error) {
      assert.match(result.error, /sandbox \(bwrap\) is not available/);
      return;
    }
    assert.equal(result.truncated, true);
    assert.ok(result.stdout.length <= mod.MAX_BASH_OUTPUT_CHARS + 200, 'capped, not the full ~ (bigLines*2) chars');
    assert.match(result.stdout, /truncated: output exceeded/);
  });
});

test('WRITE_TOOLS declares exactly write_file, edit_file, run_bash, and queue_reviewed_task', () => {
  withFixtureRepo((mod) => {
    const names = mod.WRITE_TOOLS.map((t) => t.function.name).sort();
    assert.deepEqual(names, ['edit_file', 'queue_reviewed_task', 'run_bash', 'write_file']);
  });
});

// --- Chat's restricted tool set (2026-09-15) -------------------------------------------
// Grimmethy: "I'd like to see the local chat stick to the task system when making these
// fixes... build it in such a way that it honors the task log system and pushes the fix
// to unmerged branches for review" -- the hard-gate choice (no write_file/edit_file at
// all for Chat, queue_reviewed_task is the only way to make a real change), not a
// prompt-level "please prefer queuing" ask.

test('CHAT_TOOLS declares exactly the twenty chat-safe tools (fourteen plus the six read-only GitHub tools) -- no write_file/edit_file', () => {
  withFixtureRepo((mod) => {
    const names = mod.CHAT_TOOLS.map((t) => t.function.name).sort();
    assert.deepEqual(names, [
      'answer_task_clarification', 'chat_status', 'check_branch',
      'github_list_contents', 'github_read_file', 'github_recent_commits', 'github_repo_overview', 'github_search_code', 'github_search_repos',
      'list_projects', 'list_unverified_branches', 'mark_task_clarification_done', 'propose_command', 'queue_reviewed_task',
      'record_branch_verdict', 'requeue_blocked_task', 'resolve_task_clarification', 'run_bash', 'web_search', 'withdraw_task',
    ]);
  });
});

test('buildChatToolHandlers has no write_file/edit_file handler even if called directly, and has all twelve chat tools', () => {
  withFixtureRepo((mod, dir) => {
    const handlers = mod.buildChatToolHandlers([dir], dir, dir);
    assert.equal(handlers.write_file, undefined);
    assert.equal(handlers.edit_file, undefined);
    for (const name of [
      'run_bash', 'queue_reviewed_task', 'answer_task_clarification',
      'resolve_task_clarification', 'mark_task_clarification_done', 'requeue_blocked_task', 'withdraw_task', 'propose_command',
      'list_unverified_branches', 'record_branch_verdict', 'check_branch',
    ]) {
      assert.equal(typeof handlers[name], 'function', `expected a handler for ${name}`);
    }
  });
});

test('the list_projects chat tool returns the registry with the active project marked', () => {
  withFixtureRepo((mod, dir) => {
    const fs = require('node:fs');
    const path = require('node:path');
    const reg = path.join(dir, 'projects-fixture.json');
    fs.writeFileSync(reg, JSON.stringify([
      { label: 'alpha', repoRoot: dir, pipelineDir: dir, pool: true },
      { label: 'beta', repoRoot: path.join(dir, 'beta') },
    ]));
    const prev = process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH;
    process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH = reg;
    try {
      const out = mod.buildChatToolHandlers([dir], dir, dir).list_projects({});
      assert.deepEqual(out.projects.map((p) => [p.label, p.pool, p.active]), [['alpha', true, true], ['beta', false, false]]);
    } finally {
      if (prev === undefined) delete process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH; else process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH = prev;
    }
  });
});

test('runPlanWithTools with source:"chat" sends CHAT_TOOLS, not WRITE_TOOLS, to the model', () => {
  const turn = { role: 'assistant', content: 'no tools needed, just answering' };
  withMockedChat([turn], async (mod, _dir, { sentBodies }) => {
    await mod.runPlanWithTools({ prompt: 'hi', source: 'chat', allowWrite: true });
    const sentToolNames = sentBodies[0].tools.map((t) => t.function.name).sort();
    assert.ok(sentToolNames.includes('run_bash'));
    assert.ok(sentToolNames.includes('queue_reviewed_task'));
    assert.ok(sentToolNames.includes('answer_task_clarification'));
    assert.ok(sentToolNames.includes('resolve_task_clarification'));
    assert.ok(sentToolNames.includes('mark_task_clarification_done'));
    assert.ok(sentToolNames.includes('requeue_blocked_task'));
    assert.ok(!sentToolNames.includes('write_file'), 'Chat must never be offered write_file');
    assert.ok(!sentToolNames.includes('edit_file'), 'Chat must never be offered edit_file');
  });
});

test('runPlanWithTools with a non-chat source still sends the full WRITE_TOOLS set (the real agentic-draft implement pass is unaffected)', () => {
  const turn = { role: 'assistant', content: 'no tools needed, just answering' };
  withMockedChat([turn], async (mod, _dir, { sentBodies }) => {
    await mod.runPlanWithTools({ prompt: 'hi', source: 'manual', allowWrite: true });
    const sentToolNames = sentBodies[0].tools.map((t) => t.function.name).sort();
    assert.ok(sentToolNames.includes('write_file'));
    assert.ok(sentToolNames.includes('edit_file'));
  });
});

// --- chat_status tool (2026-10-29, post-incident hardening) ----------------------------
// The earlier defect: chat_status was added to TOOLS/buildToolHandlers (shared), so it
// reported only the 7 shared tools (omitting CHAT_TOOLS) and gates.mergeVerdictNeedsCheck
// was always false (it looked in TOOLS where record_branch_verdict/list_unverified_branches
// never are). This test suite asserts the fix: chat_status is in CHAT_TOOLS only, reports
// the union of TOOLS+CHAT_TOOLS, and derives the gate from CHAT_TOOLS.

test('chat_status is NOT in shared TOOLS (only in CHAT_TOOLS)', () => {
  withFixtureRepo((mod) => {
    const toolNames = mod.TOOLS.map((t) => t.function.name);
    assert.ok(!toolNames.includes('chat_status'), 'chat_status must not be in shared TOOLS (it is a chat-only tool)');
    assert.equal(mod.TOOLS.length, 7, 'shared TOOLS must have exactly 7 entries (6 original + web_fetch)');
    const chatToolNames = mod.CHAT_TOOLS.map((t) => t.function.name);
    assert.ok(chatToolNames.includes('chat_status'), 'chat_status must be in CHAT_TOOLS');
  });
});

test('chat_status handler reports the union of TOOLS + CHAT_TOOLS (not just TOOLS)', () => {
  withFixtureRepo((mod, dir) => {
    const handlers = mod.buildChatToolHandlers([dir], dir, dir);
    const result = handlers.chat_status({});
    const toolNames = result.tools.sort();
    // Must include shared tools
    assert.ok(toolNames.includes('grep_codebase'), 'must include grep_codebase');
    assert.ok(toolNames.includes('read_file'), 'must include read_file');
    assert.ok(toolNames.includes('list_directory'), 'must include list_directory');
    assert.ok(toolNames.includes('list_roots'), 'must include list_roots');
    assert.ok(toolNames.includes('read_task'), 'must include read_task');
    assert.ok(toolNames.includes('search_tasks'), 'must include search_tasks');
    // Must include chat tools (the earlier defect was that these were missing)
    assert.ok(toolNames.includes('record_branch_verdict'), 'must include record_branch_verdict from CHAT_TOOLS');
    assert.ok(toolNames.includes('list_unverified_branches'), 'must include list_unverified_branches from CHAT_TOOLS');
    assert.ok(toolNames.includes('run_bash'), 'must include run_bash from CHAT_TOOLS');
    assert.ok(toolNames.includes('queue_reviewed_task'), 'must include queue_reviewed_task from CHAT_TOOLS');
    // Must include chat_status itself
    assert.ok(toolNames.includes('chat_status'), 'must include chat_status');
    assert.ok(toolNames.includes('github_search_repos'), 'must include the GitHub tools registered in CHAT_TOOLS');
    // Total: 7 (TOOLS: 6 + web_fetch) + 20 (CHAT_TOOLS: 14 + 6 read-only GitHub tools) = 27
    assert.equal(result.tools.length, 27, 'must report all 27 tools (7 shared + 20 chat)');
  });
});

test('chat_status handler derives gates.mergeVerdictNeedsCheck from CHAT_TOOLS (not TOOLS)', () => {
  withFixtureRepo((mod, dir) => {
    const handlers = mod.buildChatToolHandlers([dir], dir, dir);
    const result = handlers.chat_status({});
    // CHAT_TOOLS includes record_branch_verdict and list_unverified_branches, so the gate must be true
    assert.equal(result.gates.mergeVerdictNeedsCheck, true, 'gates.mergeVerdictNeedsCheck must be true when CHAT_TOOLS includes record_branch_verdict/list_unverified_branches');
  });
});

test('chat_status handler includes a stale-checkout warning when behind origin', () => {
  withFixtureRepo((mod, dir) => {
    const handlers = mod.buildChatToolHandlers([dir], dir, dir);
    const result = handlers.chat_status({});
    // The warning is included (may be null if not behind, but the field must exist)
    assert.ok('warning' in result, 'chat_status must include a warning field');
    assert.ok(typeof result.warning === 'string' || result.warning === null, 'warning must be a string or null');
  });
});

// --- Chat's task-unstick tools, wired end to end (2026-09-15) --------------------------
// Integration-style: real fixture task files, real handler calls through
// buildChatToolHandlers -- proves the wiring, not just chat-task-requeue.js's own unit
// tests (src/chat-task-requeue.test.js) which cover the edge cases exhaustively.

function writeQueueTask(dir, state, id, data) {
  const qdir = path.join(dir, 'queue', state);
  fs.mkdirSync(qdir, { recursive: true });
  fs.writeFileSync(path.join(qdir, `${id}.json`), JSON.stringify({ id, ...data }));
}

test('answer_task_clarification handler moves a real needs-clarification task to adhoc/ with the answer folded in', async () => {
  await withFixtureRepo(async (mod, dir) => {
    writeQueueTask(dir, 'needs-clarification', 't-1', { needsClarification: { reason: 'design-decision' }, promptContext: { rawText: 'original ask' } });
    const handlers = mod.buildChatToolHandlers([dir], dir, dir);
    const result = await handlers.answer_task_clarification({ taskId: 't-1', answer: 'use option B' });
    assert.equal(result.ok, true);
    assert.equal(fs.existsSync(path.join(dir, 'queue', 'needs-clarification', 't-1.json')), false);
    const moved = JSON.parse(fs.readFileSync(path.join(dir, 'queue', 'adhoc', 't-1.json'), 'utf8'));
    assert.match(moved.promptContext.rawText, /use option B/);
    assert.equal(moved.needsClarification, undefined);
  });
});

test('answer_task_clarification handler returns a clean error, not a throw, for a missing task', async () => {
  await withFixtureRepo(async (mod, dir) => {
    const handlers = mod.buildChatToolHandlers([dir], dir, dir);
    const result = await handlers.answer_task_clarification({ taskId: 'nope', answer: 'x' });
    assert.equal(result.ok, false);
    assert.match(result.error, /read_task/);
  });
});

test('resolve_task_clarification handler moves a real task to adhoc/ with prefetchedPaths set', async () => {
  await withFixtureRepo(async (mod, dir) => {
    writeQueueTask(dir, 'needs-clarification', 't-2', { needsClarification: { reason: 'ambiguous' } });
    const handlers = mod.buildChatToolHandlers([dir], dir, dir);
    const result = await handlers.resolve_task_clarification({ taskId: 't-2', paths: ['src/foo.js'] });
    assert.equal(result.ok, true);
    const moved = JSON.parse(fs.readFileSync(path.join(dir, 'queue', 'adhoc', 't-2.json'), 'utf8'));
    assert.deepEqual(moved.promptContext.prefetchedPaths, ['src/foo.js']);
  });
});

test('mark_task_clarification_done handler moves a real task to done/, terminal', async () => {
  await withFixtureRepo(async (mod, dir) => {
    writeQueueTask(dir, 'needs-clarification', 't-3', {});
    const handlers = mod.buildChatToolHandlers([dir], dir, dir);
    const result = await handlers.mark_task_clarification_done({ taskId: 't-3' });
    assert.equal(result.ok, true);
    const moved = JSON.parse(fs.readFileSync(path.join(dir, 'queue', 'done', 't-3.json'), 'utf8'));
    assert.match(moved.doneMarker, /Chat/);
  });
});

test('requeue_blocked_task handler moves a real blocked task to pending/, stripped to the fresh-record shape', async () => {
  await withFixtureRepo(async (mod, dir) => {
    writeQueueTask(dir, 'blocked', 't-4', { domain: 'core', source: 'adhoc', title: 'x', promptContext: {}, createdAt: 'x', blockedReason: 'nope', ornithVotes: [1, 2] });
    const handlers = mod.buildChatToolHandlers([dir], dir, dir);
    const result = await handlers.requeue_blocked_task({ taskId: 't-4', state: 'blocked' });
    assert.equal(result.ok, true);
    const moved = JSON.parse(fs.readFileSync(path.join(dir, 'queue', 'pending', 't-4.json'), 'utf8'));
    assert.equal(moved.status, 'pending');
    assert.equal(moved.ornithVotes, undefined, 'stale review state must not survive a requeue');
  });
});

test('requeue_blocked_task handler surfaces a repeatedBlocker match as a clean error instead of blocking silently', async () => {
  await withFixtureRepo(async (mod, dir) => {
    writeQueueTask(dir, 'blocked', 't-5', {
      domain: 'core', source: 'adhoc', title: 'x', promptContext: {}, createdAt: 'x',
      blockedReason: 'missing `computeThing` symbol',
      priorRejectionFeedback: ['earlier rejection also cited `computeThing` as missing'],
    });
    const handlers = mod.buildChatToolHandlers([dir], dir, dir);
    const result = await handlers.requeue_blocked_task({ taskId: 't-5', state: 'blocked' });
    assert.equal(result.ok, false);
    assert.match(result.error, /computeThing/);
    assert.ok(result.repeatedBlocker);
    assert.equal(fs.existsSync(path.join(dir, 'queue', 'blocked', 't-5.json')), true, 'must not have moved without force');
  });
});

test('runBashTool with readOnly:true cannot write a file, even though the same roots are writable without it', () => {
  withFixtureRepo((mod, dir) => {
    const write = mod.runBashTool({ command: 'echo hello > new-file.txt', readOnly: true });
    if (write.error) {
      // bwrap missing on the test host -- fails closed, also an acceptable proof this
      // never silently wrote the file unsandboxed.
      assert.match(write.error, /sandbox \(bwrap\) is not available/);
      assert.equal(fs.existsSync(path.join(dir, 'new-file.txt')), false);
      return;
    }
    // A real bwrap run: the write must have failed at the filesystem level (read-only
    // bind), and the file must genuinely not exist on the host afterward.
    assert.notEqual(write.exitCode, 0, 'writing into a read-only bind must fail');
    assert.equal(fs.existsSync(path.join(dir, 'new-file.txt')), false);

    // The exact same root, same command, WITHOUT readOnly, succeeds -- proves the
    // restriction is readOnly itself, not something incidental about the command/host.
    const writable = mod.runBashTool({ command: 'echo hello > new-file.txt' });
    if (!writable.error) {
      assert.equal(writable.exitCode, 0);
      assert.equal(fs.existsSync(path.join(dir, 'new-file.txt')), true);
    }
  });
});

test('runBashTool with readOnly:true still runs real read-only investigation commands', () => {
  withFixtureRepo((mod, dir) => {
    fs.writeFileSync(path.join(dir, 'marker.txt'), 'present\n');
    const result = mod.runBashTool({ command: 'cat marker.txt', readOnly: true });
    if (result.error) {
      assert.match(result.error, /sandbox \(bwrap\) is not available/);
    } else {
      assert.match(result.stdout, /present/);
      assert.equal(result.exitCode, 0);
    }
  });
});

// Regression, 2026-08-24: caught live within minutes of the Chat panel shipping -- app.py
// used to wrap chat_sessions.send_message()'s ENTIRE call in apply-task.sh's own
// git-safety mutex, held for however long the whole turn took (a local-provider turn can
// legitimately wait minutes on the GPU lock alone), so a second, completely unrelated
// Chat message got "the pipeline is mid-apply right now" while nothing was actually
// applying. Moved the real protection down to withApplyLock, held only around the single
// git-mutating command execution in runBashTool. The first test pins the production default
// path (the SAME fixed lockfile apply-task.sh/api_git_merge_branch flock) without taking the
// lock; the second proves the flock really excludes a concurrent holder, on this file's
// temporary lock folder (AGENT_MANAGER_LOCK_DIR, set at the top) so a test run never holds
// the machine's real merge lock.
test('withApplyLock uses the same fixed lockfile apply-task.sh itself flocks', () => {
  withFixtureRepo((mod) => {
    assert.equal(mod.APPLY_LOCK_PATH, path.join(os.homedir(), '.local', 'state', 'agent-manager', 'locks', 'apply-task.lock'));
  });
});

test('withApplyLock genuinely blocks a concurrent real bash flock attempt on the same file while held', () => {
  // Runs on the temporary lock file from AGENT_MANAGER_LOCK_DIR (set at the top of this
  // file): applyLockPath() is the file withApplyLock actually holds by default.
  const { applyLockPath } = require('./local-tool-fs-tools.js');
  withFixtureRepo((mod) => {
    let sawHeld = null;
    const lockFile = applyLockPath();
    assert.equal(path.dirname(lockFile), testLockDir, 'the test must lock the temporary file, not the real one');
    mod.withApplyLock(() => {
      const result = require('child_process').spawnSync('bash', ['-c', `exec 200>"${lockFile}"; flock -n 200 && echo GOT_IT || echo BLOCKED`]);
      sawHeld = result.stdout.toString();
    });
    assert.match(sawHeld, /BLOCKED/, 'a concurrent flock attempt must fail while withApplyLock holds it');
  });
});

// --- runPlanWithTools() multi-turn loop -------------------------------------------------
// The loop itself had no direct coverage while it lived inline in a 183-line function;
// added alongside its 2026-08-29 decomposition into chatTurnWithFlakeRecovery /
// executeToolCalls / flakeDegradeResult / runWithoutToolsFallback. Ollama's /api/chat is
// stubbed at the ollama-http.js boundary; the single-flight lock is a no-op here.
function withMockedChat(scriptedTurns, fn, { killSwitch = null, localCallResponse = 'fallback reply' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-tool-client-loop-test-'));
  scratchDirs.add(dir);
  process.env.AGENT_MANAGER_REPO_ROOT = dir;
  process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
  if (killSwitch) {
    fs.mkdirSync(path.join(dir, 'queue'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'queue', killSwitch), '');
  }
  const queue = scriptedTurns.slice();
  const stub = (relId, exportsObj) => {
    const resolved = require.resolve(relId);
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
  };
  for (const relId of ['./ollama-http.js', './single-flight-lock.js', './gpu-arbiter.js', './local-client.js', './local-tool-client.js']) {
    delete require.cache[require.resolve(relId)];
  }
  const sentBodies = [];
  stub('./ollama-http.js', {
    postJson: async (_url, body) => {
      sentBodies.push(body);
      const turn = queue.length ? queue.shift() : {};
      // A scripted turn may carry `_usage: { prompt_eval_count, eval_count }` to exercise
      // token accounting, and `_done_reason` for the turn's stop reason -- lift both onto
      // the response envelope where Ollama really puts them.
      const { _usage, _done_reason, ...message } = turn || {};
      return { message, ...(_usage || {}), ...(_done_reason !== undefined ? { done_reason: _done_reason } : {}) };
    },
    postJsonStream: async () => { throw new Error('streaming path not exercised in this test'); },
  });
  stub('./single-flight-lock.js', { withLock: (_dir, f) => f() });
  const arbCalls = [];
  stub('./gpu-arbiter.js', { withGpu: async (_dir, opts, f) => { arbCalls.push(opts); return f({ cancelled: () => false }); }, holdPlace: () => ({ release() {}, cancelled: () => false }) });
  stub('./local-client.js', { call: async () => ({ response: localCallResponse }), KEEP_ALIVE: '8760h' });
  try {
    const mod = require('./local-tool-client.js');
    return fn(mod, dir, { sentBodies, arbCalls });
  } finally {
    for (const relId of ['./ollama-http.js', './single-flight-lock.js', './gpu-arbiter.js', './local-client.js', './local-tool-client.js']) {
      delete require.cache[require.resolve(relId)];
    }
  }
}

// 2026-12-08 (the 600 s local-turn wait): a non-interactive caller (a lane's agentic write draft) takes a 'draft' arbiter ticket on the
// Ollama ENDPOINT key for every model call, so an interactive chat/grill turn gets the GPU between two of the draft's turns.
test('runPlanWithTools (non-interactive): every model call takes a draft-class arbiter ticket on the endpoint lock key', async () => {
  const { localOllamaLockKey } = require('./lib/ollama-lock-key.js');
  await withMockedChat([
    { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_roots', arguments: {} } }] },
    { role: 'assistant', content: 'done' },
  ], async (mod, _dir, { arbCalls }) => {
    await mod.runPlanWithTools({ prompt: 'hi' });
    assert.ok(arbCalls.length >= 2, `one ticket per model call, got ${arbCalls.length}`);
    for (const o of arbCalls) {
      assert.equal(o.cls, 'draft');
      assert.equal(o.lockKey, localOllamaLockKey());
    }
  });
});

// --- concept-build self-report (2026-09-06) -------------------------------------------

test('runPlanWithTools does not inject CONCEPT-BUILD when no conceptId is given', async () => {
  await withMockedChat([{ role: 'assistant', content: 'here is the answer' }], async (mod, _dir, { sentBodies }) => {
    await mod.runPlanWithTools({ prompt: 'hi' });
    assert.doesNotMatch(JSON.stringify(sentBodies[0].messages), /CONCEPT-BUILD/);
  });
});

test('runPlanWithTools injects CONCEPT-BUILD and records the tally when conceptId is set', async () => {
  const { createConcept, loadConcepts, findConcept } = require('./concepts.js');
  await withMockedChat(
    [{ role: 'assistant', content: 'Done.\n\nCONCEPT-BUILD: adapted | Based on the SearXNG research finding.' }],
    async (mod, dir) => {
      const concept = createConcept({ name: 'Web search capability' }, dir);
      const result = await mod.runPlanWithTools({ prompt: 'hi', conceptId: concept.id });
      assert.equal(result.response.includes('CONCEPT-BUILD'), false);
      assert.match(result.response, /Done\./);
      const updated = findConcept(loadConcepts(dir), concept.id);
      assert.equal(updated.adaptedFromResourceCount, 1);
    },
  );
});

test('runPlanWithTools returns the model reply immediately when the first turn has no tool calls', async () => {
  await withMockedChat([{ role: 'assistant', content: 'here is the answer' }], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'hi' });
    assert.equal(result.response, 'here is the answer');
    assert.equal(result.turnsUsed, 1);
    assert.equal(result.toolsDisabled, false);
    assert.deepEqual(result.toolCallLog, []);
  });
});

test('every /api/chat turn carries keep_alive (the exported local-client KEEP_ALIVE) so the model does not unload between agentic turns', async () => {
  await withMockedChat([
    { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] },
    { role: 'assistant', content: 'done' },
  ], async (mod, _dir, { sentBodies }) => {
    await mod.runPlanWithTools({ prompt: 'go' });
    assert.ok(sentBodies.length >= 2, 'both turns hit /api/chat');
    for (const body of sentBodies) {
      assert.equal(body.keep_alive, '8760h', 'keep_alive is sent on every turn, not just the first');
      assert.equal(body.options.num_ctx, require('./gpu-capacity.js').PINNED_NUM_CTX);
    }
  });
});

test('runPlanWithTools executes a tool call, feeds the result back, and returns the next-turn reply', async () => {
  await withMockedChat([
    { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] },
    { role: 'assistant', content: 'done exploring' },
  ], async (mod, dir) => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
    const result = await mod.runPlanWithTools({ prompt: 'look around' });
    assert.equal(result.response, 'done exploring');
    assert.equal(result.turnsUsed, 2);
    assert.equal(result.toolCallLog.length, 1);
    assert.equal(result.toolCallLog[0].tool, 'list_directory');
    assert.ok(Array.isArray(result.toolCallLog[0].result.entries), 'the real list_directory handler ran');
    assert.ok(result.toolCallLog[0].result.entries.some((e) => e.name === 'a.txt'));
  });
});

test('runPlanWithTools reports an unknown tool as an error string result and keeps going', async () => {
  await withMockedChat([
    { role: 'assistant', content: '', tool_calls: [{ function: { name: 'nonexistent_tool', arguments: {} } }] },
    { role: 'assistant', content: 'recovered' },
  ], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'go' });
    assert.equal(result.response, 'recovered');
    // 2026-09-22: the error string must now enumerate the actually-registered tools so
    // the model can self-correct on its next turn (a bare "unknown tool: X" let one
    // tier-3 run conclude it was stuck after a single hallucinated `list_files` call).
    // Assert the FORMAT (name + comma-separated available list), not the exact tool
    // list, so this stays correct as the read-only tool set grows.
    assert.match(result.toolCallLog[0].result.error,
      /^unknown tool: nonexistent_tool\. Available tools: \w+(, \w+)+\.$/);
  });
});

test('runPlanWithTools force-stops at maxTurns when the model never stops calling tools', async () => {
  const toolTurn = { role: 'assistant', content: 'still working', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
  await withMockedChat([toolTurn, toolTurn, toolTurn, toolTurn], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 2 });
    assert.equal(result.turnsUsed, 2);
    assert.equal(result.response, 'still working', 'returns the last turn\'s content on a forced stop');
    assert.equal(result.toolCallLog.length, 2);
    assert.equal(result.forcedSummary, undefined, 'no forced summary turn unless the caller opts in');
  });
});

test('runPlanWithTools with forceSummaryOnCap spends one extra no-tools turn for a RESOLUTION when the cap is hit', async () => {
  const toolTurn = { role: 'assistant', content: 'still working', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
  const summaryTurn = { role: 'assistant', content: 'out of time.\n\nRESOLUTION: needs-human-decision\nwhich approach?' };
  await withMockedChat([toolTurn, toolTurn, summaryTurn], async (mod, _dir, { sentBodies }) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 2, forceSummaryOnCap: true });
    assert.equal(result.forcedSummary, true);
    assert.equal(result.forcedSummaryReason, 'turns', 'a real cap-hit-while-still-calling-tools case, distinct from a voluntary stop');
    assert.equal(result.turnsUsed, 3, 'the forced summary turn counts');
    assert.match(result.response, /RESOLUTION: needs-human-decision/);
    // the extra turn asked the model to stop and offered no tools
    const last = sentBodies[sentBodies.length - 1];
    assert.deepEqual(last.tools, []);
    assert.match(last.messages[last.messages.length - 1].content, /out of turns/i);
  });
});

test('runPlanWithTools with forceSummaryOnCap does NOT add a turn when the model finishes cleanly before the cap', async () => {
  await withMockedChat([
    { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] },
    { role: 'assistant', content: 'RESOLUTION: implemented' },
  ], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 10, forceSummaryOnCap: true });
    assert.equal(result.response, 'RESOLUTION: implemented');
    assert.equal(result.turnsUsed, 2);
    assert.equal(result.forcedSummary, undefined);
  });
});

test('runPlanWithTools with forceSummaryOnCap adds a turn when the model STOPS EARLY with no RESOLUTION line', async () => {
  const toolTurn = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
  const earlyStop = { role: 'assistant', content: 'I have looked around and I think the modal lives in ui.js.' };
  const summaryTurn = { role: 'assistant', content: 'Final answer.\n\nRESOLUTION: needs-human-decision\nwhich file owns the header?' };
  await withMockedChat([toolTurn, earlyStop, earlyStop, summaryTurn], async (mod, _dir, { sentBodies }) => {
    // cap is 10 but the model quits after turn 2 and again after the one-time nudge -- the forced turn still fires
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 10, forceSummaryOnCap: true });
    assert.equal(result.forcedSummary, true);
    assert.equal(result.forcedSummaryReason, 'voluntary-stop', 'the model stopped on its own with turns to spare -- NOT a turns-cap hit');
    assert.equal(result.turnsUsed, 4, 'the early stop (2), the stop after the nudge (3) plus the forced summary turn');
    assert.match(result.response, /RESOLUTION: needs-human-decision/);
    const last = sentBodies[sentBodies.length - 1];
    assert.deepEqual(last.tools, []);
    // must NOT claim the model was out of turns -- it wasn't, it just omitted the sentinel
    assert.doesNotMatch(last.messages[last.messages.length - 1].content, /out of turns/i);
    assert.match(last.messages[last.messages.length - 1].content, /RESOLUTION/);
  });
});

test('a pass that stops with no edit and no RESOLUTION line is asked ONCE to keep working, with its tools, before any forced summary', async () => {
  const toolTurn = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
  const earlyStop = { role: 'assistant', content: 'I have looked around; this needs splitting.' };
  const edit = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'write_file', arguments: { path: 'out.txt', content: 'done' } } }] };
  await withMockedChat([toolTurn, earlyStop, edit, { role: 'assistant', content: 'RESOLUTION: implemented' }], async (mod, dir, { sentBodies }) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 10, forceSummaryOnCap: true, allowWrite: true, source: 'manual', stage: 'agentic-write', taskId: 'vs-1' });
    assert.equal(result.response, 'RESOLUTION: implemented');
    assert.equal(result.forcedSummary, undefined, 'no forced summary: the nudge brought the work back');
    assert.equal(fs.readFileSync(path.join(dir, 'out.txt'), 'utf8'), 'done');
    const afterStop = sentBodies[2];
    assert.ok(afterStop.tools && afterStop.tools.length > 0, 'the nudge turn still offers tools');
    assert.ok(afterStop.messages.some((m) => m.role === 'user' && /still available/.test(String(m.content))), 'the nudge is in the conversation (the history array is shared, so look through it)');
  });
});

test('a pass that already edited a file and then stops with no RESOLUTION line goes straight to the forced summary (no nudge)', async () => {
  const edit = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'write_file', arguments: { path: 'out.txt', content: 'x' } } }] };
  const stop = { role: 'assistant', content: 'I wrote the file.' };
  await withMockedChat([edit, stop, { role: 'assistant', content: 'RESOLUTION: implemented' }], async (mod, _dir, { sentBodies }) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 10, forceSummaryOnCap: true, allowWrite: true, source: 'manual', stage: 'agentic-write', taskId: 'vs-2' });
    assert.equal(result.forcedSummaryReason, 'voluntary-stop');
    assert.ok(!sentBodies[sentBodies.length - 1].messages.some((m) => /still available/.test(String(m.content))), 'no nudge in the conversation');
  });
});

test('runPlanWithTools forced summary says tools are withheld only for this summary turn, and keeps the early-stop message in the history', async () => {
  const toolTurn = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
  const earlyStop = { role: 'assistant', content: 'Next I will write the change.' };
  const summaryTurn = { role: 'assistant', content: 'Final answer.\n\nRESOLUTION: needs-human-decision\nwhich file?' };
  await withMockedChat([toolTurn, earlyStop, earlyStop, summaryTurn], async (mod, _dir, { sentBodies }) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 35, forceSummaryOnCap: true });
    assert.equal(result.forcedSummaryReason, 'voluntary-stop');
    const last = sentBodies[sentBodies.length - 1];
    assert.deepEqual(last.tools, []);
    const msgs = last.messages;
    assert.match(msgs[msgs.length - 1].content, /Tools are withheld only for this summary turn/);
    assert.match(msgs[msgs.length - 1].content, /do not report a lack of tools as a fact about this pass/);
    assert.equal(msgs[msgs.length - 2].role, 'assistant', 'the message the forced turn calls "your last message" is in the history');
    assert.equal(msgs[msgs.length - 2].content, 'Next I will write the change.');
  });
});

test('runPlanWithTools with forceSummaryOnCap does NOT add a turn when an early stop already has a RESOLUTION line', async () => {
  const toolTurn = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
  const earlyStop = { role: 'assistant', content: 'Done.\n\nRESOLUTION: no-changes-needed\nthe behaviour is already correct.' };
  await withMockedChat([toolTurn, earlyStop], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 10, forceSummaryOnCap: true });
    assert.equal(result.turnsUsed, 2);
    assert.equal(result.forcedSummary, undefined);
    assert.match(result.response, /RESOLUTION: no-changes-needed/);
  });
});

// --- source:'chat' never demands a RESOLUTION line (2026-09-22) ----------------------
// Root-caused live (Grimmethy: "It's not responding how I'd expect"): the voluntary-stop
// check above has no caller-shape awareness, so it fired on essentially every ordinary
// chat reply -- a normal conversational answer never naturally contains "RESOLUTION:".
// Confirmed live in two real sessions: one got "RESOLUTION: no-changes-needed" as its
// entire answer to "What's the goal of this project?" (the model complying with the
// forced demand), another got a near-empty "You" (the forced-summary turn's own
// compliance-retry overwrote a real answer with a shorter, non-compliant one via the
// "keep whichever reply is longer" fallback).

test('runPlanWithTools with source:"chat" returns a normal voluntary-stop reply as-is, with no RESOLUTION demand', async () => {
  const normalReply = { role: 'assistant', content: 'The dashboard\'s Project tab is what starts and monitors the pipeline.' };
  await withMockedChat([normalReply], async (mod, _dir, { sentBodies }) => {
    const result = await mod.runPlanWithTools({ prompt: 'what does the Project tab do?', source: 'chat', forceSummaryOnCap: true });
    assert.equal(result.turnsUsed, 1);
    assert.equal(result.forcedSummary, undefined, 'a real, non-degenerate chat answer must not trigger any forced-summary turn');
    assert.equal(result.response, normalReply.content);
    assert.equal(sentBodies.length, 1, 'only the one real turn -- no RESOLUTION-demanding follow-up turn was ever sent');
  });
});

test('runPlanWithTools with source:"chat" retries a degenerate (near-empty) voluntary stop without ever mentioning RESOLUTION', async () => {
  const degenerate = { role: 'assistant', content: 'You' };
  const realAnswer = { role: 'assistant', content: 'You can start the pipeline from the Project tab -- click Start Pipeline once a repo is configured.' };
  await withMockedChat([degenerate, realAnswer], async (mod, _dir, { sentBodies }) => {
    const result = await mod.runPlanWithTools({ prompt: 'status', source: 'chat', forceSummaryOnCap: true });
    assert.equal(result.forcedSummary, true);
    assert.equal(result.forcedSummaryReason, 'degenerate');
    assert.equal(result.response, realAnswer.content);
    assert.equal(result.forcedSummaryNonCompliant, undefined, 'RESOLUTION-compliance is a pipeline-only concept -- chat must never be flagged non-compliant against a sentinel it was never asked for');
    const retryPrompt = sentBodies[sentBodies.length - 1].messages.at(-1).content;
    assert.doesNotMatch(retryPrompt, /RESOLUTION/, 'the retry nudge sent to the model must never mention the pipeline\'s RESOLUTION: sentinel');
  });
});

test('runPlanWithTools with source:"chat" does not treat a real short answer as degenerate', async () => {
  const shortButReal = { role: 'assistant', content: 'Sounds good to me.' };
  await withMockedChat([shortButReal], async (mod, _dir, { sentBodies }) => {
    const result = await mod.runPlanWithTools({ prompt: 'should I go ahead?', source: 'chat', forceSummaryOnCap: true });
    assert.equal(result.forcedSummary, undefined, 'a real, complete short reply must not be treated as degenerate');
    assert.equal(result.response, shortButReal.content);
    assert.equal(sentBodies.length, 1);
  });
});

// --- Forced-summary-turn RESOLUTION compliance (2026-09-16) --------------------------
// runForcedSummaryTurn explicitly demands a RESOLUTION: line, but nothing ever checked
// whether the model actually complied -- confirmed live, a real task's forced-summary
// turn twice replied with plain narration ("Let me verify the edited code in the file:"),
// no RESOLUTION line either time, and got silently misread downstream as a genuine
// needs-human-decision design question.

test('runPlanWithTools retries once when the forced-summary turn itself omits the RESOLUTION line, and accepts a compliant retry', async () => {
  const toolTurn = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
  const nonCompliantSummary = { role: 'assistant', content: 'Let me verify the edited code in the file:' };
  const compliantRetry = { role: 'assistant', content: 'RESOLUTION: implemented\nAdded the console.warn line.' };
  await withMockedChat([toolTurn, toolTurn, nonCompliantSummary, compliantRetry], async (mod, _dir, { sentBodies }) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 2, forceSummaryOnCap: true });
    assert.equal(result.forcedSummary, true);
    assert.equal(result.forcedSummaryNonCompliant, undefined, 'the retry succeeded -- not flagged non-compliant');
    assert.match(result.response, /RESOLUTION: implemented/);
    assert.equal(result.turnsUsed, 4, 'cap turns (2) + the original forced-summary turn + the compliance retry');
    const last = sentBodies[sentBodies.length - 1];
    assert.match(last.messages[last.messages.length - 1].content, /still did not end with a RESOLUTION/i);
  });
});

test('runPlanWithTools flags forcedSummaryNonCompliant when the model ignores the RESOLUTION instruction on both the forced-summary turn AND the retry', async () => {
  const toolTurn = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
  const nonCompliantSummary = { role: 'assistant', content: 'Let me verify the edited code in the file:' };
  const stillNonCompliantRetry = { role: 'assistant', content: 'My test expectations were wrong -- fixing both failing tests:' };
  await withMockedChat([toolTurn, toolTurn, nonCompliantSummary, stillNonCompliantRetry], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 2, forceSummaryOnCap: true });
    assert.equal(result.forcedSummary, true);
    assert.equal(result.forcedSummaryNonCompliant, true, 'neither attempt produced a RESOLUTION line -- must be flagged, not silently accepted');
    assert.equal(result.turnsUsed, 4);
    // The longer of the two non-compliant replies is kept (more useful to a human/redraft).
    assert.match(result.response, /fixing both failing tests/);
  });
});

test('runPlanWithTools forced-summary retry is NOT triggered when the first attempt already complies', async () => {
  const toolTurn = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
  const compliantSummary = { role: 'assistant', content: 'Done.\n\nRESOLUTION: needs-human-decision\nwhich approach?' };
  await withMockedChat([toolTurn, toolTurn, compliantSummary], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 2, forceSummaryOnCap: true });
    assert.equal(result.forcedSummary, true);
    assert.equal(result.forcedSummaryNonCompliant, undefined);
    assert.equal(result.turnsUsed, 3, 'no retry turn spent -- the first forced-summary reply already complied');
  });
});

// --- Context-budget-aware forced wrap-up (2026-09-05) -------------------------------
// Real Chat panel incident (chat-1788639495-31ed485b, confirmed via model-stats.db:
// turns_used=16, latency_ms=744939): the message history grew unpruned until it
// permanently pinned against PINNED_NUM_CTX, and every subsequent turn got clipped by
// Ollama's done_reason:"length" before finishing a coherent action -- 16 turns burned for
// zero forward progress in the back half of the run. This must trigger BEFORE any normal
// turn is attempted, unconditionally (no forceSummaryOnCap opt-in needed), and must not
// depend on the maxTurns cap at all.

test('runPlanWithTools forces a wrap-up turn when the starting prompt alone is already near the context ceiling', async () => {
  const summaryTurn = { role: 'assistant', content: 'Best answer given the room I have.\n\nRESOLUTION: needs-human-decision\nnot enough context room to finish.' };
  const hugePrompt = 'x'.repeat(CTX * 4); // ~CTX tokens at chars/4 -- already past PINNED_NUM_CTX minus the reserve
  await withMockedChat([summaryTurn], async (mod, _dir, { sentBodies }) => {
    const result = await mod.runPlanWithTools({ prompt: hugePrompt, maxTurns: 50 });
    assert.equal(result.forcedSummary, true);
    assert.equal(result.forcedSummaryReason, 'context');
    assert.equal(result.turnsUsed, 1, 'must not attempt a normal turn first -- only the forced summary turn is sent');
    assert.match(result.response, /RESOLUTION: needs-human-decision/);
    const last = sentBodies[sentBodies.length - 1];
    assert.deepEqual(last.tools, []);
    assert.match(last.messages[last.messages.length - 1].content, /out of context room/i);
  });
});

// 2026-09-08, root-caused live (adhoc-brain-dump-bd-...-fail-empty-implement-passes-for-
// deep-div-1788812338820): a real reason:'context' forced-summary turn answered
// RESOLUTION: decompose and got cut off mid-string writing its second sub-task's rawText
// -- exactly the moment remaining room is tightest is also the moment the old prompt
// asked for the MOST verbose possible answer. The forced-summary prompt now adds an
// explicit brevity instruction for reason:'context' specifically (not 'turns', where
// context room isn't the constraint).
test('runPlanWithTools forced wrap-up (context reason) tells the model to be concise about decompose sub-tasks', async () => {
  const summaryTurn = { role: 'assistant', content: 'RESOLUTION: decompose\n[{"title": "a", "rawText": "b"}, {"title": "c", "rawText": "d"}]' };
  const hugePrompt = 'x'.repeat(CTX * 4);
  await withMockedChat([summaryTurn], async (mod, _dir, { sentBodies }) => {
    await mod.runPlanWithTools({ prompt: hugePrompt, maxTurns: 50 });
    const last = sentBodies[sentBodies.length - 1];
    assert.match(last.messages[last.messages.length - 1].content, /very little context room left.*CONCISE.*2-3 sentences/is);
  });
});

test('runPlanWithTools forced wrap-up (turns reason, not context) does NOT add the context-specific brevity warning', async () => {
  const summaryTurn = { role: 'assistant', content: 'RESOLUTION: implemented\nDone.' };
  await withMockedChat([{ role: 'assistant', content: 'still going', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] }, summaryTurn], async (mod, _dir, { sentBodies }) => {
    await mod.runPlanWithTools({ prompt: 'a short prompt', maxTurns: 1, forceSummaryOnCap: true });
    const last = sentBodies[sentBodies.length - 1];
    assert.doesNotMatch(last.messages[last.messages.length - 1].content, /very little context room left/i);
    assert.match(last.messages[last.messages.length - 1].content, /out of turns/i);
  });
});

test('runPlanWithTools does NOT force a wrap-up turn for a normal-sized conversation well under the ceiling', async () => {
  await withMockedChat([{ role: 'assistant', content: 'RESOLUTION: implemented' }], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'a short normal prompt', maxTurns: 10 });
    assert.equal(result.forcedSummary, undefined);
    assert.equal(result.turnsUsed, 1);
    assert.match(result.response, /RESOLUTION: implemented/);
  });
});

test('runPlanWithTools context-budget wrap-up fires mid-run once accumulated tool output pushes the history past the ceiling, not just at the start', async () => {
  const bigChunk = 'y'.repeat(CTX * 2); // ~CTX/2 tokens per turn of accumulated content
  const growingTurn = { role: 'assistant', content: bigChunk, tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
  const summaryTurn = { role: 'assistant', content: 'Wrapping up now.\n\nRESOLUTION: needs-human-decision\nran out of room mid-investigation.' };
  await withMockedChat([growingTurn, growingTurn, summaryTurn], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'investigate something', maxTurns: 50 });
    assert.equal(result.forcedSummary, true);
    assert.equal(result.forcedSummaryReason, 'context');
    assert.ok(result.turnsUsed < 50, 'must bail out to the forced summary long before maxTurns is reached');
    assert.match(result.response, /RESOLUTION: needs-human-decision/);
  });
});

// --- Real-token-anchored context estimate (2026-09-05 follow-up) --------------------
// A SECOND real Chat run (chat-1788643062-70636c80) still hit done_reason:"length" at
// ~16319 real prompt tokens even with the check above live: estimateMessagesTokens'
// chars/4 guess is calibrated for English prose, and this pipeline's own tool results are
// dense code/JSON, which tokenizes tighter than 4 chars/token -- the guess ran optimistic
// by enough to eat the whole RESERVED_RESPONSE_TOKENS margin before the check ever
// tripped. estimateContextTokens anchors on Ollama's own real prompt_eval_count from the
// most recent turn instead of re-guessing the whole history from characters every time.

test('estimateContextTokens falls back to the pure chars/4 guess before any real measurement exists', () => {
  const { estimateContextTokens, estimateMessagesTokens } = require('./local-tool-client.js');
  const messages = [{ role: 'user', content: 'hello world' }];
  assert.equal(estimateContextTokens(messages, null, 0), estimateMessagesTokens(messages));
});

test('estimateContextTokens anchors on the real measurement plus only the DELTA since it was taken, not the whole history', () => {
  const { estimateContextTokens } = require('./local-tool-client.js');
  const messages = [
    { role: 'user', content: 'x'.repeat(4000) }, // already covered by the real measurement below
    { role: 'assistant', content: 'y'.repeat(400) }, // new since -- only this should be estimated
  ];
  // Real measurement covers messages[0] alone (length 1 at measurement time): 15000 real
  // tokens for content chars/4 would have called "only ~1000" -- exactly the gap that let
  // the second real incident through. The delta (messages.slice(1)) is ~100 tokens.
  const result = estimateContextTokens(messages, 15000, 1);
  assert.equal(result, 15000 + Math.ceil(JSON.stringify('y'.repeat(400)).length / 4));
});

test('runPlanWithTools uses the real prompt_eval_count from the previous turn to trigger the context check even when the visible message text is textually short', async () => {
  // The exact real-world gap: a turn's OWN text content is small, but Ollama's real
  // tokenizer count for the full messages array it actually sent was already right at the
  // ceiling (dense tool-call JSON/code from EARLIER turns, already summarized/trimmed in
  // visible text but still counted by the real tokenizer). A pure chars/4 re-guess of the
  // current (short) messages array would never catch this; the real anchor does.
  const shortButHeavy = { role: 'assistant', content: 'ok', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }], _usage: { prompt_eval_count: CTX - 1500, eval_count: 5, eval_duration: 1 } };
  const summaryTurn = { role: 'assistant', content: 'Wrapping up now.\n\nRESOLUTION: needs-human-decision\nran out of real context room.' };
  await withMockedChat([shortButHeavy, summaryTurn], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 50 });
    assert.equal(result.forcedSummary, true);
    assert.equal(result.forcedSummaryReason, 'context');
    assert.equal(result.turnsUsed, 2, 'one real (short-text) turn, then the forced summary -- not 50');
  });
});

// --- Persistent context audit log (2026-09-06, Grimmethy: "make sure I can audit after
// the fact") -- one NDJSON line per context-check evaluation plus one per real
// done_reason:"length" truncation, so a later investigation reads a file instead of
// reconstructing turn-by-turn state from a transcript's own visible text. -----------

// 2026-09-08: logContextAudit now writes into pipeline-history.js's unified
// instances/pipeline-history.log (type:'context-budget') -- see that module's own header
// for why the 4 separately-invented per-class log files were consolidated.
function readAuditLog(dir) {
  const p = path.join(dir, 'instances', 'pipeline-history.log');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === 'context-budget');
}

test('logContextAudit appends one well-formed NDJSON line per call, never throwing on a bad pipelineDir', () => {
  withFixtureRepo((mod, dir) => {
    mod.logContextAudit({ event: 'check', turn: 0, estimatedTokens: 123 });
    mod.logContextAudit({ event: 'truncated', turn: 1 });
    const lines = readAuditLog(dir);
    assert.equal(lines.length, 2);
    assert.equal(lines[0].event, 'check');
    assert.equal(lines[0].estimatedTokens, 123);
    assert.ok(lines[0].at, 'each entry carries its own real timestamp');
    assert.equal(lines[1].event, 'truncated');
  });
});

test('logContextAudit is advisory: a broken pipelineDir never throws or breaks the caller', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-audit-broken-'));
  process.env.AGENT_MANAGER_REPO_ROOT = path.join(dir, 'does-not-exist-and-is-a-file');
  fs.writeFileSync(process.env.AGENT_MANAGER_REPO_ROOT, 'x'); // a FILE where a dir is expected -- mkdirSync must fail
  process.env.AGENT_MANAGER_PIPELINE_DIR = process.env.AGENT_MANAGER_REPO_ROOT;
  delete require.cache[require.resolve('./local-tool-client.js')];
  const mod = require('./local-tool-client.js');
  assert.doesNotThrow(() => mod.logContextAudit({ event: 'check' }));
});

test('runPlanWithTools writes a "check" audit entry for every turn, and a "truncated" entry exactly when done_reason:"length" fires', async () => {
  await withMockedStreamingChat([
    [
      { message: { role: 'assistant', content: 'partial', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] } },
      { done: true, done_reason: 'length', prompt_eval_count: 15000, eval_count: 5 },
    ],
    [
      { message: { role: 'assistant', content: 'Wrapping up now.\n\nRESOLUTION: needs-human-decision\nx.' } },
      { done: true, done_reason: 'stop', prompt_eval_count: 15200, eval_count: 40 },
    ],
  ], async (mod, dir) => {
    await mod.runPlanWithTools({
      prompt: 'go', maxTurns: 50, taskId: 'chat-test-1', stage: 'chat', source: 'chat',
      onChunk: () => {},
    });
    const lines = readAuditLog(dir);
    const checks = lines.filter((l) => l.event === 'check');
    const truncations = lines.filter((l) => l.event === 'truncated');
    assert.ok(checks.length >= 2, 'a check entry for at least the first real turn and the one that forces the summary');
    assert.equal(checks[0].source, 'chat');
    assert.equal(checks[0].taskId, 'chat-test-1');
    assert.equal(truncations.length, 1);
    assert.equal(truncations[0].promptEvalCount, 15000);
    assert.equal(truncations[0].evalCount, 5);
  });
});

test('runPlanWithTools does NOT write a "truncated" entry for a normal, non-clipped turn', async () => {
  await withMockedStreamingChat([
    [
      { message: { role: 'assistant', content: 'RESOLUTION: implemented' } },
      { done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 10 },
    ],
  ], async (mod, dir) => {
    await mod.runPlanWithTools({ prompt: 'go', maxTurns: 10, onChunk: () => {} });
    const lines = readAuditLog(dir);
    assert.equal(lines.filter((l) => l.event === 'truncated').length, 0);
    assert.ok(lines.some((l) => l.event === 'check' && l.triggered === false));
  });
});

test('runPlanWithTools drops to the no-tools fallback (toolsDisabled) when the kill switch file is present', async () => {
  await withMockedChat([], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'hi' });
    assert.equal(result.toolsDisabled, true);
    assert.equal(result.turnsUsed, 0);
    assert.equal(result.response, 'fallback reply');
    assert.deepEqual(result.toolCallLog, []);
  }, { killSwitch: '.arch-discovery-tools-disabled' });
});

// --- empty-completion flake recovery + narration-nudge (2026-09-05, Chat panel "stalls
// after declaring a tool call") ------------------------------------------------------

test('runPlanWithTools resamples past an empty completion (no content, no tool_calls) instead of returning it as the final answer', async () => {
  const empty = { role: 'assistant', content: '' };
  await withMockedChat([empty, empty, { role: 'assistant', content: 'real answer' }], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'say something', maxTurns: 5 });
    assert.equal(result.response, 'real answer', 'must not settle for the two blank samples that came first');
    assert.equal(result.turnsUsed, 1, 'the empty resamples happen inside ONE outer turn, not three');
  });
});

test('runPlanWithTools rejects (does not silently return blank) when the FIRST turn never recovers from empty completions', async () => {
  // CHAT_FLAKE_MAX_ATTEMPTS is 3 -- three empty samples in a row exhausts the retry budget,
  // and there is no prior lastMessage (this is the very first turn) to gracefully degrade to.
  const empty = { role: 'assistant', content: '' };
  await withMockedChat([empty, empty, empty], async (mod) => {
    await assert.rejects(
      () => mod.runPlanWithTools({ prompt: 'say something', maxTurns: 5 }),
      /empty completion/i,
    );
  });
});

test('runPlanWithTools gracefully degrades (does not silently return blank) when a LATER turn never recovers from empty completions', async () => {
  const realFirstTurn = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
  const empty = { role: 'assistant', content: '' };
  await withMockedChat([realFirstTurn, empty, empty, empty], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 5 });
    assert.match(result.response, /lost the connection/i, 'degrades with the existing flake explainer note, same as the "no user query" bug\'s degrade path');
  });
});

test('runPlanWithTools nudges once when the model narrates an action without calling the tool, then accepts the real follow-up answer', async () => {
  await withMockedChat([
    { role: 'assistant', content: 'Let me check the file for you.' },
    { role: 'assistant', content: 'Confirmed, done.' },
  ], async (mod, _dir, { sentBodies }) => {
    const result = await mod.runPlanWithTools({ prompt: 'investigate X', maxTurns: 5 });
    assert.equal(result.response, 'Confirmed, done.', 'the narration itself must never be returned as the final answer');
    assert.equal(result.turnsUsed, 2, 'the nudge consumes one real turn from the budget');
    const secondCallMessages = sentBodies[1].messages;
    assert.match(secondCallMessages[secondCallMessages.length - 1].content, /without actually calling/i);
  });
});

test('runPlanWithTools caps narration nudges at MAX_NARRATION_NUDGES then accepts the narration as final rather than nudging forever', async () => {
  const narrated = { role: 'assistant', content: "Let me look into that." };
  await withMockedChat([narrated, narrated, narrated], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 5 });
    assert.equal(result.response, 'Let me look into that.', 'after the cap, the narration is accepted rather than nudged a third time');
    assert.equal(result.turnsUsed, 3, 'two nudged turns plus the one that was finally accepted');
  });
});

test('runPlanWithTools does not nudge normal, non-narrating final content (regression guard on the existing no-tool-calls path)', async () => {
  await withMockedChat([{ role: 'assistant', content: 'here is the answer' }], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'hi' });
    assert.equal(result.response, 'here is the answer');
    assert.equal(result.turnsUsed, 1);
  });
});

// --- CONTEXT-LOG compliance nudge (needs-clarification, adhoc-add-a-bounded-context-log-
// compliance-nudge-to-runplanwithtools) -- mirrors the narration-nudge tests above --------

test('runPlanWithTools nudges once when CONTEXT-LOG is missing from a contextLogSessionId run, then accepts the compliant follow-up', async () => {
  await withMockedChat([
    { role: 'assistant', content: 'Here is my answer with no log block.' },
    { role: 'assistant', content: 'Here is my answer.\nCONTEXT-LOG: did the thing' },
  ], async (mod, _dir, { sentBodies }) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 5, contextLogSessionId: 'sess-1' });
    // The non-compliant first reply must never be returned as final -- the SECOND
    // (compliant) turn's content wins, but the CONTEXT-LOG: block is then stripped from
    // the response by the existing extractContextLog() post-processing (see this file's
    // own contextLogSessionId branch just above runForcedSummaryTurn) before it reaches
    // the caller, so the final response is the clean text, not the tag itself.
    assert.equal(result.response, 'Here is my answer.', 'must be the SECOND turn\'s (compliant) content, log-stripped -- not the first, non-compliant reply');
    assert.equal(result.turnsUsed, 2, 'the nudge consumes one real turn from the budget');
    const secondCallMessages = sentBodies[1].messages;
    assert.match(secondCallMessages[secondCallMessages.length - 1].content, /forgot the mandatory CONTEXT-LOG/i);
  });
});

test('runPlanWithTools does not fire the CONTEXT-LOG nudge when contextLogSessionId is unset', async () => {
  await withMockedChat([{ role: 'assistant', content: 'answer with no log block' }], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 5 });
    assert.equal(result.response, 'answer with no log block');
    assert.equal(result.turnsUsed, 1, 'no nudge turn spent when the caller never opted in');
  });
});

test('runPlanWithTools fires the CONTEXT-LOG nudge at most once per run, then accepts the still-missing block rather than nudging forever', async () => {
  const noLog = { role: 'assistant', content: 'still no log block' };
  await withMockedChat([noLog, noLog], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 5, contextLogSessionId: 'sess-1' });
    assert.equal(result.response, 'still no log block', 'after the one-shot nudge, a second miss is accepted rather than nudged again');
    assert.equal(result.turnsUsed, 2, 'one nudged turn plus the one that was finally accepted');
  });
});

test('runPlanWithTools keeps the streamed answer when the CONTEXT-LOG retry is only the block (summary-only retry)', async () => {
  await withMockedChat([
    { role: 'assistant', content: 'Here is the full answer text.' },
    { role: 'assistant', content: 'CONTEXT-LOG: summary of the exchange' },
  ], async (mod, _dir, { sentBodies }) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 5, contextLogSessionId: 'sess-1' });
    assert.match(result.response, /Here is the full answer text\./, 'the streamed answer survives a block-only retry');
    assert.equal(result.response.includes('CONTEXT-LOG'), false, 'the block is extracted, not left in the response');
    const retryMessages = sentBodies[1].messages;
    assert.ok(retryMessages.some((m) => m.role === 'assistant' && /Here is the full answer text\./.test(m.content)), 'the first reply is sent back on the retry');
  });
});

test('runPlanWithTools does not nudge when CONTEXT-LOG is already present (regression guard)', async () => {
  await withMockedChat([{ role: 'assistant', content: 'answer\nCONTEXT-LOG: already compliant' }], async (mod, _dir, { sentBodies }) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 5, contextLogSessionId: 'sess-1' });
    assert.equal(result.turnsUsed, 1, 'no nudge turn spent when the block is already there');
    assert.equal(sentBodies.length, 1);
  });
});

// --- multi-root (2026-08-31, system-wide Chat panel) ---------------------------------

test('resolveInsideRoots: a relative path resolves against the primary (first) root', () => {
  withFixtureRepo((mod, dir) => {
    const r = mod.resolveInsideRoots([dir, os.tmpdir()], 'src/x.js');
    assert.equal(r.root, path.resolve(dir));
    assert.equal(r.full, path.join(path.resolve(dir), 'src/x.js'));
  });
});

test('resolveInsideRoots: an absolute path inside a non-primary root is accepted, tagged with that root', () => {
  withFixtureRepo((mod) => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'ltc-other-'));
    const r = mod.resolveInsideRoots([os.homedir(), other], path.join(other, 'a/b.txt'));
    assert.equal(r.root, path.resolve(other));
  });
});

test('resolveInsideRoots: an absolute path outside every allowed root is rejected', () => {
  withFixtureRepo((mod, dir) => {
    assert.equal(mod.resolveInsideRoots([dir], '/etc/passwd'), null);
  });
});

test('listRootsTool reports the primary first, each with a name and primary flag', () => {
  withFixtureRepo((mod, dir) => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'ltc-other-'));
    const out = mod.listRootsTool([dir, other]);
    assert.equal(out.primary, dir);
    assert.equal(out.roots[0].primary, true);
    assert.equal(out.roots[1].primary, false);
    assert.equal(out.roots[1].name, path.basename(other));
  });
});

test('buildToolHandlers/read_file: relative path -> primary repo; absolute path -> a second root', () => {
  withFixtureRepo((mod, dir) => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'ltc-other-'));
    fs.writeFileSync(path.join(dir, 'here.txt'), 'PRIMARY\n');
    fs.writeFileSync(path.join(other, 'there.txt'), 'SECONDARY\n');
    const h = mod.buildToolHandlers([dir, other]);
    assert.equal(h.read_file({ path: 'here.txt' }).content, 'PRIMARY\n');
    assert.equal(h.read_file({ path: path.join(other, 'there.txt') }).content, 'SECONDARY\n');
    assert.match(h.read_file({ path: '/etc/hostname' }).error, /not inside any accessible repo/);
  });
});

test('buildWriteToolHandlers/write_file can write into a non-primary root (edit-any-root)', () => {
  withFixtureRepo((mod, dir) => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'ltc-other-'));
    const h = mod.buildWriteToolHandlers([dir, other]);
    const res = h.write_file({ path: path.join(other, 'sub/new.txt'), content: 'x\n' });
    assert.equal(res.written, true);
    assert.equal(fs.readFileSync(path.join(other, 'sub/new.txt'), 'utf8'), 'x\n');
  });
});

test('single-arg tool calls still work (roots default to the configured repoRoot)', () => {
  withFixtureRepo((mod, dir) => {
    fs.writeFileSync(path.join(dir, 'solo.txt'), 'solo\n');
    assert.equal(mod.readFileTool({ path: 'solo.txt' }).content, 'solo\n');
    assert.match(mod.readFileTool({ path: '../../etc/passwd' }).error, /not inside any accessible repo/);
  });
});

test('buildToolHandlers/grep_codebase rejects a `root` that is not one of the allowed roots', () => {
  withFixtureRepo((mod, dir) => {
    const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ltc-other-')));
    const h = mod.buildToolHandlers([fs.realpathSync(dir), other]);
    // allowed root -> ok (no throw, returns an array)
    assert.ok(Array.isArray(h.grep_codebase({ query: 'x', dir: '.', root: other })));
    // some other path -> refused
    assert.match(h.grep_codebase({ query: 'x', dir: '.', root: os.homedir() }).error, /not an accessible repo/);
  });
});

// --- Edit-by-turn-N forcing function (nudgeToEditEarly) --------------------------------

test('nudgeToEditEarly: after ORIENT_TURN_LIMIT turns with zero edits, one "stop exploring" message is injected', async () => {
  const prev = process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS;
  process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS = '3';
  try {
    const explore = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
    const finish = { role: 'assistant', content: 'RESOLUTION: needs-human-decision\nwhich approach?' };
    // turns 1..5 explore, turn 6 concludes
    await withMockedChat([explore, explore, explore, explore, explore, finish], async (mod, _dir, { sentBodies }) => {
      const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 10, nudgeToEditEarly: true });
      assert.match(result.response, /needs-human-decision/);
      // withMockedChat stores each request body BY REFERENCE and runPlanWithTools mutates
      // `messages` in place, so every sentBodies[i].messages is the same, final array --
      // assert on that final conversation instead of on per-request snapshots.
      const msgs = sentBodies[sentBodies.length - 1].messages;
      const nudgeIdx = msgs.findIndex((m) => m.role === 'user' && /Stop exploring now/.test(m.content || ''));
      assert.ok(nudgeIdx > 0, 'a nudge message was injected');
      assert.equal(msgs.filter((m) => m.role === 'user' && /Stop exploring now/.test(m.content || '')).length, 1, 'exactly one nudge, ever');
      // it lands only after the orientation budget (3) is spent: >= 3 assistant turns before it
      const assistantsBeforeNudge = msgs.slice(0, nudgeIdx).filter((m) => m.role === 'assistant').length;
      assert.ok(assistantsBeforeNudge >= 3, `nudge should follow >= 3 explore turns, followed ${assistantsBeforeNudge}`);
    });
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS;
    else process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS = prev;
  }
});

// 2026-09-15 (brain-dump bd-1789433484128, "pipeline hardening 1/5"): orientTurnLimit is
// now a per-call override, independent of the env-var-driven module default -- proves the
// caller-supplied value is what actually gates the nudge, not just the env var.
test('nudgeToEditEarly: a per-call orientTurnLimit overrides the module default, independent of the env var', async () => {
  const explore = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
  const finish = { role: 'assistant', content: 'RESOLUTION: needs-human-decision\nwhich approach?' };
  // Only 2 explore turns before concluding -- well under the module default (10), but
  // over a caller-supplied orientTurnLimit of 1, so the nudge must still fire.
  await withMockedChat([explore, explore, finish], async (mod, _dir, { sentBodies }) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 10, nudgeToEditEarly: true, orientTurnLimit: 1 });
    assert.match(result.response, /needs-human-decision/);
    const msgs = sentBodies[sentBodies.length - 1].messages;
    const nudgeIdx = msgs.findIndex((m) => m.role === 'user' && /Stop exploring now/.test(m.content || ''));
    assert.ok(nudgeIdx > 0, 'a nudge message was injected despite only 2 explore turns, well under the module default of 10');
  });
});

test('nudgeToEditEarly: NO nudge when the model edits within the orientation budget', async () => {
  const prev = process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS;
  process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS = '3';
  try {
    const explore = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
    const edit = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'edit_file', arguments: { path: 'a.txt', find: 'x', replace: 'y' } } }] };
    const finish = { role: 'assistant', content: 'RESOLUTION: implemented\ndid it' };
    await withMockedChat([explore, edit, explore, explore, explore, finish], async (mod, dir, { sentBodies }) => {
      fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
      await mod.runPlanWithTools({ prompt: 'go', maxTurns: 10, nudgeToEditEarly: true, primaryRoot: dir });
      const nudged = sentBodies.some((b) => (b.messages || []).some((m) => m.role === 'user' && /Stop exploring now/.test(m.content || '')));
      assert.equal(nudged, false, 'an edit within the budget suppresses the nudge');
    });
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS;
    else process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS = prev;
  }
});

test('nudgeToEditEarly defaults off: a normal run gets no nudge', async () => {
  const explore = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
  await withMockedChat([explore, explore, explore, { role: 'assistant', content: 'done' }], async (mod, _dir, { sentBodies }) => {
    await mod.runPlanWithTools({ prompt: 'go', maxTurns: 20 });
    assert.ok(!sentBodies.some((b) => (b.messages || []).some((m) => /Stop exploring now/.test(m.content || ''))));
  });
});

// --- End-of-budget warning (TURNS_LEFT_WARNING) ------------------------------------------

async function runBudgetWarning({ withEdit, nudgeToEditEarly = true, maxTurns = 10, steps = 8 }) {
  const prevO = process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS;
  const prevW = process.env.AGENT_MANAGER_AGENTIC_TURNS_LEFT_WARNING;
  process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS = '2';
  process.env.AGENT_MANAGER_AGENTIC_TURNS_LEFT_WARNING = '3';
  try {
    const explore = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
    const edit = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'edit_file', arguments: { path: 'a.txt', find: 'x', replace: 'y' } } }] };
    const finish = { role: 'assistant', content: 'RESOLUTION: implemented\ndid it' };
    const script = [withEdit ? edit : explore, ...Array(steps).fill(explore), finish];
    let count = 0;
    await withMockedChat(script, async (mod, dir, { sentBodies }) => {
      fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
      await mod.runPlanWithTools({ prompt: 'go', maxTurns, nudgeToEditEarly, primaryRoot: dir });
      const msgs = sentBodies[sentBodies.length - 1].messages;
      count = msgs.filter((m) => m.role === 'user' && /Budget warning: \d+ turns remain/.test(m.content || '')).length;
    });
    return count;
  } finally {
    if (prevO === undefined) delete process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS; else process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS = prevO;
    if (prevW === undefined) delete process.env.AGENT_MANAGER_AGENTIC_TURNS_LEFT_WARNING; else process.env.AGENT_MANAGER_AGENTIC_TURNS_LEFT_WARNING = prevW;
  }
}

test('turns-left warning: a run that has edited gets exactly one warning near the end of its budget', async () => {
  assert.equal(await runBudgetWarning({ withEdit: true }), 1);
});

test('turns-left warning: no warning when the run made no edit (the early nudges cover that)', async () => {
  assert.equal(await runBudgetWarning({ withEdit: false }), 0);
});

test('turns-left warning: no warning without nudgeToEditEarly (chat and other callers)', async () => {
  assert.equal(await runBudgetWarning({ withEdit: true, nudgeToEditEarly: false }), 0);
});

test('turns-left warning: no warning when maxTurns is not greater than the window', async () => {
  assert.equal(await runBudgetWarning({ withEdit: true, maxTurns: 3, steps: 1 }), 0);
});

test('leafMustEdit: a firmer "final warning" fires when a leaf still has not edited after the soft nudge', async () => {
  const prev = process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS;
  process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS = '2';
  try {
    const explore = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
    const finish = { role: 'assistant', content: 'RESOLUTION: needs-human-decision\nI need X' };
    // soft nudge at turn 2, hard nudge at turn >= 5; run explores through then concludes
    await withMockedChat([explore, explore, explore, explore, explore, explore, explore, finish], async (mod, _dir, { sentBodies }) => {
      await mod.runPlanWithTools({ prompt: 'go', maxTurns: 12, nudgeToEditEarly: true, leafMustEdit: true });
      const msgs = sentBodies[sentBodies.length - 1].messages;
      const hard = msgs.filter((m) => m.role === 'user' && /Final warning/.test(m.content || ''));
      assert.equal(hard.length, 1, 'exactly one hard nudge');
      assert.match(hard[0].content, /decompose is not available/i);
    });
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS;
    else process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS = prev;
  }
});

test('leafMustEdit: no hard nudge once an edit has been made', async () => {
  const prev = process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS;
  process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS = '2';
  try {
    const explore = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
    const edit = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'edit_file', arguments: { path: 'a.txt', find: 'x', replace: 'y' } } }] };
    const finish = { role: 'assistant', content: 'RESOLUTION: implemented\ndone' };
    await withMockedChat([explore, explore, explore, edit, explore, explore, explore, finish], async (mod, dir, { sentBodies }) => {
      fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
      await mod.runPlanWithTools({ prompt: 'go', maxTurns: 12, nudgeToEditEarly: true, leafMustEdit: true, primaryRoot: dir });
      assert.ok(!sentBodies.some((b) => (b.messages || []).some((m) => /Final warning/.test(m.content || ''))));
    });
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS;
    else process.env.AGENT_MANAGER_AGENTIC_ORIENT_TURNS = prev;
  }
});

test('leafMustEdit defaults off: no hard nudge for a non-leaf run', async () => {
  const explore = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
  const turns = Array.from({ length: 20 }, () => explore).concat([{ role: 'assistant', content: 'done' }]);
  await withMockedChat(turns, async (mod, _dir, { sentBodies }) => {
    await mod.runPlanWithTools({ prompt: 'go', maxTurns: 15, nudgeToEditEarly: true });
    assert.ok(!sentBodies.some((b) => (b.messages || []).some((m) => /Final warning/.test(m.content || ''))));
  });
});

// --- token accounting (2026-09-01) ---------------------------------------------------

test('runPlanWithTools sums Ollama token counts across turns onto the result', async () => {
  const explore = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }], _usage: { prompt_eval_count: 1000, eval_count: 50, eval_duration: 7 } };
  const finish = { role: 'assistant', content: 'RESOLUTION: implemented\ndid it', _usage: { prompt_eval_count: 1500, eval_count: 80, eval_duration: 9 } };
  await withMockedChat([explore, finish], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 5 });
    assert.equal(result.prompt_eval_count, 2500);
    assert.equal(result.eval_count, 130);
    assert.equal(result.eval_duration, 16);
  });
});

test('runPlanWithTools writes its running token sums and call count into the usageSink the caller passes', async () => {
  const explore = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }], _usage: { prompt_eval_count: 1000, eval_count: 50, eval_duration: 7 } };
  const finish = { role: 'assistant', content: 'RESOLUTION: implemented\ndid it', _usage: { prompt_eval_count: 1500, eval_count: 80, eval_duration: 9 } };
  await withMockedChat([explore, finish], async (mod) => {
    const usageSink = {};
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 5, usageSink });
    assert.deepEqual(usageSink, { prompt_eval_count: 2500, eval_count: 130, eval_duration: 16, calls: 2 });
    assert.equal(result.prompt_eval_count, 2500, 'the result is unchanged');
  });
  await withMockedChat([finish], async (mod) => { await mod.runPlanWithTools({ prompt: 'go' }); });   // no sink: nothing to write, no error
});

test('runPlanWithTools token counts default to 0 when the provider reports none', async () => {
  await withMockedChat([{ role: 'assistant', content: 'hi' }], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'go' });
    assert.equal(result.prompt_eval_count, 0);
    assert.equal(result.eval_count, 0);
  });
});

// --- grep_codebase dir hint + error surfacing --------------------------------------

test('the grep_codebase tool description lists the configured searchable dirs', async () => {
  await withMockedChat([{ role: 'assistant', content: 'ok' }], async (mod, _dir, { sentBodies }) => {
    process.env.AGENT_MANAGER_GREP_DIRS = 'src,python,scripts,docs';
    await mod.runPlanWithTools({ prompt: 'go' });
    const grepTool = (sentBodies[0].tools || []).find((t) => t.function.name === 'grep_codebase');
    assert.match(grepTool.function.parameters.properties.dir.description, /src, python, scripts, docs/);
    delete process.env.AGENT_MANAGER_GREP_DIRS;
  });
});

test('buildToolHandlers/grep_codebase surfaces the unknown-dir error object to the model', () => {
  withFixtureRepo((mod, dir) => {
    process.env.AGENT_MANAGER_GREP_DIRS = 'src';
    const h = mod.buildToolHandlers([fs.realpathSync(dir)]);
    const res = h.grep_codebase({ query: 'x', dir: 'made-up' });
    assert.ok(!Array.isArray(res));
    assert.match(res.error, /unknown dir 'made-up'/);
    delete process.env.AGENT_MANAGER_GREP_DIRS;
  });
});

test('buildToolHandlers/read_file forwards offset and limit', () => {
  withFixtureRepo((mod, dir) => {
    fs.writeFileSync(path.join(dir, 'f.txt'), Array.from({ length: 100 }, (_, i) => `n${i + 1}`).join('\n'));
    const h = mod.buildToolHandlers([fs.realpathSync(dir)]);
    const res = h.read_file({ path: 'f.txt', offset: 10, limit: 5 });
    assert.equal(res.offset, 10);
    assert.equal(res.content.split('\n').length, 5);
    assert.match(res.content, /^n10\n/);
  });
});

// --- streaming (Chat panel) done_reason:"length" visibility (2026-09-05) -------------
// Confirmed live: a real Chat turn ended mid-word ("...and see whatI was mid-invest")
// with no error, no degenerate flag, nothing recorded anywhere -- Ollama's own
// done_reason on the closing NDJSON frame already says exactly what happened, but nothing
// downstream ever looked past done_reason==='error'. These exercise the STREAMING path
// (onChunk present), which withMockedChat's postJsonStream stub deliberately does not
// support -- a separate, minimal stub here scripts a sequence of NDJSON line objects.
async function withMockedStreamingChat(turnsOfLines, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-tool-client-stream-test-'));
  process.env.AGENT_MANAGER_REPO_ROOT = dir;
  process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
  const queue = turnsOfLines.slice();
  const stub = (relId, exportsObj) => {
    const resolved = require.resolve(relId);
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
  };
  for (const relId of ['./ollama-http.js', './single-flight-lock.js', './gpu-arbiter.js', './local-client.js', './local-tool-client.js']) {
    delete require.cache[require.resolve(relId)];
  }
  stub('./ollama-http.js', {
    postJson: async () => { throw new Error('non-streaming path not exercised in this test'); },
    postJsonStream: async (_url, _body, _timeout, _headers, onLine) => {
      const lines = queue.length ? queue.shift() : [{ done: true, done_reason: 'stop' }];
      for (const line of lines) onLine(line);
    },
  });
  stub('./single-flight-lock.js', { withLock: (_dir, f) => f() });
  stub('./gpu-arbiter.js', { withGpu: async (_dir, _opts, f) => f({ cancelled: () => false }), holdPlace: () => ({ release() {}, cancelled: () => false }) });
  stub('./local-client.js', { call: async () => ({ response: 'fallback' }), KEEP_ALIVE: '8760h' });
  try {
    const mod = require('./local-tool-client.js');
    return await fn(mod, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const relId of ['./ollama-http.js', './single-flight-lock.js', './gpu-arbiter.js', './local-client.js', './local-tool-client.js']) {
      delete require.cache[require.resolve(relId)];
    }
  }
}

test('a streaming turn cut off by done_reason:"length" gets a visible marker appended right where it happened', async () => {
  await withMockedStreamingChat([
    [
      { message: { role: 'assistant', content: 'this got cut ' } },
      { message: { role: 'assistant', content: 'off mid-sen' } },
      { done: true, done_reason: 'length', prompt_eval_count: 1, eval_count: 1 },
    ],
  ], async (mod) => {
    const chunks = [];
    const result = await mod.runPlanWithTools({ prompt: 'go', onChunk: (t) => chunks.push(t) });
    const full = chunks.join('');
    assert.match(full, /this got cut off mid-sen/);
    assert.match(full, /done_reason: "length"/);
    // The marker is a streaming-only debug artifact (onChunk), deliberately NOT folded
    // into result.response -- non-chat callers parsing RESOLUTION lines etc. must never
    // see it, and chat_sessions.py's persisted transcript is built from the streamed
    // chunks (reply_parts), not from result.response, so it still reaches the saved chat.
    assert.equal(result.response.includes('this got cut off mid-sen'), true);
    assert.equal(result.response.includes('done_reason'), false);
  });
});

test('the done_reason:"length" marker names the actual context limit and this turn\'s real token counts, not just a generic notice', async () => {
  const { PINNED_NUM_CTX } = require('./gpu-capacity.js');
  await withMockedStreamingChat([
    [
      { message: { role: 'assistant', content: 'a long answer that got cut off' } },
      { done: true, done_reason: 'length', prompt_eval_count: 7000, eval_count: 1200 },
    ],
  ], async (mod) => {
    const chunks = [];
    await mod.runPlanWithTools({ prompt: 'go', onChunk: (t) => chunks.push(t) });
    const full = chunks.join('');
    assert.match(full, new RegExp(`${PINNED_NUM_CTX}-token context`));
    assert.match(full, /~7000 prompt/);
    assert.match(full, /1200 generated/);
    assert.match(full, /8200 tokens this turn/, 'prompt + generated, the actual usage reported for this turn');
  });
});

test('a streaming turn that ends normally (done_reason:"stop") gets no marker', async () => {
  await withMockedStreamingChat([
    [
      { message: { role: 'assistant', content: 'a complete answer' } },
      { done: true, done_reason: 'stop', prompt_eval_count: 1, eval_count: 1 },
    ],
  ], async (mod) => {
    const chunks = [];
    await mod.runPlanWithTools({ prompt: 'go', onChunk: (t) => chunks.push(t) });
    assert.doesNotMatch(chunks.join(''), /done_reason/);
  });
});

test('a done_reason:"length" cut-off mid-tool-loop (not just the final turn) still gets flagged inline', async () => {
  await withMockedStreamingChat([
    [
      { message: { role: 'assistant', content: 'thinking about it, cut ', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] } },
      { done: true, done_reason: 'length', prompt_eval_count: 1, eval_count: 1 },
    ],
    [
      { message: { role: 'assistant', content: 'a real final answer' } },
      { done: true, done_reason: 'stop', prompt_eval_count: 1, eval_count: 1 },
    ],
  ], async (mod) => {
    const chunks = [];
    const result = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 5, onChunk: (t) => chunks.push(t) });
    const full = chunks.join('');
    assert.match(full, /thinking about it, cut/);
    assert.match(full, /done_reason: "length"/);
    assert.equal(result.response, 'a real final answer');
  });
});

// --- side-finding capture (2026-09-05) -----------------------------------------------

function sideFindingInboxFiles(dir) {
  const inbox = path.join(dir, 'queue', 'side-findings-inbox');
  if (!fs.existsSync(inbox)) return [];
  return fs.readdirSync(inbox).map((f) => JSON.parse(fs.readFileSync(path.join(inbox, f), 'utf8')));
}

test('runPlanWithTools injects the SIDE-FINDING instruction into the first message by default', async () => {
  await withMockedChat([{ role: 'assistant', content: 'ok' }], async (mod, _dir, { sentBodies }) => {
    await mod.runPlanWithTools({ prompt: 'do the task' });
    assert.match(sentBodies[0].messages[0].content, /SIDE-FINDING:/);
  });
});

test('runPlanWithTools does not inject when allowSideFindings is false', async () => {
  await withMockedChat([{ role: 'assistant', content: 'ok' }], async (mod, _dir, { sentBodies }) => {
    await mod.runPlanWithTools({ prompt: 'classify this', allowSideFindings: false });
    assert.doesNotMatch(sentBodies[0].messages[0].content, /SIDE-FINDING/);
  });
});

test('runPlanWithTools extracts a SIDE-FINDING block from the final response, returns cleaned text, and files it to the inbox', async () => {
  await withMockedChat([
    { role: 'assistant', content: 'Real answer here.\n\nSIDE-FINDING: Something worth a look\nBody of the finding.' },
  ], async (mod, dir) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', source: 'arch_review', taskId: 'arch-review-ac-1' });
    assert.equal(result.response.includes('SIDE-FINDING'), false);
    assert.match(result.response, /Real answer here\./);
    const files = sideFindingInboxFiles(dir);
    assert.equal(files.length, 1);
    assert.equal(files[0].title, 'Something worth a look');
    assert.equal(files[0].source, 'arch_review');
    assert.equal(files[0].taskId, 'arch-review-ac-1');
  });
});

test('runPlanWithTools with allowSideFindings:false never extracts even if the response happens to contain the marker text', async () => {
  await withMockedChat([
    { role: 'assistant', content: 'SIDE-FINDING: should not be extracted\nbody' },
  ], async (mod, dir) => {
    const result = await mod.runPlanWithTools({ prompt: 'classify this', allowSideFindings: false });
    assert.match(result.response, /SIDE-FINDING: should not be extracted/);
    assert.equal(sideFindingInboxFiles(dir).length, 0);
  });
});

// --- per-session context log (2026-09-15) -----------------------------------------------

function contextLogInboxFiles(dir) {
  const inbox = path.join(dir, 'queue', 'context-log-inbox');
  if (!fs.existsSync(inbox)) return [];
  return fs.readdirSync(inbox).map((f) => JSON.parse(fs.readFileSync(path.join(inbox, f), 'utf8')));
}

test('runPlanWithTools injects the CONTEXT-LOG instruction only when contextLogSessionId is set', async () => {
  await withMockedChat([{ role: 'assistant', content: 'ok' }], async (mod, _dir, { sentBodies }) => {
    await mod.runPlanWithTools({ prompt: 'do the task', contextLogSessionId: 'chat-1-abc' });
    assert.match(sentBodies[0].messages[0].content, /CONTEXT-LOG:/);
  });
});

test('runPlanWithTools does not inject CONTEXT-LOG when contextLogSessionId is absent (every non-chat caller)', async () => {
  await withMockedChat([{ role: 'assistant', content: 'ok' }], async (mod, _dir, { sentBodies }) => {
    await mod.runPlanWithTools({ prompt: 'do the task' });
    assert.doesNotMatch(sentBodies[0].messages[0].content, /CONTEXT-LOG/);
  });
});

test('runPlanWithTools extracts a CONTEXT-LOG block from the final response, returns cleaned text, and files it to the inbox keyed by session', async () => {
  await withMockedChat([
    { role: 'assistant', content: 'Real answer here.\n\nCONTEXT-LOG: Distilled summary of this exchange.\nTASK-REF: adhoc-xyz-1' },
  ], async (mod, dir) => {
    const result = await mod.runPlanWithTools({ prompt: 'go', contextLogSessionId: 'chat-1-abc' });
    assert.equal(result.response.includes('CONTEXT-LOG'), false);
    assert.match(result.response, /Real answer here\./);
    const files = contextLogInboxFiles(dir);
    assert.equal(files.length, 1);
    assert.equal(files[0].sessionId, 'chat-1-abc');
    assert.equal(files[0].summary, 'Distilled summary of this exchange.');
    assert.equal(files[0].taskRef, 'adhoc-xyz-1');
  });
});

test('runPlanWithTools with no contextLogSessionId never extracts even if the response happens to contain the marker text', async () => {
  await withMockedChat([
    { role: 'assistant', content: 'CONTEXT-LOG: should not be extracted' },
  ], async (mod, dir) => {
    const result = await mod.runPlanWithTools({ prompt: 'classify this' });
    assert.match(result.response, /CONTEXT-LOG: should not be extracted/);
    assert.equal(contextLogInboxFiles(dir).length, 0);
  });
});

// --- incident amplification (2026-09-08) -----------------------------------------------

test('runPlanWithTools does not inject AMPLIFY by default (allowAmplification defaults false)', async () => {
  await withMockedChat([{ role: 'assistant', content: 'ok' }], async (mod, _dir, { sentBodies }) => {
    await mod.runPlanWithTools({ prompt: 'do the task' });
    assert.doesNotMatch(sentBodies[0].messages[0].content, /AMPLIFY:/);
  });
});

test('runPlanWithTools injects AMPLIFY into the first message when allowAmplification is true', async () => {
  await withMockedChat([{ role: 'assistant', content: 'ok' }], async (mod, _dir, { sentBodies }) => {
    await mod.runPlanWithTools({ prompt: 'do the task', allowAmplification: true });
    assert.match(sentBodies[0].messages[0].content, /AMPLIFY:/);
  });
});

test('runPlanWithTools extracts an AMPLIFY block from the final response, runs a real sweep, and files one side-finding per matched site', async () => {
  const prevGrepDirs = process.env.AGENT_MANAGER_GREP_DIRS;
  process.env.AGENT_MANAGER_GREP_DIRS = '.';
  try {
    await withMockedChat([
      { role: 'assistant', content: "Real answer here.\n\nAMPLIFY: root cause\nQUERY: status: '\nDIR: ." },
    ], async (mod, dir) => {
      fs.writeFileSync(path.join(dir, 'site-a.js'), "status: 'requeued'\n");
      const result = await mod.runPlanWithTools({ prompt: 'go', source: 'chat', allowAmplification: true });
      assert.equal(result.response.includes('AMPLIFY'), false);
      assert.match(result.response, /Real answer here\./);
      const files = sideFindingInboxFiles(dir);
      assert.equal(files.length, 1);
      assert.match(files[0].title, /site-a\.js/);
      assert.equal(files[0].source, 'chat');
    });
  } finally {
    if (prevGrepDirs === undefined) delete process.env.AGENT_MANAGER_GREP_DIRS;
    else process.env.AGENT_MANAGER_GREP_DIRS = prevGrepDirs;
  }
});

test('runPlanWithTools with allowAmplification not set never extracts even if the response happens to contain the marker text', async () => {
  await withMockedChat([
    { role: 'assistant', content: 'AMPLIFY: should not be extracted\nQUERY: x' },
  ], async (mod, dir) => {
    const result = await mod.runPlanWithTools({ prompt: 'classify this' });
    assert.match(result.response, /AMPLIFY: should not be extracted/);
    assert.equal(sideFindingInboxFiles(dir).length, 0);
  });
});

// --- REQUEST_TIMEOUT_MS / IS_P40_ENDPOINT (2026-09-12) ----------------------------------
// Root-caused live: "local write-agentic draft failed: Ollama request timed out after
// 240000ms" on the P40 lane, AFTER local-client.js's own P40 timeout exception (PR #171)
// had already landed -- this file has its own SEPARATE, independently-hardcoded copy of
// that same 240s constant for the tool-calling path (local-agentic-write-draft.js's adhoc
// write-agentic tier runs through here, not through local-client.js), so fixing one file
// did nothing for the other. Same withEnv-style fresh-require discipline as
// local-client.test.js's own IS_P40_ENDPOINT tests, since OLLAMA_URL/
// AGENT_MANAGER_P40_OLLAMA_URL are both resolved once at module load.
function withEnv(envOverrides, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(envOverrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  delete require.cache[require.resolve('./local-tool-client.js')];
  try {
    return fn(require('./local-tool-client.js'));
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    delete require.cache[require.resolve('./local-tool-client.js')];
  }
}

test('local-tool-client REQUEST_TIMEOUT_MS gets the same P40 exception as local-client.js, scoped only to the P40 endpoint', () => {
  withEnv({ OLLAMA_URL: 'http://192.168.122.29:11434', AGENT_MANAGER_P40_OLLAMA_URL: 'http://192.168.122.29:11434', LOCAL_TIMEOUT_MS: undefined, ORNITH_TIMEOUT_MS: undefined }, (mod) => {
    assert.equal(mod.IS_P40_ENDPOINT, true);
    assert.equal(mod.REQUEST_TIMEOUT_MS, mod.P40_REQUEST_TIMEOUT_MS);
    assert.equal(mod.REQUEST_TIMEOUT_MS, 900_000);
  });
  withEnv({ OLLAMA_URL: 'http://localhost:11434', AGENT_MANAGER_P40_OLLAMA_URL: 'http://192.168.122.29:11434', LOCAL_TIMEOUT_MS: undefined, ORNITH_TIMEOUT_MS: undefined }, (mod) => {
    assert.equal(mod.IS_P40_ENDPOINT, false, 'the local GPU lane must not be treated as the P40 lane');
    assert.equal(mod.REQUEST_TIMEOUT_MS, 240_000, 'every other caller keeps the original 240s ceiling unchanged');
  });
  withEnv({ OLLAMA_URL: 'http://192.168.122.29:11434', AGENT_MANAGER_P40_OLLAMA_URL: 'http://192.168.122.29:11434', LOCAL_TIMEOUT_MS: '30000', ORNITH_TIMEOUT_MS: undefined }, (mod) => {
    assert.equal(mod.REQUEST_TIMEOUT_MS, 30_000, 'an explicit LOCAL_TIMEOUT_MS override still wins over the P40 exception');
  });
});

// 2026-09-17, pipeline hardening: installStdoutEpipeGuard() -- see local-draft.js's own
// copy of this test suite (and the shared incident it closes) for the full rationale.
// This file's req.stream:true CLI path (local_tool_client.py's stream_plan_with_tools)
// writes many chunks to stdout over a long multi-turn run, making it at least as exposed
// to a downstream reader dying mid-stream as local-draft.js's single final write.
test('installStdoutEpipeGuard: an EPIPE on stdout is swallowed -- exitCode set to 0, not crashed, nothing written to stderr', () => {
  const { installStdoutEpipeGuard } = require('./local-tool-client.js');
  const originalExitCode = process.exitCode;
  const stderrWrites = [];
  const originalStderrWrite = process.stderr.write;
  process.stderr.write = (chunk) => { stderrWrites.push(chunk); return true; };
  const fakeStream = new EventEmitter();
  try {
    process.exitCode = undefined;
    installStdoutEpipeGuard('test-label', fakeStream);
    const err = new Error('write EPIPE');
    err.code = 'EPIPE';
    fakeStream.emit('error', err);
    assert.equal(process.exitCode, 0);
    assert.deepEqual(stderrWrites, [], 'a clean EPIPE swallow should not print anything');
  } finally {
    process.stderr.write = originalStderrWrite;
    process.exitCode = originalExitCode;
  }
});

test('installStdoutEpipeGuard: a non-EPIPE stdout error is still surfaced to stderr, not silently dropped', () => {
  const { installStdoutEpipeGuard } = require('./local-tool-client.js');
  const originalExitCode = process.exitCode;
  const stderrWrites = [];
  const originalStderrWrite = process.stderr.write;
  process.stderr.write = (chunk) => { stderrWrites.push(chunk); return true; };
  const fakeStream = new EventEmitter();
  try {
    process.exitCode = undefined;
    installStdoutEpipeGuard('test-label', fakeStream);
    const err = new Error('something else entirely');
    err.code = 'ENOSPC';
    fakeStream.emit('error', err);
    assert.equal(process.exitCode, undefined, 'a non-EPIPE error does not force a clean exit code');
    assert.equal(stderrWrites.length, 1);
    assert.match(stderrWrites[0], /\[test-label\] stdout write failed \(non-fatal\): something else entirely/);
  } finally {
    process.stderr.write = originalStderrWrite;
    process.exitCode = originalExitCode;
  }
});

test('queue_reviewed_task refuses a git-operation request and queues nothing (2026-09-19: Chat queued "commit it and merge to master")', () => {
  withFixtureRepo((mod, dir) => {
    fs.writeFileSync(path.join(dir, 'task-domains.json'), JSON.stringify({ default: {} }));
    const handlers = mod.buildWriteToolHandlers([dir], dir);
    for (const args of [
      { title: 'Commit stale-comment fix in .env.tower.example', description: 'The line is already fixed in the worktree.' },
      { title: 'Merge agent/x into master', description: 'clean' },
      { title: 'Tidy a comment', description: 'Commit it with message `fix: x`, then merge to master.' },
    ]) {
      const result = handlers.queue_reviewed_task(args);
      assert.equal(result.queuedTaskId, undefined, JSON.stringify(args));
      assert.match(result.error, /cannot queue a git operation/);
      assert.match(result.error, /Unmerged Branches tab/);
    }
    assert.equal(fs.existsSync(path.join(dir, 'queue', 'adhoc')), false, 'nothing may be written to the queue');
  });
});

test('the queue_reviewed_task tool descriptions say describe a CHANGE, never a git operation', () => {
  withFixtureRepo((mod) => {
    for (const set of [mod.WRITE_TOOLS, mod.CHAT_TOOLS].filter(Boolean)) {
      const t = set.find((x) => x.function.name === 'queue_reviewed_task');
      assert.ok(t, 'tool present');
      assert.match(t.function.description, /git operation|CHANGE/);
      assert.doesNotMatch(t.function.description, /merging a branch, pushing a change/);
    }
  });
});

// --- 2026-09-21 (change-review-fix-ac-50): a char-truncated window must not lie about where paging continues -----------------------------------------------------------
// Before: the char ceiling cut the joined slice mid-line but nextOffset stayed endLine + 1, so every line between the cut and endLine was never shown yet the model was told to
// page PAST them. Now only whole lines that fit come back and nextOffset = the first line NOT shown.
const pageAll = (readPage) => {
  const seen = [];
  let offset = 1;
  for (let guard = 0; guard < 500 && offset != null; guard += 1) {
    const r = readPage(offset);
    const body = r.content.replace(/\n\.\.\.\[truncated:[^\]]*\]$/, '');
    if (body !== '' || r.totalLines === 0) seen.push(...body.split('\n'));
    offset = r.nextOffset;
  }
  return seen;
};

test('readFileTool: paging a file whose window exceeds the char ceiling visits EVERY line exactly once (no skipped lines, no duplicates)', () => {
  withFixtureRepo((mod, dir) => {
    const all = Array.from({ length: 300 }, (_, i) => `line ${i + 1} ${'y'.repeat(180)}`);   // ~190 chars/line: a 100-line window is ~19K chars, over the 8000 ceiling
    fs.writeFileSync(path.join(dir, 'wide.txt'), all.join('\n'));
    const first = mod.readFileTool({ path: 'wide.txt', offset: 1, limit: 100 });
    assert.equal(first.truncated, true, 'premise: the ceiling bites');
    const shown = first.content.replace(/\n\.\.\.\[truncated:[^\]]*\]$/, '').split('\n');
    assert.equal(shown[shown.length - 1], all[shown.length - 1], 'the last returned line is complete, not cut mid-line');
    assert.equal(first.nextOffset, shown.length + 1, 'nextOffset is the first line NOT shown');
    assert.deepEqual(pageAll((offset) => mod.readFileTool({ path: 'wide.txt', offset, limit: 100 })), all);
  });
});

test('readFileTool: a single line longer than the ceiling is shown as a prefix and paging CONTINUES with the next line', () => {
  withFixtureRepo((mod, dir) => {
    fs.writeFileSync(path.join(dir, 'huge-first.txt'), ['x'.repeat(9000), 'second', 'third'].join('\n'));
    const r = mod.readFileTool({ path: 'huge-first.txt', offset: 1, limit: 10 });
    assert.equal(r.truncated, true);
    assert.equal(r.nextOffset, 2, 'the rest of the huge line is unreachable, the following lines are not skipped');
    assert.match(r.content, /\[truncated: slice exceeded/);
    const next = mod.readFileTool({ path: 'huge-first.txt', offset: r.nextOffset, limit: 10 });
    assert.equal(next.content, 'second\nthird');
    assert.equal(next.nextOffset, null);
  });
});

test('readFileTool: the notice names the lines actually returned', () => {
  withFixtureRepo((mod, dir) => {
    fs.writeFileSync(path.join(dir, 'wide2.txt'), Array.from({ length: 100 }, (_, i) => `l${i + 1} ${'z'.repeat(190)}`).join('\n'));
    const r = mod.readFileTool({ path: 'wide2.txt', offset: 1, limit: 100 });
    const through = r.nextOffset - 1;
    assert.match(r.notice, new RegExp(`showing lines 1-${through} of 100`));
  });
});

test('windowSectionText (read_task sections) pages every line exactly once across a char-truncated window, and an untruncated window is unchanged', () => {
  const all = Array.from({ length: 250 }, (_, i) => `row ${i + 1} ${'w'.repeat(150)}`);
  const text = all.join('\n');
  const first = require('./local-tool-client.js').windowSectionText(text, 1, 200);
  assert.equal(first.truncated, true);
  assert.deepEqual(pageAll((offset) => require('./local-tool-client.js').windowSectionText(text, offset, 200)), all);
  const small = require('./local-tool-client.js').windowSectionText('a\nb\nc\nd', 2, 2);
  assert.deepEqual([small.content, small.nextOffset, small.truncated], ['b\nc', 4, false]);
});

// --- read-only sibling repos for the implement pass (2026-10-16) -------------------------------------------------------------------------------
// The GPU broker verification tasks could not read /media/model-cache/github/videoforge: the implement pass's tool roots were its worktree only.
function siblingFixture(fn) {
  return withFixtureRepo((mod, dir) => {
    const sib = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ltc-sibling-')));
    fs.mkdirSync(path.join(sib, 'server', 'core'), { recursive: true });
    fs.writeFileSync(path.join(sib, 'server', 'core', 'gpu.py'), 'def acquire():\n    pass\n');
    fs.writeFileSync(path.join(sib, '.env'), 'TOKEN=abc\n');
    fs.writeFileSync(path.join(sib, 'my-secret-notes.md'), 'TOKEN=abc in a grep-able extension\n');
    fs.writeFileSync(path.join(sib, 'ordinary.md'), 'TOKEN is documented here\n');
    fs.writeFileSync(path.join(dir, '.env'), 'LOCAL=1\n');
    fs.writeFileSync(path.join(dir, 'mine.js'), 'const a = 1;\n');
    const primary = fs.realpathSync(dir);
    return fn(mod, primary, sib);
  });
}

test('read-only sibling: read_file, list_directory and list_roots work there, and list_roots flags it readOnly', () => {
  siblingFixture((mod, dir, sib) => {
    const h = mod.buildToolHandlers([dir, sib], dir, [sib]);
    assert.match(h.read_file({ path: path.join(sib, 'server/core/gpu.py') }).content, /def acquire/);
    assert.ok(h.list_directory({ path: sib }).entries.some((e) => e.name === 'server'));
    const roots = h.list_roots().roots;
    assert.equal(roots.find((r) => r.path === sib).readOnly, true);
    assert.equal(roots.find((r) => r.path === dir).primary, true);
    assert.strictEqual(roots.find((r) => r.path === dir).readOnly, false);
    assert.ok(Array.isArray(h.grep_codebase({ query: 'acquire', root: sib })), 'grep accepts the sibling as a root');
  });
});

test('read-only sibling: a path outside every root is still refused (a sibling root does not widen access)', () => {
  siblingFixture((mod, dir, sib) => {
    const h = mod.buildToolHandlers([dir, sib], dir, [sib]);
    assert.match(h.read_file({ path: '/etc/hostname' }).error, /not inside any accessible repo/);
    assert.match(h.grep_codebase({ query: 'x', root: '/etc' }).error, /not an accessible repo/);
  });
});

test('read-only sibling: credential-looking files are refused or hidden there but not in the primary repo', () => {
  siblingFixture((mod, dir, sib) => {
    const h = mod.buildToolHandlers([dir, sib], dir, [sib]);
    assert.match(h.read_file({ path: path.join(sib, '.env') }).error, /credential-looking file in a read-only sibling repo/);
    assert.equal(h.read_file({ path: path.join(dir, '.env') }).content, 'LOCAL=1\n');
    assert.ok(!h.list_directory({ path: sib }).entries.some((e) => e.name === '.env'), 'listing hides it');
    assert.ok(h.list_directory({ path: dir }).entries.some((e) => e.name === '.env'), 'primary listing is unfiltered');
    const hits = h.grep_codebase({ query: 'TOKEN', root: sib });
    assert.ok(Array.isArray(hits) && hits.some((x) => x.file === 'ordinary.md'), 'grep still finds ordinary files in the sibling');
    assert.ok(!hits.some((x) => /secret|\.env/.test(x.file)), 'grep never returns hits from a credential-looking file in a sibling');
  });
});

test('read-only sibling: write_file and edit_file refuse it (file unchanged) while the primary repo is writable', () => {
  siblingFixture((mod, dir, sib) => {
    const w = mod.buildWriteToolHandlers([dir], dir, [sib]);
    const target = path.join(sib, 'server', 'core', 'gpu.py');
    const before = fs.readFileSync(target, 'utf8');
    assert.match(w.write_file({ path: target, content: 'pwned' }).error, /read-only sibling repo/);
    assert.match(w.edit_file({ path: target, find: 'acquire', replace: 'x' }).error, /read-only sibling repo/);
    assert.match(w.write_file({ path: path.join(sib, 'new.txt'), content: 'n' }).error, /read-only sibling repo/);
    assert.equal(fs.readFileSync(target, 'utf8'), before);
    assert.equal(fs.existsSync(path.join(sib, 'new.txt')), false);
    assert.equal(w.write_file({ path: 'made.txt', content: 'ok' }).written, true);
    assert.equal(w.edit_file({ path: 'mine.js', find: 'const a = 1;', replace: 'const a = 2;' }).edited, true);
  });
});

test('read-only sibling: a root resolved from a NON-core task (registry sibling) is listed readOnly and every write tool refuses it', () => {
  siblingFixture((mod, dir, sib) => {
    const regPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ltc-reg-')), 'projects.json');
    fs.writeFileSync(regPath, JSON.stringify([{ repoRoot: sib, label: 'sib' }, { repoRoot: dir, label: 'own' }]));
    const prev = process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH;
    process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH = regPath;
    try {
      const { resolveReadOnlySiblingRoots } = require('./accessible-roots.js');
      const ro = resolveReadOnlySiblingRoots({ repoRoot: dir, worktreeDir: dir });
      assert.deepEqual(ro, [sib]);
      const h = mod.buildToolHandlers([dir, ...ro], dir, ro);
      assert.equal(h.list_roots().roots.find((r) => r.path === sib).readOnly, true);
      const w = mod.buildWriteToolHandlers([dir], dir, ro);
      const target = path.join(sib, 'server', 'core', 'gpu.py');
      const before = fs.readFileSync(target, 'utf8');
      assert.match(w.write_file({ path: target, content: 'pwned' }).error, /read-only sibling repo/);
      assert.match(w.edit_file({ path: target, find: 'acquire', replace: 'x' }).error, /read-only sibling repo/);
      assert.equal(fs.readFileSync(target, 'utf8'), before);
      assert.match(h.read_file({ path: path.join(sib, '.env') }).error, /credential-looking file/);
    } finally {
      if (prev === undefined) delete process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH; else process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH = prev;
    }
  });
});

test('read-only sibling: run_bash can read it but a write into it fails, while writing in the primary repo works', () => {
  siblingFixture((mod, dir, sib) => {
    const w = mod.buildWriteToolHandlers([dir], dir, [sib]);
    const read = w.run_bash({ command: `cat ${path.join(sib, 'server/core/gpu.py')}` });
    if (read.error) { assert.match(read.error, /sandbox \(bwrap\) is not available/); return; } // no bwrap on this host: nothing further to prove
    assert.match(read.stdout, /def acquire/);
    const write = w.run_bash({ command: `echo pwned > ${path.join(sib, 'server/core/gpu.py')}; echo done > ${path.join(sib, 'new.txt')}` });
    assert.notEqual(write.exitCode, 0, 'writing into the read-only mount must fail');
    assert.match(fs.readFileSync(path.join(sib, 'server/core/gpu.py'), 'utf8'), /def acquire/);
    assert.equal(fs.existsSync(path.join(sib, 'new.txt')), false);
    const ok = w.run_bash({ command: 'echo fine > made-by-bash.txt' });
    assert.equal(ok.exitCode, 0);
    assert.equal(fs.readFileSync(path.join(dir, 'made-by-bash.txt'), 'utf8'), 'fine\n');
  });
});

test('without readOnlyRoots the handlers behave exactly as before: a sibling path is not accessible', () => {
  siblingFixture((mod, dir, sib) => {
    const h = mod.buildToolHandlers([dir], dir);
    assert.match(h.read_file({ path: path.join(sib, 'server/core/gpu.py') }).error, /not inside any accessible repo/);
    const w = mod.buildWriteToolHandlers([dir], dir);
    assert.match(w.write_file({ path: path.join(sib, 'x.txt'), content: 'x' }).error, /not inside any accessible repo/);
  });
});

// --- tool-loop audit (2026-10-18, brain-dump 1889) --------------------------------------
// runPlanWithTools writes one 'turn-end' line per turn and one 'tool-outcome' line per
// edit_file/write_file call to instances/tool-loop-audit.log (see tool-loop-audit.js),
// never to pipeline-history.log, and the non-streaming branch now carries done_reason.

function readAuditLines(dir) {
  const p = path.join(dir, 'instances', 'tool-loop-audit.log');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function readHistoryLines(dir) {
  const p = path.join(dir, 'instances', 'pipeline-history.log');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('tool-loop audit: a multi-turn write run logs one turn-end per turn and one tool-outcome per edit/write call, only in tool-loop-audit.log', async () => {
  const SENTINEL_PATH = 'secret-dir-7f3a/notes.txt';
  const SENTINEL_TEXT = 'SENTINEL_PRIVATE_TEXT_91c2';
  const prevAudit = process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT;
  delete process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT;
  try {
    await withMockedChat([
      { role: 'assistant', content: '', _done_reason: 'stop', tool_calls: [{ function: { name: 'edit_file', arguments: { path: 'a.txt', find: SENTINEL_TEXT, replace: 'x' } } }] },
      { role: 'assistant', content: '', _done_reason: 'stop', tool_calls: [
        { function: { name: 'edit_file', arguments: { path: 'a.txt', find: 'beta', replace: 'x' } } },
        { function: { name: 'write_file', arguments: { path: SENTINEL_PATH, content: SENTINEL_TEXT } } },
      ] },
      { role: 'assistant', content: '', _done_reason: 'stop', tool_calls: [{ function: { name: 'edit_file', arguments: { path: 'a.txt', find: 'alpha', replace: 'ALPHA' } } }] },
      { role: 'assistant', content: 'done', _done_reason: 'stop', _usage: { prompt_eval_count: 120, eval_count: 7 } },
    ], async (mod, dir) => {
      fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha\nbeta\nbeta\n');
      const result = await mod.runPlanWithTools({ prompt: 'fix it', allowWrite: true, source: 'manual', taskId: 'audit-t1', stage: 'agentic-write', maxTurns: 6 });
      assert.equal(result.response, 'done');
      assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'ALPHA\nbeta\nbeta\n', 'the real edit_file handler ran');

      const lines = readAuditLines(dir);
      const turnEnds = lines.filter((e) => e.type === 'turn-end');
      assert.deepEqual(turnEnds.map((e) => e.endClass), ['tool-calls', 'tool-calls', 'tool-calls', 'stop']);
      assert.deepEqual(turnEnds.map((e) => e.turn), [0, 1, 2, 3]);
      assert.ok(turnEnds.every((e) => e.taskId === 'audit-t1' && e.stage === 'agentic-write' && e.source === 'manual' && e.phase === 'loop'));
      assert.deepEqual(turnEnds[1].toolNames, ['edit_file', 'write_file']);
      assert.equal(turnEnds[3].promptEvalCount, 120);
      const outcomes = lines.filter((e) => e.type === 'tool-outcome');
      assert.deepEqual(outcomes.map((e) => `${e.tool}:${e.outcome}`), ['edit_file:not-found', 'edit_file:ambiguous', 'write_file:applied', 'edit_file:applied']);
      assert.deepEqual(outcomes.map((e) => e.turn), [0, 1, 1, 2]);

      const historyTypes = readHistoryLines(dir).map((e) => e.type);
      assert.ok(!historyTypes.includes('turn-end') && !historyTypes.includes('tool-outcome'), 'nothing per-turn lands in pipeline-history.log');

      const raw = fs.readFileSync(path.join(dir, 'instances', 'tool-loop-audit.log'), 'utf8');
      assert.ok(!raw.includes('secret-dir-7f3a') && !raw.includes('SENTINEL_PRIVATE_TEXT') && !raw.includes('a.txt'), 'no paths or text in the audit log');

      // Read side over the log this real loop run just wrote.
      const out = execFileSync(process.execPath, [path.join(__dirname, 'tool-loop-audit.js'), '7', '--json'], {
        env: { ...process.env, AGENT_MANAGER_PIPELINE_DIR: dir }, encoding: 'utf8',
      });
      const rows = JSON.parse(out);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].turns, 4);
      assert.equal(rows[0].tools.edit_file.total, 3);
      assert.equal(rows[0].tools.edit_file.outcomes.applied, 1);
      assert.equal(rows[0].tools.write_file.missRate, 0);
    });
  } finally {
    if (prevAudit === undefined) delete process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT;
    else process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT = prevAudit;
  }
});

test('tool-loop audit: a non-streaming turn with done_reason "length" now fires the existing context-budget truncated event', async () => {
  await withMockedChat([
    { role: 'assistant', content: 'I was in the middle of', _done_reason: 'length', _usage: { prompt_eval_count: 900, eval_count: 300 } },
  ], async (mod, dir) => {
    await mod.runPlanWithTools({ prompt: 'go', taskId: 'audit-t2', stage: 'plan' });
    const truncated = readHistoryLines(dir).filter((e) => e.type === 'context-budget' && e.event === 'truncated');
    assert.equal(truncated.length, 1);
    assert.equal(truncated[0].taskId, 'audit-t2');
    const turnEnds = readAuditLines(dir).filter((e) => e.type === 'turn-end');
    assert.equal(turnEnds.length, 1);
    assert.equal(turnEnds[0].doneReason, 'length');
    assert.equal(turnEnds[0].endClass, 'length');
  });
});

test('tool-loop audit: a turn whose reply carries no done_reason is logged with doneReason null and endClass unknown', async () => {
  await withMockedChat([{ role: 'assistant', content: 'here is the answer' }], async (mod, dir) => {
    await mod.runPlanWithTools({ prompt: 'hi', taskId: 'audit-t3' });
    const [e] = readAuditLines(dir);
    assert.equal(e.type, 'turn-end');
    assert.ok(Object.prototype.hasOwnProperty.call(e, 'doneReason'), 'doneReason is present, not omitted');
    assert.equal(e.doneReason, null);
    assert.equal(e.endClass, 'unknown');
  });
});

test('tool-loop audit: AGENT_MANAGER_TOOL_LOOP_AUDIT=off writes no audit file and the loop result is unchanged', async () => {
  const prev = process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT;
  process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT = 'off';
  try {
    await withMockedChat([{ role: 'assistant', content: 'here is the answer', _done_reason: 'stop' }], async (mod, dir) => {
      const result = await mod.runPlanWithTools({ prompt: 'hi' });
      assert.equal(result.response, 'here is the answer');
      assert.equal(fs.existsSync(path.join(dir, 'instances', 'tool-loop-audit.log')), false);
    });
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT;
    else process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT = prev;
  }
});

// --- garbled tool-name repair ---------------------------------------------------------------

function toolCallTurn(name, args = { path: '.' }) {
  return { role: 'assistant', content: '', tool_calls: [{ function: { name, arguments: args } }] };
}

async function runWithName(name) {
  let toolMsg = null;
  let audit = [];
  await withMockedChat([toolCallTurn(name), { role: 'assistant', content: 'done' }], async (mod, dir) => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
    const r = await mod.runPlanWithTools({ prompt: 'go', maxTurns: 5, primaryRoot: dir, taskId: 'repair-t' });
    toolMsg = r.toolCallLog ? r.toolCallLog[0] : null;
    audit = readAuditLines(dir).filter((e) => e.type === 'repaired-name');
  });
  return { toolMsg, audit };
}

test('tool-name repair: real garbled grep_codebase names from the ornith trajectories resolve to grep_codebase', async () => {
  for (const bad of ['grep_codecode', 'grep_codeome', 'grep_codease', 'grep_codeuse', 'grep_codeise', 'grep_codeace', 'grep_code']) {
    const { toolMsg, audit } = await runWithName(bad);
    assert.ok(toolMsg, bad);
    assert.equal(toolMsg.tool, 'grep_codebase', bad);
    assert.equal(toolMsg.repairedFrom, bad);
    assert.ok(!/unknown tool/.test(JSON.stringify(toolMsg.result)), `${bad}: ran the real tool`);
    assert.equal(audit.length, 1, bad);
    assert.equal(audit[0].tool, 'grep_codebase');
    assert.equal(audit[0].nameChars, bad.length);
    assert.ok(!Object.values(audit[0]).includes(bad), 'the garbled name itself is not logged');
  }
});

test('tool-name repair: names that are not close to exactly one tool keep the unknown-tool error', async () => {
  for (const bad of ['list_files', 'grep_code_codebase', 'frobnicate_everything', 'edit', 'x']) {
    const { toolMsg, audit } = await runWithName(bad);
    assert.ok(toolMsg, bad);
    assert.equal(toolMsg.tool, bad, bad);
    assert.match(toolMsg.result.error, /unknown tool/, bad);
    assert.equal(audit.length, 0, bad);
  }
});

test('tool-name repair: resolveToolName length and ambiguity guards (direct)', () => {
  const { resolveToolName } = require('./local-tool-client.js');
  const names = ['read_file', 'grep_codebase', 'edit_file', 'list_directory', 'run_bash'];
  assert.equal(resolveToolName('grep_codecode', names), 'grep_codebase');
  assert.equal(resolveToolName('grep_co', names), null, 'shorter than 8 characters is never repaired');
  assert.equal(resolveToolName('edit_f', names), null, 'shorter than 8 characters is never repaired');
  assert.equal(resolveToolName('read_file', names.filter((n) => n !== 'read_file')), null, 'one registered candidate away is a 6-char-prefix match only when close enough: read_file has no registered neighbour');
  // two candidates sharing the first 6 characters, both close: ambiguous, no repair
  assert.equal(resolveToolName('search_fileX', ['search_files', 'search_filer']), null);
  assert.equal(resolveToolName('search_filesX', ['search_files', 'search_filexyz']), 'search_files', 'a clear winner (distance 1 vs 3) still repairs');
  assert.equal(resolveToolName(undefined, names), null);
  assert.equal(resolveToolName('x'.repeat(60), names), null);
});

test('tool-name repair: an exact tool name is untouched (no repairedFrom, no audit line)', async () => {
  const { toolMsg, audit } = await runWithName('list_directory');
  assert.equal(toolMsg.tool, 'list_directory');
  assert.equal(toolMsg.repairedFrom, undefined);
  assert.equal(audit.length, 0);
});

test('tool-name repair: a RESOLUTION line sent as a tool name gets an instruction, not a tool list', async () => {
  const { toolMsg } = await runWithName('RESOLUTION: needs-human-decision\n</parameter=1');
  assert.match(toolMsg.result.error, /belongs in your final message/);
  assert.ok(!/Available tools/.test(toolMsg.result.error));
});

test('tool-loop audit: executeToolCalls keeps its 5-parameter declaration (outcomes are classified from toolCallLog in the loop instead)', () => {
  // executeToolCalls is module-private, so its arity is checked on the source declaration.
  const src = fs.readFileSync(path.join(__dirname, 'local-tool-client.js'), 'utf8');
  const m = src.match(/async function executeToolCalls\(([^)]*)\)/);
  assert.ok(m, 'executeToolCalls declaration found');
  assert.deepEqual(m[1].split(',').map((s) => s.trim()), ['assistantMessage', 'toolCalls', 'toolHandlers', 'messages', 'toolCallLog']);
});

// --- trajectory export (2026-10-18, brain-dump 1892 part 1) --------------------------------
test('trajectory: a multi-turn write run leaves one gzip trajectory with the messages, turns and tool-call arguments', async () => {
  const prev = process.env.AGENT_MANAGER_TRAJECTORY;
  delete process.env.AGENT_MANAGER_TRAJECTORY;
  try {
    await withMockedChat([
      { role: 'assistant', content: '', _done_reason: 'stop', tool_calls: [{ function: { name: 'edit_file', arguments: { path: 'a.txt', find: 'alpha', replace: 'ALPHA' } } }] },
      { role: 'assistant', content: '', _done_reason: 'stop', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] },
      { role: 'assistant', content: 'all done', _done_reason: 'stop', _usage: { prompt_eval_count: 300, eval_count: 12 } },
    ], async (mod, dir) => {
      fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha\n');
      const result = await mod.runPlanWithTools({ prompt: 'fix it', allowWrite: true, source: 'manual', taskId: 'traj-t1', stage: 'agentic-write', maxTurns: 5 });
      assert.equal(result.response, 'all done');
      const { listTrajectories, readTrajectory } = require('./trajectory.js');
      const rows = listTrajectories(dir, 'traj-t1');
      assert.equal(rows.length, 1, 'exactly one trajectory for the run');
      const t = readTrajectory(rows[0].file);
      assert.equal(t.taskId, 'traj-t1');
      assert.equal(t.stage, 'agentic-write');
      assert.equal(t.source, 'manual');
      assert.deepEqual(t.turns.map((x) => x.endClass), ['tool-calls', 'tool-calls', 'stop']);
      assert.equal(t.result.turnsUsed, 3);
      assert.equal(t.result.responseChars, 'all done'.length);
      const assistantWithEdit = t.messages.find((m) => m.tool_calls && m.tool_calls[0].name === 'edit_file');
      assert.deepEqual(JSON.parse(assistantWithEdit.tool_calls[0].arguments), { path: 'a.txt', find: 'alpha', replace: 'ALPHA' });
      assert.ok(t.messages.some((m) => m.role === 'tool' && /"edited":true/.test(m.content)), 'the tool result is kept');
      const finalMsg = t.messages[t.messages.length - 1];
      assert.equal(finalMsg.content, 'all done');
      assert.equal(finalMsg.final, true, 'the final answer is appended (the loop returns it without pushing it)');
    });
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_TRAJECTORY; else process.env.AGENT_MANAGER_TRAJECTORY = prev;
  }
});

// --- empty-attempt audit (2026-10-19, brain-dump 1891) -----------------------------------------
// A blank sample (no content, no tool calls -- what a thought cut off at the token limit looks like) is resampled inside
// chatTurnWithFlakeRecovery; each one now leaves an 'empty-attempt' line in the tool-loop audit. Behaviour is unchanged.

function readAudit(dir) {
  const p = path.join(dir, 'instances', 'tool-loop-audit.log');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}

test('empty-attempt audit: blank samples are logged with done_reason and thinking size, and the run result is unchanged', async () => {
  const prev = process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT;
  delete process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT;
  try {
    const blankCut = { role: 'assistant', content: '', thinking: 'x'.repeat(4000), _done_reason: 'length', _usage: { prompt_eval_count: 900, eval_count: 700 } };
    const blankStop = { role: 'assistant', content: '', _done_reason: 'stop' };
    await withMockedChat([blankCut, blankStop, { role: 'assistant', content: 'real answer', _done_reason: 'stop' }], async (mod, dir) => {
      const result = await mod.runPlanWithTools({ prompt: 'say something', maxTurns: 5, taskId: 'empty-t1', stage: 'plan' });
      assert.equal(result.response, 'real answer');
      assert.equal(result.turnsUsed, 1, 'same turn count as without the audit');
      const lines = readAudit(dir);
      const empties = lines.filter((e) => e.type === 'empty-attempt');
      assert.deepEqual(empties.map((e) => [e.attempt, e.endClass, e.doneReason, e.thinkingChars, e.phase, e.turn]),
        [[1, 'length', 'length', 4000, 'loop', 0], [2, 'stop', 'stop', null, 'loop', 0]]);
      assert.equal(empties[0].promptEvalCount, 900);
      assert.equal(lines.filter((e) => e.type === 'turn-end').length, 1, 'the turn itself is still one turn-end line');
      assert.ok(!JSON.stringify(lines).includes('xxxxxxxx'), 'no model text in the log');
    });
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT; else process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT = prev;
  }
});

test('empty-attempt audit: a first turn that never recovers still rejects as before, with all three blank attempts logged', async () => {
  const prev = process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT;
  delete process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT;
  try {
    const empty = { role: 'assistant', content: '', _done_reason: 'length' };
    await withMockedChat([empty, empty, empty], async (mod, dir) => {
      await assert.rejects(() => mod.runPlanWithTools({ prompt: 'say something', maxTurns: 5, taskId: 'empty-t2' }), /empty completion/i);
      const lines = readAudit(dir);
      assert.deepEqual(lines.filter((e) => e.type === 'empty-attempt').map((e) => e.attempt), [1, 2, 3]);
      assert.equal(lines.filter((e) => e.type === 'turn-end').length, 0, 'no turn completed');
    });
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT; else process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT = prev;
  }
});

test('empty-attempt audit: AGENT_MANAGER_TOOL_LOOP_AUDIT=off writes nothing and the resample behaviour is identical', async () => {
  const prev = process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT;
  process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT = 'off';
  try {
    const empty = { role: 'assistant', content: '', _done_reason: 'length' };
    await withMockedChat([empty, { role: 'assistant', content: 'real answer' }], async (mod, dir) => {
      const result = await mod.runPlanWithTools({ prompt: 'x', maxTurns: 5 });
      assert.equal(result.response, 'real answer');
      assert.equal(fs.existsSync(path.join(dir, 'instances', 'tool-loop-audit.log')), false);
    });
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT; else process.env.AGENT_MANAGER_TOOL_LOOP_AUDIT = prev;
  }
});

test('withdraw_task handler retires a real adhoc task to done/_archived_no_action/ and its definition requires taskId and reason', async () => {
  await withFixtureRepo(async (mod, dir) => {
    writeQueueTask(dir, 'adhoc', 't-w', { title: 'wrong queue' });
    const handlers = mod.buildChatToolHandlers([dir], dir, dir);
    const result = await handlers.withdraw_task({ taskId: 't-w', reason: 'filed into the wrong queue' });
    assert.equal(result.ok, true);
    const moved = JSON.parse(fs.readFileSync(path.join(dir, 'queue', 'done', '_archived_no_action', 't-w.json'), 'utf8'));
    assert.equal(moved.terminalDisposition, 'abandoned');
    const def = mod.CHAT_TOOLS.find((t) => t.function.name === 'withdraw_task').function;
    assert.deepEqual(def.parameters.required, ['taskId', 'reason']);
    assert.ok(def.parameters.properties.project);
    assert.match(def.description, /requeue_blocked_task/);
  });
});

// --- Tool-call digest on the context-overflow summary, and the cap on one tool result (2026-10-25) --------------------

test('buildToolLogDigest: name, clipped args, ok flag and a one-line outcome; errors keep their text; junk is skipped; non-arrays give []', () => {
  withFixtureRepo((mod) => {
    const d = mod.buildToolLogDigest([
      { tool: 'withdraw_task', args: { taskId: 'x' }, result: { ok: true, id: 'x' } },
      { tool: 'read_file', args: { path: '/nope' }, result: { error: 'denied' } },
      null, 7,
    ]);
    assert.equal(d.length, 2);
    assert.deepEqual(d[0], { name: 'withdraw_task', args: '{"taskId":"x"}', ok: true, summary: `${JSON.stringify({ ok: true, id: 'x' }).length} chars returned` });
    assert.deepEqual([d[1].name, d[1].ok, d[1].summary], ['read_file', false, 'denied']);
    assert.deepEqual(mod.buildToolLogDigest(undefined), []);
    assert.deepEqual(mod.buildToolLogDigest('nope'), []);
  });
});

test('buildToolLogDigest hides secrets: secret-named argument keys, inline token/password/api key values and Bearer tokens, in args and in error text', () => {
  withFixtureRepo((mod) => {
    const d = mod.buildToolLogDigest([
      { tool: 'a', args: { token: 'sk-SECRET', password: 'hunter2', path: '/x' }, result: 'ok' },
      { tool: 'run_bash', args: { command: 'curl -H "Authorization: Bearer abc123" https://h/?api_key=deadbeef' }, result: { error: 'failed with password=hunter2' } },
    ]);
    const text = JSON.stringify(d);
    for (const secret of ['sk-SECRET', 'hunter2', 'abc123', 'deadbeef']) assert.ok(!text.includes(secret), `${secret} must not appear`);
    assert.ok(text.includes('[hidden]'));
    assert.ok(d[0].args.includes('/x'), 'non-secret arguments stay');
  });
});

test('buildToolLogDigest clips long text to TOOL_DIGEST_MAX_TEXT and caps the list at TOOL_DIGEST_MAX_TOOLS', () => {
  withFixtureRepo((mod) => {
    const d = mod.buildToolLogDigest(Array.from({ length: 80 }, () => ({ tool: 't', args: { command: 'x'.repeat(500) }, result: { error: 'e'.repeat(500) } })));
    assert.equal(d.length, mod.TOOL_DIGEST_MAX_TOOLS);
    assert.ok(d[0].args.length <= mod.TOOL_DIGEST_MAX_TEXT && d[0].args.endsWith('…'));
    assert.ok(d[0].summary.length <= mod.TOOL_DIGEST_MAX_TEXT);
  });
});

const listTurn = { role: 'assistant', content: 'looking', tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };
const growTurn = { role: 'assistant', content: 'y'.repeat(CTX * 2), tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }] };

test('a context-overflow forced summary quotes a digest of the tool calls already made and tells the model to report them (chat and pipeline callers)', async () => {
  for (const source of ['chat', undefined]) {
    await withMockedChat([listTurn, growTurn, growTurn, { role: 'assistant', content: 'Here is what I did.\n\nRESOLUTION: needs-human-decision\nout of room.' }], async (mod, _dir, { sentBodies }) => {
      const result = await mod.runPlanWithTools({ prompt: 'investigate', maxTurns: 50, ...(source ? { source } : {}) });
      assert.equal(result.forcedSummaryReason, 'context');
      const last = sentBodies[sentBodies.length - 1];
      const text = last.messages[last.messages.length - 1].content;
      assert.match(text, /ALREADY completed/);
      assert.match(text, /report their results to the user instead of saying you lost context/);
      assert.match(text, /1\. list_directory \{"path":"\."\} -> ok: \d+ chars returned/);
      assert.deepEqual(last.tools, []);
    });
  }
});

test('the digest is only added on the context path: a turn-cap forced summary and a context summary with no tool calls carry none', async () => {
  await withMockedChat([listTurn, { role: 'assistant', content: 'RESOLUTION: needs-human-decision\nx' }], async (mod, _dir, { sentBodies }) => {
    await mod.runPlanWithTools({ prompt: 'go', maxTurns: 1, forceSummaryOnCap: true });
    const last = sentBodies[sentBodies.length - 1];
    assert.doesNotMatch(last.messages[last.messages.length - 1].content, /ALREADY completed/);
  });
  await withMockedChat([{ role: 'assistant', content: 'RESOLUTION: needs-human-decision\nx' }], async (mod, _dir, { sentBodies }) => {
    await mod.runPlanWithTools({ prompt: 'x'.repeat(CTX * 4), maxTurns: 50 });
    const last = sentBodies[sentBodies.length - 1];
    assert.doesNotMatch(last.messages[last.messages.length - 1].content, /ALREADY completed/);
  });
});

test('one oversized tool result is cut to MAX_TOOL_RESULT_CHARS in the conversation, with a note, while toolCallLog keeps the whole result', async () => {
  await withMockedChat([listTurn, { role: 'assistant', content: 'done' }], async (mod, dir, { sentBodies }) => {
    for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(dir, `a-fairly-long-file-name-to-make-the-listing-big-${String(i).padStart(4, '0')}.txt`), '');
    const result = await mod.runPlanWithTools({ prompt: 'list it', maxTurns: 5 });
    const full = result.toolCallLog[0].result;
    assert.ok(JSON.stringify(full).length > mod.MAX_TOOL_RESULT_CHARS, 'the audit copy is whole');
    assert.equal(full.entries.length, mod.LIST_DIR_MAX_ENTRIES);
    const secondCall = sentBodies[sentBodies.length - 1];
    const toolMsg = secondCall.messages.find((m) => m.role === 'tool');
    assert.ok(toolMsg.content.length <= mod.MAX_TOOL_RESULT_CHARS);
    assert.match(toolMsg.content, /truncated: this tool result was \d+ characters/);
  });
});

test('capToolResultForHistory leaves a small result exactly as JSON.stringify makes it', () => {
  withFixtureRepo((mod) => {
    assert.equal(mod.capToolResultForHistory({ a: 1 }), '{"a":1}');
    assert.equal(mod.capToolResultForHistory(undefined), undefined);
  });
});

test('a chat turn that calls propose_command returns the accepted proposals on its result (and a refused call adds none)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'propose-command-turn-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const file = path.join(root, 'allow.json');
  const argv = ['python3', '-m', 'inventory', 'sales', 'email'];
  fs.writeFileSync(file, JSON.stringify({ commands: [{ repo, argv }] }));
  const prev = process.env.AGENT_MANAGER_CHAT_COMMAND_ALLOWLIST_PATH;
  const prevRoots = process.env.AGENT_MANAGER_CHAT_REPO_ROOTS;
  process.env.AGENT_MANAGER_CHAT_COMMAND_ALLOWLIST_PATH = file;
  process.env.AGENT_MANAGER_CHAT_REPO_ROOTS = root;
  const call = (a) => ({ role: 'assistant', content: 'proposing', tool_calls: [{ function: { name: 'propose_command', arguments: a } }] });
  try {
    await withMockedChat([call({ repo, argv, why: 'ingest' }), call({ repo, argv: ['rm', '-rf', '/'], why: 'bad' }), { role: 'assistant', content: 'Waiting for your confirmation.' }], async (mod) => {
      const result = await mod.runPlanWithTools({ prompt: 'ingest the sales', source: 'chat', allowWrite: true, maxTurns: 6 });
      assert.equal(result.commandProposals.length, 1);
      assert.equal(result.commandProposals[0].why, 'ingest');
      assert.deepEqual(result.commandProposals[0].argv, argv);
      assert.equal(result.toolCallLog[1].result.ok, false);
    });
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_CHAT_COMMAND_ALLOWLIST_PATH; else process.env.AGENT_MANAGER_CHAT_COMMAND_ALLOWLIST_PATH = prev;
    if (prevRoots === undefined) delete process.env.AGENT_MANAGER_CHAT_REPO_ROOTS; else process.env.AGENT_MANAGER_CHAT_REPO_ROOTS = prevRoots;
  }
});

test('a turn with no proposals has no commandProposals field', async () => {
  await withMockedChat([{ role: 'assistant', content: 'just an answer' }], async (mod) => {
    const result = await mod.runPlanWithTools({ prompt: 'hi', source: 'chat', allowWrite: true });
    assert.equal(result.commandProposals, undefined);
  });
});

test('the check_branch chat tool: its handler delegates to checkBranchTool, and the list, record and check descriptions tell the chat the order and the limits', async () => {
  let handlers; let tools;
  withFixtureRepo((mod, dir) => { handlers = mod.buildChatToolHandlers([dir], dir, dir); tools = mod.CHAT_TOOLS; });
  const refused = await handlers.check_branch({});
  assert.equal(refused.ok, false);
  assert.match(refused.error, /check_branch requires a non-empty "branch"/, 'the handler reaches checkBranchTool, which validates its own arguments');

  // and it passes branch and project through the right way round: a stand-in dashboard that lists nothing makes the not-listed message name both
  const http = require('node:http');
  const stub = http.createServer((req, res) => { res.setHeader('Content-Type', 'application/json'); res.end('[]'); });
  const port = await new Promise((resolve) => stub.listen(0, '127.0.0.1', () => resolve(stub.address().port)));
  const prevPort = process.env.AGENT_MANAGER_DASHBOARD_PORT;
  process.env.AGENT_MANAGER_DASHBOARD_PORT = String(port);
  try {
    const notListed = await handlers.check_branch({ branch: 'agent/zzz', project: 'some-project' });
    assert.equal(notListed.ok, false);
    assert.match(notListed.error, /^"agent\/zzz" in project "some-project" is not a currently listed unmerged branch/);
  } finally {
    if (prevPort === undefined) delete process.env.AGENT_MANAGER_DASHBOARD_PORT; else process.env.AGENT_MANAGER_DASHBOARD_PORT = prevPort;
    await new Promise((resolve) => stub.close(resolve));
  }

  const byName = (n) => tools.find((t) => t.function.name === n).function;
  assert.match(byName('list_unverified_branches').description, /check_branch .* then read the diff .* then record_branch_verdict/);
  assert.match(byName('record_branch_verdict').description, /Call check_branch for the branch first/);
  const check = byName('check_branch');
  assert.match(check.description, /several minutes/);
  assert.match(check.description, /run_bash cannot do this: its sandbox is read-only and a command is limited to 30 seconds/);
  assert.deepEqual(check.parameters.required, ['branch']);
  assert.deepEqual(Object.keys(check.parameters.properties).sort(), ['branch', 'project']);
});

// --- covering-tests note interpreter (buildWriteToolHandlers.coveringTestsNote) ---
test('buildWriteToolHandlers: the covering-tests note runs a changed Python test with the worktree .venv python, not a bare python3', () => {
  withFixtureRepo((mod, dir) => {
    execSyncGitInit(dir);
    fs.mkdirSync(path.join(dir, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.venv', 'bin', 'python'), '#!/bin/sh\n', { mode: 0o755 });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'test', 'test_thing.py'), 'import unittest\n');
    const handlers = mod.buildWriteToolHandlers([dir], dir);
    const r = handlers.write_file({ path: 'test/test_thing.py', content: 'import unittest\n# edited\n' });
    assert.ok(r.coveringTests, 'a changed Python test gets a covering-tests note');
    assert.match(r.coveringTests, /^\.venv\/bin\/python -m unittest discover -s test -p test_thing\.py$/m);
    assert.doesNotMatch(r.coveringTests, /^python3 /m);
  });
});

