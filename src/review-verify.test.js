'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { capFailureMessages, pythonTestArgs, pythonTestCommandNote, deriveVerdict } = require('./review-verify.js');

describe('deriveVerdict', () => {
  it('a passed verdict resting on tests or on a confirmed command is passed', () => {
    assert.equal(deriveVerdict({ verdict: 'passed', basis: 'tests' }), 'passed');
    assert.equal(deriveVerdict({ verdict: 'passed', basis: 'command' }), 'passed');
  });

  it('a passed verdict with no recognised basis is NOT passed (no false applied claim)', () => {
    assert.equal(deriveVerdict({ verdict: 'passed', basis: 'inconclusive', reason: 'noTestRan' }), 'inconclusive:noTestRan');
    assert.equal(deriveVerdict({ verdict: 'passed' }), 'inconclusive');
  });

  it('an inconclusive verdict is never passed, even with a tests basis', () => {
    assert.equal(deriveVerdict({ verdict: 'inconclusive', basis: 'tests' }), 'inconclusive');
    assert.equal(deriveVerdict({ verdict: 'inconclusive', basis: 'inconclusive', reason: 'notRun' }), 'inconclusive:notRun');
  });

  it('an ordinary failure stays failed and never gains a reason', () => {
    assert.equal(deriveVerdict({ verdict: 'failed', basis: 'tests' }), 'failed');
    assert.equal(deriveVerdict({ verdict: 'failed', basis: 'tests', reason: 'x' }), 'failed');
  });

  it('a missing or non-object verdict is inconclusive', () => {
    assert.equal(deriveVerdict(null), 'inconclusive');
    assert.equal(deriveVerdict(undefined), 'inconclusive');
    assert.equal(deriveVerdict('passed'), 'inconclusive');
  });
});

describe('python test command note', () => {
  it('each command line is the reviewer pythonTestArgs for the same placeholder path', () => {
    const lines = pythonTestCommandNote().split('\n').filter((l) => l.startsWith('python3 '));
    assert.deepEqual(lines, [
      'python3 ' + pythonTestArgs(['<folder>/<test_file>.py'], () => '').join(' '),
      'python3 ' + pythonTestArgs(['test/<test_file>.py'], () => '').join(' '),
      'python3 ' + pythonTestArgs(['<folder>/<test_file>.py'], () => 'import pytest\n').join(' '),
    ]);
  });

  it('states the repo root, no cd, no PYTHONPATH, and fixing imports inside the test file', () => {
    const note = pythonTestCommandNote();
    assert.match(note, /repo root/);
    assert.match(note, /no cd/);
    assert.match(note, /no PYTHONPATH/);
    assert.match(note, /sys\.path/);
    assert.match(note, /never by changing the command/);
  });
});

