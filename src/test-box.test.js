'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Isolation of the places that run drafted code (src/test-box.js, src/sandbox.js). Nothing here signals a process: isolation is read from inside (a
// namespace id and a process group), never proved by trying to reach something outside. The only processes ever ended are a box's own, by a time limit.
// "A machine that cannot isolate" is a fake `unshare` / `bwrap` put first on PATH.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { boxed, isolationError, BOX_ARGS } = require('./test-box.js');
const { clearBwrapPathCache, isolationFailure } = require('./sandbox.js');
const { runSandboxed, verifyDiff } = require('./review-verify.js');
const { runTestsOnBase, runExecutedVerificationStage } = require('./review-executed-verification.js');
const { runScopedTests } = require('./scoped-test-runner.js');
const { runAcceptanceCommand } = require('./acceptance-command-gate.js');
const { runBranchCheck, defaultExec } = require('./branch-check-runner.js');

const HOST_NS = fs.readlinkSync('/proc/self/ns/pid');
const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'test-box-'));
// For a directory the bwrap sandbox works in: the sandbox mounts its own /dev, which hides a TMPDIR under /dev/shm (scripts/with-test-tmp.js).
const sandboxScratch = () => fs.mkdtempSync(path.join(os.tmpdir().startsWith('/dev/') ? '/tmp' : os.tmpdir(), 'test-box-'));
const put = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
// A test file that records the namespace it ran in.
const nsTest = (log) => `const fs = require('node:fs');\nrequire('node:test')('ns', () => { require('./a.js'); fs.appendFileSync(${JSON.stringify(log)}, fs.readlinkSync('/proc/self/ns/pid') + '\\n'); });\n`;
const assertBoxed = (log) => {
  assert.ok(lines(log).length > 0, 'the test ran');
  for (const ns of lines(log)) assert.notStrictEqual(ns, HOST_NS, 'ran in the namespace of the caller');
};