describe('capFailureMessages', () => {
  it('returns empty array unchanged when given empty array', () => {
    const result = capFailureMessages([], 100);
    assert.deepEqual(result, []);
  });

  it('returns non-array input unchanged', () => {
    const input = { message: 'test' };
    const result = capFailureMessages(input, 100);
    assert.equal(result, input);
  });

  it('keeps first failure message intact regardless of length', () => {
    const longMsg = 'x'.repeat(1000);
    const failures = [{ name: 'test1', message: longMsg }];
    const result = capFailureMessages(failures, 50);
    assert.equal(result[0].message, longMsg);
    assert.equal(result[0].name, 'test1');
  });

  it('caps later failure messages and adds marker', () => {
    const longMsg = 'x'.repeat(100);
    const failures = [
      { name: 'test1', message: 'short' },
      { name: 'test2', message: longMsg },
    ];
    const result = capFailureMessages(failures, 50);
    assert.equal(result[0].message, 'short');
    assert.equal(result[1].name, 'test2');
    assert.ok(result[1].message.endsWith('[Gate output truncated: 50 characters dropped]'));
    // 50 (kept) + 1 (newline) + 46 (marker) = 97
    assert.equal(result[1].message.length, 97);
  });

  it('preserves all test names even when capping', () => {
    const failures = [
      { name: 'test1', message: 'msg1' },
      { name: 'test2', message: 'msg2' },
      { name: 'test3', message: 'msg3' },
    ];
    const result = capFailureMessages(failures, 10);
    assert.deepEqual(result.map((f) => f.name), ['test1', 'test2', 'test3']);
  });

  it('caps each message individually when total exceeds MAX_OUTPUT_CHARS', () => {
    const longMsg = 'y'.repeat(5000);
    const failures = [
      { name: 'test1', message: 'short1' },
      { name: 'test2', message: longMsg },
      { name: 'test3', message: 'short3' },
    ];
    const result = capFailureMessages(failures, 4000);
    assert.equal(result[0].message, 'short1');
    assert.ok(result[1].message.endsWith('[Gate output truncated: 1000 characters dropped]'));
    assert.equal(result[2].message, 'short3');
    assert.deepEqual(result.map((f) => f.name), ['test1', 'test2', 'test3']);
  });

  it('handles messages shorter than max without capping', () => {
    const failures = [
      { name: 'test1', message: 'short1' },
      { name: 'test2', message: 'short2' },
    ];
    const result = capFailureMessages(failures, 100);
    assert.equal(result[0].message, 'short1');
    assert.equal(result[1].message, 'short2');
  });

  it('handles null/undefined messages gracefully', () => {
    const failures = [
      { name: 'test1', message: null },
      { name: 'test2', message: undefined },
    ];
    const result = capFailureMessages(failures, 100);
    assert.equal(result[0].message, null);
    assert.equal(result[1].message, '');
  });
});

describe('capFailureMessages with test names (plain strings)', () => {
  it('passes every name through as the same string, in order', () => {
    const names = ['first red test', 'end to end with real git: stale checkout', 'x'.repeat(5000)];
    const result = capFailureMessages(names, 10);
    assert.deepEqual(result, names);
    for (const n of result) assert.equal(typeof n, 'string');
  });

  it('keeps the differential check working: a name that also fails on the base is not new', () => {
    const { parseNodeTestFailures } = require('./scoped-test-runner.js');
    const withDiff = capFailureMessages(parseNodeTestFailures('not ok 1 - already red on the base\nok 2 - fine\nnot ok 3 - broken by the diff\n'), 4000);
    const onBase = parseNodeTestFailures('not ok 1 - already red on the base\nok 2 - fine\nok 3 - broken by the diff\n');
    assert.deepEqual(withDiff.filter((n) => !onBase.includes(n)), ['broken by the diff']);
    assert.deepEqual(withDiff.filter((n) => onBase.includes(n)), ['already red on the base']);
  });

  it('unwraps an object message to its text, never [object Object]', () => {
    const result = capFailureMessages([{ name: 'test1', message: { message: 'inner text' } }], 100);
    assert.equal(result[0].name, 'test1');
    assert.equal(result[0].message, 'inner text');
    assert.ok(!result[0].message.includes('[object Object]'));
  });

  it('caps objects and leaves names alone in a mixed list', () => {
    const result = capFailureMessages(['a name', { name: 't', message: 'y'.repeat(30) }], 10);
    assert.equal(result[0], 'a name');
    assert.equal(result[1].name, 't');
    assert.match(result[1].message, /^y{10}\n\[Gate output truncated: 20 characters dropped\]$/);
  });
});

describe('pythonSandboxUnresolvedDependency', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { pythonSandboxUnresolvedDependency } = require('./review-verify.js');
  const tmpRepo = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rv-py-repo-'));

  it('a module missing in the sandbox but importable on the host is named (the inconclusive case)', () => {
    const probed = [];
    const got = pythonSandboxUnresolvedDependency(['flask'], tmpRepo(), (n) => { probed.push(n); return n === 'flask'; });
    assert.equal(got, 'flask');
    assert.deepEqual(probed, ['flask']);
  });

  it('a module missing everywhere is not named (stays failed)', () => {
    const got = pythonSandboxUnresolvedDependency(['no_such_pkg_xyz'], tmpRepo(), () => false);
    assert.equal(got, null);
  });

  it('the repo own module is never named, even when the probe would confirm it (stays failed)', () => {
    const repo = tmpRepo();
    fs.writeFileSync(path.join(repo, 'feature_mod.py'), 'X = 1\n');
    let asked = false;
    const got = pythonSandboxUnresolvedDependency(['feature_mod'], repo, () => { asked = true; return true; });
    assert.equal(got, null);
    assert.equal(asked, false);
  });

  it('a repo package directory is also the repo own module', () => {
    const repo = tmpRepo();
    fs.mkdirSync(path.join(repo, 'featpkg'));
    const got = pythonSandboxUnresolvedDependency(['featpkg'], repo, () => true);
    assert.equal(got, null);
  });

  it('a dotted name is judged by its top-level package', () => {
    const probed = [];
    const got = pythonSandboxUnresolvedDependency(['flask.sub'], tmpRepo(), (n) => { probed.push(n); return true; });
    assert.equal(got, 'flask');
    assert.deepEqual(probed, ['flask']);
  });
});

describe('verifyDiff: a Python module missing only in the review sandbox', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { verifyDiff } = require('./review-verify.js');
  const PY_DIFF = 'diff --git a/src/a.py b/src/a.py\n--- a/src/a.py\n+++ b/src/a.py\n@@ -1 +1 @@\n-x = 1\n+x = 2\n';

  // A Python covering test that passes on the base and fails WITH the diff, dying on `No module named '<missing>'`.
  function pyDeps({ missing, probe }) {
    let applied = false;
    return {
      resolvePy: () => 'python3',
      prepare: (_repoRoot, _main, worktreeDir) => {
        fs.mkdirSync(path.join(worktreeDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(worktreeDir, 'src', 'a.py'), 'x = 2\n');
        fs.writeFileSync(path.join(worktreeDir, 'src', 'test_a.py'), 'import unittest\n');
        return { ok: true };
      },
      relink: () => [],
      precheck: { check: () => ({ ok: true }) },
      applyDiff: () => { applied = true; return { applied: true }; },
      unapplyDiff: () => { applied = false; return { applied: true }; },
      cleanup: () => {},
      findTests: () => ({ js: [], py: ['src/test_a.py'] }),
      pyProbe: () => probe,
      run: ({ bin, args }) => {
        // Only the unittest run dies on the missing module; the py_compile syntax check passes.
        if (bin !== 'python' || !(args || []).includes('unittest')) return { ran: true, exitCode: 0, timedOut: false, output: '', fullOutput: '', missingModules: [] };
        if (!applied) return { ran: true, exitCode: 0, timedOut: false, output: 'OK\n', fullOutput: 'OK\n', missingModules: [] };
        const out = `ERROR: test_a\nModuleNotFoundError: No module named '${missing}'\n`;
        return { ran: true, exitCode: 1, timedOut: false, output: out, fullOutput: out, missingModules: [missing] };
      },
    };
  }

  it('a module the host imports but the sandbox lacks gives inconclusive, naming the module', () => {
    const r = verifyDiff({ taskId: `pyfix-flask-${process.pid}`, rawDiff: PY_DIFF, repoRoot: '/nonexistent-repo', mainBranch: 'main', deps: pyDeps({ missing: 'flask', probe: (n) => n === 'flask' }) });
    assert.equal(r.status, 'inconclusive');
    assert.ok(r.reasons.join('\n').includes('flask'), `reasons: ${r.reasons.join(' | ')}`);
  });

  it('a module missing everywhere gives failed', () => {
    const r = verifyDiff({ taskId: `pyfix-nowhere-${process.pid}`, rawDiff: PY_DIFF, repoRoot: '/nonexistent-repo', mainBranch: 'main', deps: pyDeps({ missing: 'no_such_pkg_xyz', probe: () => false }) });
    assert.equal(r.status, 'failed');
  });

  it('the repo own module gives failed even when the probe would confirm it', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-py-own-'));
    fs.writeFileSync(path.join(repo, 'feature_mod.py'), 'X = 1\n');
    const r = verifyDiff({ taskId: `pyfix-own-${process.pid}`, rawDiff: PY_DIFF, repoRoot: repo, mainBranch: 'main', deps: pyDeps({ missing: 'feature_mod', probe: () => true }) });
    assert.equal(r.status, 'failed');
  });
});