// Runs fn with a fake program first on PATH.
async function withFake(name, script, fn) {
  const dir = scratch();
  const before = process.env.PATH;
  fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  process.env.PATH = `${dir}:${before}`;
  clearBwrapPathCache();
  try { return await fn(); } finally {
    process.env.PATH = before;
    clearBwrapPathCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const noUnshare = (fn) => withFake('unshare', "echo 'unshare: unshare failed: Operation not permitted' >&2; exit 1", fn);
const noBwrap = (fn) => withFake('bwrap', "echo 'bwrap: Creating new namespace failed: Operation not permitted' >&2; exit 1", fn);
const WHY = /no process isolation: unshare exited 1: unshare: unshare failed: Operation not permitted/;

// A real repository: main, and a branch `feature` with the given files; main is checked out.
function repoWith(files) {
  const root = scratch();
  const git = (...args) => {
    const r = spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    return r.stdout;
  };
  git('init', '-q', '-b', 'main');
  put(root, 'package.json', '{}\n');
  put(root, 'src/a.js', "module.exports = 1;\n");
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'feature');
  for (const [rel, text] of Object.entries(files)) put(root, rel, text);
  git('add', '-A');
  git('commit', '-q', '-m', 'feature');
  const sha = git('rev-parse', 'HEAD').trim();
  const diff = git('diff', 'main', 'feature');
  git('checkout', '-q', 'main');
  git('remote', 'add', 'origin', root);
  git('fetch', '-q', 'origin');
  return { root, sha, diff };
}

test('a boxed command runs in its own PID namespace and process group, and keeps its arguments and exit status', () => {
  assert.strictEqual(isolationError(60000), null);
  const code = 'const fs = require("node:fs"); const s = fs.readFileSync("/proc/self/stat", "utf8"); console.log(JSON.stringify([process.pid, fs.readlinkSync("/proc/self"), fs.readlinkSync("/proc/self/ns/pid"), Number(s.slice(s.lastIndexOf(")") + 2).split(" ")[2]), process.argv.slice(1)])); process.exit(3)';
  const b = boxed(process.execPath, ['-e', code, 'a b', '$HOME', '"q"']);
  const r = spawnSync(b.cmd, b.args, { encoding: 'utf8' });
  assert.strictEqual(r.status, 3, r.stderr);
  const [pid, procSelf, ns, group, args] = JSON.parse(r.stdout);
  assert.ok(pid > 1, 'not the namespace\'s first process');
  assert.strictEqual(procSelf, String(pid), '/proc is the box\'s own');
  assert.notStrictEqual(ns, HOST_NS);
  assert.ok(group > 0, 'the process group is inside the box');
  assert.deepStrictEqual(args, ['a b', '$HOME', '"q"']);
  // Without the new session the same box is still in the caller's process group, which a signal to group 0 would reach.
  const same = spawnSync('unshare', [...BOX_ARGS.filter((a) => a !== 'setsid' && a !== '--wait'), 'cat', '/proc/self/stat'], { encoding: 'utf8' });
  assert.strictEqual(same.stdout.slice(same.stdout.lastIndexOf(')') + 2).split(' ')[2], '0', same.stderr);
});

test('the probe refuses a box that does not isolate, and says why', async () => {
  const answering = (out) => withFake('unshare', `printf '%s\\n' ${out}`, () => isolationError(60000));
  assert.strictEqual(await answering("'pid:[2]' '2 (c a) t) R 1 1 1 0'"), null);
  assert.match(await answering(`'${HOST_NS}' '2 (sh) R 1 1 1 0'`), /own PID namespace/);
  assert.match(await answering("''"), /own PID namespace/);
  assert.match(await answering("'pid:[2]' '2 (sh) R 1 0 0 0'"), /process group/);
  await noUnshare(() => assert.match(isolationError(60000), WHY));
  const before = process.env.PATH;
  process.env.PATH = '/nonexistent';
  try { assert.match(isolationError(60000), /unshare could not run: .*ENOENT/); } finally { process.env.PATH = before; }
});

test('the acceptance command runs boxed; without isolation it does not run and the result says why', async () => {
  const dir = scratch();
  try {
    const command = 'readlink /proc/self/ns/pid > seen.log';
    const ok = runAcceptanceCommand({ repoRoot: dir, command });
    assert.strictEqual(ok.ok, true, JSON.stringify(ok));
    assertBoxed(path.join(dir, 'seen.log'));
    const calls = [];
    const r = await noUnshare(() => runAcceptanceCommand({ repoRoot: dir, command, exec: (...a) => calls.push(a) }));
    assert.strictEqual(r.ok, false);
    assert.match(r.checks[0].detail, /^the acceptance command was not run -- /);
    assert.match(r.checks[0].detail, WHY);
    assert.deepStrictEqual(calls, []);
    const t0 = Date.now();
    assert.strictEqual(runAcceptanceCommand({ repoRoot: dir, command: 'sleep 20', timeoutMs: 3000 }).ok, false);
    assert.ok(Date.now() - t0 < 15000, `the time limit was not enforced: ${Date.now() - t0} ms`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the covering tests of a branch run boxed; without isolation none runs and the result says why', async () => {
  const out = scratch();
  const log = path.join(out, 'seen.log');
  const w = repoWith({ 'src/a.js': 'module.exports = 2;\n', 'src/a.test.js': nsTest(log) });
  const check = () => runBranchCheck({ repoRoot: w.root, branch: 'feature', headSha: w.sha, base: 'main' });
  try {
    const ok = await check();
    assert.deepStrictEqual(ok.checked.filter((c) => c.kind === 'tests').map((c) => [c.ok, c.command]), [[true, 'node --test src/a.test.js']], JSON.stringify(ok));
    assertBoxed(log);
    fs.rmSync(log);
    const r = await noUnshare(check);
    assert.strictEqual(r.testsRun, false);
    assert.ok(r.notRun.some((n) => n.startsWith('no test was run -- ') && WHY.test(n)), JSON.stringify(r.notRun));
    assert.deepStrictEqual(lines(log), []);
  } finally { fs.rmSync(out, { recursive: true, force: true }); fs.rmSync(w.root, { recursive: true, force: true }); }
});

test('the time limit of a boxed run ends everything in the box, including what the command started', async () => {
  const dir = scratch();
  const log = path.join(dir, 'beat.log');
  // A child that beats every 100 ms. Both processes end on their own after 20 s, so nothing can be left behind for long.
  const beat = `const fs = require('node:fs'); const end = Date.now() + 20000; const t = setInterval(() => { fs.appendFileSync(${JSON.stringify(log)}, 'beat\\n'); if (Date.now() > end) clearInterval(t); }, 100);`;
  const parent = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(beat)}], { detached: true, stdio: 'ignore' }).unref(); setTimeout(() => {}, 20000);`;
  try {
    const t0 = Date.now();
    const r = await defaultExec(process.execPath, ['-e', parent], { cwd: dir, env: process.env, timeoutMs: 3000, isolate: true });
    assert.strictEqual(r.timedOut, true, JSON.stringify(r));
    assert.ok(Date.now() - t0 < 15000, `the time limit was not enforced: ${Date.now() - t0} ms`);
    const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
    pause();
    const before = lines(log).length;
    assert.ok(before > 0, 'the child ran');
    pause();
    assert.strictEqual(lines(log).length, before, 'a process the command started outlived the run');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the scoped test gate runs boxed; without isolation or without the program it reports nothing', async () => {
  const dir = scratch();
  const log = path.join(dir, 'seen.log');
  put(dir, 'src/a.js', 'module.exports = 1;\n');
  put(dir, 'src/a.test.js', nsTest(log));
  put(dir, 'b.py', '');
  put(dir, 'test_b.py', '');
  try {
    assert.strictEqual(runScopedTests(dir, ['src/a.js']).passed, true);
    assertBoxed(log);
    assert.strictEqual(runScopedTests(dir, ['b.py'], { pythonBin: '/nonexistent/python' }), null, 'a missing interpreter is not a failed test');
    fs.rmSync(log);
    const said = [];
    const error = console.error;
    console.error = (m) => said.push(String(m));
    try {
      assert.strictEqual(await noUnshare(() => runScopedTests(dir, ['src/a.js'])), null);
    } finally { console.error = error; }
    assert.ok(said.some((m) => /no covering test was run/.test(m) && WHY.test(m)), said.join('\n'));
    assert.deepStrictEqual(lines(log), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the review\'s run of failing tests on the base is boxed; without isolation it throws, so nothing is excused', async () => {
  const dir = scratch();
  const log = path.join(dir, 'seen.log');
  put(dir, 'src/a.js', 'module.exports = 1;\n');
  put(dir, 'src/a.test.js', nsTest(log));
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    assert.deepStrictEqual(runTestsOnBase(dir, [{ file: 'src/a.test.js', name: 'ns' }]), []);
    assertBoxed(log);
    fs.rmSync(log);
    await noUnshare(() => assert.throws(() => runTestsOnBase(dir, [{ file: 'src/a.test.js', name: 'ns' }]), WHY));
    assert.deepStrictEqual(lines(log), []);
  } finally {
    if (context !== undefined) process.env.NODE_TEST_CONTEXT = context;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a base check that could not be boxed is written on the task and excuses nothing', async () => {
  const pipelineDir = scratch();
  const w = repoWith({ 'src/a.js': 'module.exports = 2;\n' });
  try {
    const task = { id: 't1', source: 'adhoc', domain: 'adhoc', adhocResolution: 'implemented', history: [], rawDiff: w.diff, acceptanceResults: [] };
    const failed = { status: 'failed', reasons: ['covering tests failed'], tests: { ran: ['src/a.test.js'], passed: false, failures: [{ file: 'src/a.test.js', name: 'ns' }] }, commands: [] };
    const result = await noUnshare(() => runExecutedVerificationStage({ task, repoRoot: w.root, pipelineDir, verifyDiffFn: () => failed, recordModelOutcome: () => {}, factCheckVerdict: 'pass' }));
    assert.strictEqual(result.verdict, 'blocked');
    assert.ok(task.history.some((h) => h.stage === 'advisory' && h.detail.startsWith('Base differential check not done: ') && WHY.test(h.detail)), JSON.stringify(task.history));
  } finally { for (const d of [pipelineDir, w.root]) fs.rmSync(d, { recursive: true, force: true }); }
});

test('the review sandbox has its own PID namespace and process group', () => {
  const dir = sandboxScratch();
  try {
    put(dir, 'see.test.js', "const fs = require('node:fs');\nrequire('node:test')('see', () => { const s = fs.readFileSync('/proc/self/stat', 'utf8'); fs.writeFileSync('seen.log', `${fs.readlinkSync('/proc/self/ns/pid')} ${s.slice(s.lastIndexOf(')') + 2).split(' ')[2]}\\n`); });\n");
    const r = runSandboxed({ worktreeDir: dir, bin: 'node', args: ['--test', 'see.test.js'], timeoutMs: 120000 });
    assert.strictEqual(r.ran, true, JSON.stringify(r));
    assert.strictEqual(r.exitCode, 0, r.output);
    const [ns, group] = lines(path.join(dir, 'seen.log'))[0].split(' ');
    assert.notStrictEqual(ns, HOST_NS);
    assert.ok(Number(group) > 0, `process group ${group} is outside the sandbox`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a sandbox that cannot be built is reported as not run, not as failing tests', async () => {
  const dir = scratch();
  const out = scratch();
  const log = path.join(out, 'seen.log');
  const w = repoWith({ 'src/a.js': 'module.exports = 2;\n', 'src/a.test.js': nsTest(log) });
  try {
    await noBwrap(() => {
      const r = runSandboxed({ worktreeDir: dir, bin: 'node', args: ['--version'], timeoutMs: 60000 });
      assert.strictEqual(r.ran, false);
      assert.match(r.reason, /^no process isolation, so nothing was run: bwrap: Creating new namespace failed/);
      const v = verifyDiff({ taskId: `test-box-${process.pid}`, rawDiff: w.diff, repoRoot: w.root, mainBranch: 'main' });
      assert.strictEqual(v.status, 'inconclusive', JSON.stringify(v));
      assert.match(v.reasons.join(' '), /no process isolation, so nothing was run: bwrap:/);
    });
    assert.deepStrictEqual(lines(log), []);
    // A command that ran and failed, or printed to stdout, is a result, whatever it wrote to stderr.
    assert.strictEqual(isolationFailure({ status: 1, stdout: 'not ok 1', stderr: 'bwrap: x' }), null);
    assert.strictEqual(isolationFailure({ status: 0, stdout: '', stderr: 'bwrap: x' }), null);
    assert.strictEqual(isolationFailure({ status: 1, stdout: '', stderr: 'AssertionError' }), null);
  } finally { for (const d of [dir, out, w.root]) fs.rmSync(d, { recursive: true, force: true }); }
});