describe('verifyDiff: a covering file that runs no test is inconclusive, never passed', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { verifyDiff } = require('./review-verify.js');
  const PY_DIFF = 'diff --git a/src/a.py b/src/a.py\n--- a/src/a.py\n+++ b/src/a.py\n@@ -1 +1 @@\n-x = 1\n+x = 2\n';

  function noTestDeps({ runner, fileText, out, code }) {
    let applied = false;
    return {
      resolvePy: () => 'python3',
      prepare: (_repoRoot, _main, worktreeDir) => {
        fs.mkdirSync(path.join(worktreeDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(worktreeDir, 'src', 'a.py'), 'x = 2\n');
        fs.writeFileSync(path.join(worktreeDir, 'src', 'test_a.py'), fileText);
        return { ok: true };
      },
      relink: () => [],
      precheck: { check: () => ({ ok: true }) },
      applyDiff: () => { applied = true; return { applied: true }; },
      unapplyDiff: () => { applied = false; return { applied: true }; },
      cleanup: () => {},
      findTests: () => ({ js: [], py: ['src/test_a.py'] }),
      pyProbe: () => false,
      run: ({ bin, args }) => {
        if (bin !== 'python' || !(args || []).includes(runner)) return { ran: true, exitCode: 0, timedOut: false, output: '', fullOutput: '', missingModules: [] };
        return { ran: true, exitCode: code, timedOut: false, output: out, fullOutput: out, missingModules: [] };
      },
    };
  }

  it('pytest exit 5 with no tests ran is inconclusive, naming file, runner and reason', () => {
    const r = verifyDiff({ taskId: `nt-pytest-${process.pid}`, rawDiff: PY_DIFF, repoRoot: '/nonexistent-repo', mainBranch: 'main', deps: noTestDeps({ runner: 'pytest', fileText: 'import pytest\n', out: 'no tests ran\n', code: 5 }) });
    assert.equal(r.status, 'inconclusive');
    const text = r.reasons.join('\n');
    assert.ok(text.includes('src/test_a.py'), text);
    assert.ok(text.includes('no tests ran (pytest)'), text);
    assert.notEqual(r.tests.passed, true);
  });

  it('unittest NO TESTS RAN is inconclusive, not failed', () => {
    const r = verifyDiff({ taskId: `nt-unittest-${process.pid}`, rawDiff: PY_DIFF, repoRoot: '/nonexistent-repo', mainBranch: 'main', deps: noTestDeps({ runner: 'unittest', fileText: 'import unittest\n', out: 'NO TESTS RAN\n', code: 5 }) });
    assert.equal(r.status, 'inconclusive');
    assert.ok(r.reasons.join('\n').includes('no tests ran (unittest)'), `reasons: ${r.reasons.join(' | ')}`);
  });

  const statusOf = (runner, out, code = 5) => verifyDiff({ taskId: `nt-line-${process.pid}`, rawDiff: PY_DIFF, repoRoot: '/nonexistent-repo', mainBranch: 'main',
    deps: noTestDeps({ runner, fileText: `import ${runner}\n`, out, code }) });

  it('only the summary line of the runner counts: a failing setUpClass or an error that prints the words is not read as no test ran', () => {
    const setUp = 'ERROR: setUpClass (test_a.T)\nValueError: no tests ran for this id\n\nRan 0 tests in 0.001s\n\nFAILED (errors=1)\n';
    assert.equal((statusOf('unittest', setUp).tests || {}).couldNotRun, undefined);
    assert.equal((statusOf('unittest', `NO TESTS RAN\n${setUp}`).tests || {}).couldNotRun, undefined);
    assert.equal((statusOf('unittest', 'the code said: no tests ran\n').tests || {}).couldNotRun, undefined);
    assert.equal((statusOf('pytest', 'ERROR src/test_a.py::test_x - ValueError\nno tests ran in 0.01s\n').tests || {}).couldNotRun, undefined);
    assert.equal(statusOf('unittest', '\nRan 0 tests in 0.000s\n\nNO TESTS RAN\n').tests.couldNotRun.length, 1);
    assert.equal(statusOf('pytest', '\n===== no tests ran in 0.01s =====\n').tests.couldNotRun.length, 1);
  });

  it('a file in which no test ran is never in ran or passedFiles, and a failure that names the pytest module is not read as pytest missing', () => {
    const none = statusOf('unittest', 'NO TESTS RAN\n');
    assert.deepEqual(none.tests.ran, []);
    assert.deepEqual(none.tests.passedFiles || [], []);
    assert.equal((statusOf('pytest', 'FAILED src/test_a.py::test_x - ImportError: No module named pytest\n1 failed\n', 1).tests || {}).couldNotRun, undefined);
    assert.equal(statusOf('pytest', '/usr/bin/python3: No module named pytest\n', 1).tests.couldNotRun.length, 1);
  });

  it('beside a timed-out file the reason of the file that could not run is kept', () => {
    const base = noTestDeps({ runner: 'unittest', fileText: 'import unittest\n', out: 'NO TESTS RAN\n', code: 5 });
    const deps = { ...base, findTests: () => ({ js: [], py: ['src/test_a.py', 'src/test_b.py'] }),
      prepare: (root, main, dir) => { const ok = base.prepare(root, main, dir); fs.writeFileSync(path.join(dir, 'src', 'test_b.py'), 'import unittest\n'); return ok; },
      run: (o) => ((o.args || []).some((x) => String(x).includes('test_b')) ? { ran: true, exitCode: null, timedOut: true, output: '', fullOutput: '', missingModules: [] } : base.run(o)) };
    const r = verifyDiff({ taskId: `nt-timeout-${process.pid}`, rawDiff: PY_DIFF + PY_DIFF.replaceAll('src/a.py', 'src/b.py'), repoRoot: '/nonexistent-repo', mainBranch: 'main', deps });
    assert.equal(r.status, 'inconclusive');
    assert.match(r.reasons.join('\n'), /could not run on src\/test_a\.py: no tests ran \(unittest\).*timed out/);
  });

  it('a later covering file that cannot start does not wipe out the file that could not run: never passed, also beside a confirmed command', () => {
    const base = noTestDeps({ runner: 'unittest', fileText: 'import unittest\n', out: 'NO TESTS RAN\n', code: 5 });
    const deps = { ...base, findTests: () => ({ js: [], py: ['src/test_a.py', 'src/test_b.py'] }),
      prepare: (root, main, dir) => { const ok = base.prepare(root, main, dir); fs.writeFileSync(path.join(dir, 'src', 'test_b.py'), `import unittest\n${'#'.repeat(200)}\n`); return ok; },
      run: (o) => ((o.args || []).some((x) => String(x).includes('test_b')) ? { ran: false, reason: 'bwrap sandbox unavailable' } : base.run(o)) };
    const r = verifyDiff({ taskId: `nt-nostart-${process.pid}`, rawDiff: PY_DIFF + PY_DIFF.replaceAll('src/a.py', 'src/b.py'), repoRoot: '/nonexistent-repo', mainBranch: 'main', deps,
      acceptanceResults: [{ criterion: 'compiles', check: '`python3 -m py_compile src/a.py`', pass: true }] });
    assert.ok(r.commands.some((c) => c.outcome === 'confirmed'), JSON.stringify(r.commands));
    assert.equal(r.status, 'inconclusive');
    assert.match(r.reasons.join('\n'), /could not run on src\/test_a\.py: no tests ran \(unittest\)/);
  });

  it('the only covering file cannot start (its first output line reads as a sandbox failure): never passed on the strength of a confirmed command', () => {
    const base = noTestDeps({ runner: 'unittest', fileText: 'import unittest\n', out: '', code: 0 });
    const deps = { ...base, run: (o) => ((o.args || []).includes('unittest') ? { ran: false, reason: 'no process isolation, so nothing was run: bwrap: x' } : base.run(o)) };
    const r = verifyDiff({ taskId: `nt-onlyfile-${process.pid}`, rawDiff: PY_DIFF, repoRoot: '/nonexistent-repo', mainBranch: 'main', deps,
      acceptanceResults: [{ criterion: 'compiles', check: '`python3 -m py_compile src/a.py`', pass: true }] });
    assert.ok(r.commands.some((c) => c.outcome === 'confirmed'), JSON.stringify(r.commands));
    assert.equal(r.status, 'inconclusive');
    assert.match(r.reasons.join('\n'), /could not run on src\/test_a\.py: no process isolation/);
  });

  it('a covering file that cannot start is kept as could-not-run, with what the other files showed, and the reviewers are not told that no test exists', () => {
    const base = noTestDeps({ runner: 'unittest', fileText: 'import unittest\n', out: 'Ran 1 test in 0.001s\n\nOK\n', code: 0 });
    const cannotStart = { ran: false, reason: 'no process isolation, so nothing was run: bwrap: x' };
    const diff = PY_DIFF + PY_DIFF.replaceAll('src/a.py', 'src/b.py');
    const accept = [{ criterion: 'compiles', check: '`python3 -m py_compile src/a.py`', pass: true }];
    // review-task.js reads its settings when it is loaded: throwaway folders, never the live ones, put back at once.
    const names = ['AGENT_MANAGER_REPO_ROOT', 'AGENT_MANAGER_PIPELINE_DIR'];
    const saved = names.map((n) => process.env[n]);
    const settings = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-cannot-start-'));
    for (const n of names) process.env[n] = settings;
    const { formatExecutedVerificationSection } = require('./review-task.js');
    names.forEach((n, i) => { if (saved[i] === undefined) delete process.env[n]; else process.env[n] = saved[i]; });
    const { summariseExecutedVerification } = require('./review-executed-verification.js');
    for (const [files, stuck] of [[['src/test_a.py'], 'test_a'], [['src/test_a.py', 'src/test_b.py'], 'test_a'], [['src/test_a.py', 'src/test_b.py'], 'test_b']]) {
      const deps = { ...base, findTests: () => ({ js: [], py: files }), run: (o) => ((o.args || []).some((x) => String(x).includes(stuck)) ? cannotStart : base.run(o)) };
      const r = verifyDiff({ taskId: `nt-kept-${process.pid}`, rawDiff: diff, repoRoot: '/nonexistent-repo', mainBranch: 'main', deps, acceptanceResults: accept });
      assert.equal(r.status, 'inconclusive');
      assert.ok(r.commands.some((c) => c.outcome === 'confirmed'), JSON.stringify(r.commands));
      assert.deepEqual(r.tests.couldNotRun.map((c) => c.file), [`src/${stuck}.py`]);
      assert.deepEqual(r.tests.ran, files.filter((f) => !f.includes(stuck)));
      assert.equal(r.tests.passed, null);
      const shown = formatExecutedVerificationSection(summariseExecutedVerification(r));
      assert.doesNotMatch(shown, /No covering test file could be found/);
      assert.match(shown, new RegExp(`NO test ran.*src/${stuck}\\.py`));
    }
  });

  it('a real failure stays a named failure when another covering file cannot start, in either order', () => {
    const failing = 'FAIL: test_x (test_b.T.test_x)\nAssertionError: 1 != 2\n\nRan 1 test in 0.001s\n\nFAILED (failures=1)\n';
    for (const [red, stuck] of [['test_a', 'test_b'], ['test_b', 'test_a']]) {
      const base = noTestDeps({ runner: 'unittest', fileText: 'import unittest\n', out: 'OK\n', code: 0 });
      let on = false;
      const deps = { ...base, findTests: () => ({ js: [], py: ['src/test_a.py', 'src/test_b.py'] }),
        applyDiff: () => { on = true; return { applied: true }; }, unapplyDiff: () => { on = false; return { applied: true }; },
        prepare: (root, main, dir) => { const ok = base.prepare(root, main, dir); fs.writeFileSync(path.join(dir, 'src', 'test_b.py'), `import unittest\n${'#'.repeat(200)}\n`); return ok; },
        run: (o) => {
          const has = (n) => (o.args || []).some((x) => String(x).includes(n));
          if (has(stuck)) return { ran: false, reason: 'bwrap sandbox unavailable' };
          return has(red) && on ? { ran: true, exitCode: 1, timedOut: false, output: failing, fullOutput: failing, missingModules: [] } : base.run(o);
        } };
      const r = verifyDiff({ taskId: `nt-red-${process.pid}`, rawDiff: PY_DIFF + PY_DIFF.replaceAll('src/a.py', 'src/b.py'), repoRoot: '/nonexistent-repo', mainBranch: 'main', deps });
      assert.equal(r.status, 'failed', r.reasons.join(' | '));
      assert.match(JSON.stringify(r.tests.failures), /test_x/);
      assert.deepEqual(r.tests.couldNotRun.map((c) => c.file), [`src/${stuck}.py`]);
    }
  });

  it('beside a file that already fails on the base the reason of the file that could not run is kept', () => {
    const base = noTestDeps({ runner: 'unittest', fileText: 'import unittest\n', out: 'NO TESTS RAN\n', code: 5 });
    const failing = 'FAIL: test_x (test_b.T.test_x)\nAssertionError: 1 != 2\n\nRan 1 test in 0.001s\n\nFAILED (failures=1)\n';
    const deps = { ...base, findTests: () => ({ js: [], py: ['src/test_a.py', 'src/test_b.py'] }),
      prepare: (root, main, dir) => { const ok = base.prepare(root, main, dir); fs.writeFileSync(path.join(dir, 'src', 'test_b.py'), 'import unittest\n'); return ok; },
      run: (o) => ((o.args || []).some((x) => String(x).includes('test_b')) ? { ran: true, exitCode: 1, timedOut: false, output: failing, fullOutput: failing, missingModules: [] } : base.run(o)) };
    const r = verifyDiff({ taskId: `nt-onbase-${process.pid}`, rawDiff: PY_DIFF + PY_DIFF.replaceAll('src/a.py', 'src/b.py'), repoRoot: '/nonexistent-repo', mainBranch: 'main', deps });
    assert.equal(r.status, 'inconclusive');
    assert.match(r.reasons.join('\n'), /could not run on src\/test_a\.py: no tests ran \(unittest\)/);
    assert.match(r.reasons.join('\n'), /already fail on main/);
  });

  it('a failure listed in colour, indented or only as a count is not read as no test ran', () => {
    for (const listed of ['\x1b[31mFAILED\x1b[0m src/test_a.py::test_x', '  ERROR src/test_a.py', '=== 1 failed in 0.02s ===', '2 errors in 0.02s', 'progress\rERROR src/test_a.py']) {
      assert.equal((statusOf('pytest', `${listed}\nno tests ran in 0.01s\n`).tests || {}).couldNotRun, undefined, listed);
    }
    assert.equal(statusOf('pytest', '\x1b[33mno tests ran\x1b[0m\x1b[33m in 0.01s\x1b[0m\n').tests.couldNotRun.length, 1);
  });
});

describe('classifyCommand rejects what is not a plain exit-0 check', () => {
  const { classifyCommand, tokenize } = require('./review-verify.js');
  const cls = (cmd) => { const t = tokenize(cmd); return t ? classifyCommand(t) : null; };

  it('rejects a grep command', () => {
    assert.equal(cls('grep -n foo src/review-verify.js'), null);
  });

  it('rejects a command containing ;, && or |', () => {
    assert.equal(cls('node --test src/a.test.js; echo ok'), null);
    assert.equal(cls('node --test src/a.test.js && echo ok'), null);
    assert.equal(cls('node --test src/a.test.js | tail -n 1'), null);
  });

  it('still accepts a plain node --test on a repo-relative file', () => {
    assert.deepEqual(cls('node --test src/a.test.js'), { bin: 'node', args: ['--test', 'src/a.test.js'] });
  });
});

describe('verifyDiff: a run that executes no command is never passed', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { verifyDiff } = require('./review-verify.js');
  const PY_DIFF = 'diff --git a/src/a.py b/src/a.py\n--- a/src/a.py\n+++ b/src/a.py\n@@ -1 +1 @@\n-x = 1\n+x = 2\n';

  it('no covering file and no acceptance command is inconclusive, not passed', () => {
    const deps = {
      resolvePy: () => 'python3',
      prepare: (_root, _main, worktreeDir) => {
        fs.mkdirSync(path.join(worktreeDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(worktreeDir, 'src', 'a.py'), 'x = 2\n');
        return { ok: true };
      },
      relink: () => [],
      precheck: { check: () => ({ ok: true }) },
      applyDiff: () => ({ applied: true }),
      unapplyDiff: () => ({ applied: true }),
      cleanup: () => {},
      findTests: () => ({ js: [], py: [] }),
      pyProbe: () => false,
      run: () => ({ ran: true, exitCode: 0, timedOut: false, output: '', fullOutput: '', missingModules: [] }),
    };
    const r = verifyDiff({ taskId: `nx-none-${process.pid}`, rawDiff: PY_DIFF, repoRoot: '/nonexistent-repo', mainBranch: 'main', deps });
    assert.equal(r.status, 'inconclusive');
    assert.notEqual(r.status, 'passed');
  });
});

describe('runSandboxed with no bwrap on PATH', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { runSandboxed } = require('./review-verify.js');
  const { wrapWithSandbox, clearBwrapPathCache } = require('./sandbox.js');

  it('an unavailable sandbox is inconclusive, never an unsandboxed run', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-nosandbox-'));
    const emptyPath = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-empty-path-'));
    fs.writeFileSync(path.join(dir, 'ok.js'), 'const x = 1;\n');
    const savedPath = process.env.PATH;
    process.env.PATH = emptyPath;
    clearBwrapPathCache();
    try {
      const wrapped = wrapWithSandbox(process.execPath, ['--check', 'ok.js'], { workDir: dir, readOnlyBinds: [], writableBinds: [dir], env: {} });
      assert.equal(wrapped.available, false);
      const r = runSandboxed({ worktreeDir: dir, bin: 'node', args: ['--check', 'ok.js'], timeoutMs: 20000 });
      assert.equal(r.ran, false);
      assert.equal(r.reason, 'bwrap sandbox unavailable');
      const outcome = r.ran ? 'ran' : 'inconclusive';
      assert.equal(outcome, 'inconclusive');
    } finally {
      process.env.PATH = savedPath;
      clearBwrapPathCache();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(emptyPath, { recursive: true, force: true });
    }
  });
});
