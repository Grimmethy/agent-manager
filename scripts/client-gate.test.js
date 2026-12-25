'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { gate, parseUnifiedDiff, isHardcodedClientDataPath } = require('./client-gate.js');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `client-gate-${prefix}-`));
}

function writeDenyList(dir, lines) {
  const p = path.join(dir, 'denylist.txt');
  fs.writeFileSync(p, lines.join('\n') + '\n', 'utf8');
  return p;
}

function makeDiff({ added, untouched }) {
  const lines = [];
  lines.push('diff --git a/test.txt b/test.txt');
  lines.push('index abc1234..def5678 100644');
  lines.push('--- a/test.txt');
  lines.push('+++ b/test.txt');
  lines.push('@@ -1,3 +1,5 @@');

  if (untouched) {
    for (const line of untouched) {
      lines.push(` ${line}`);
    }
  }
  if (added) {
    for (const line of added) {
      lines.push(`+${line}`);
    }
  }

  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('gate: no deny-list configured → noop, exit 0', () => {
  const tmp = makeTempDir('noop');
  const diff = makeDiff({ added: ['Hello Zorblax'], untouched: [] });

  const { report, exitCode } = gate({
    diffText: diff,
    denyListPath: null,
  });

  assert.equal(exitCode, 0);
  assert.equal(report.noop, true);
  assert.equal(report.findings.length, 0);
  assert.equal(report.advisory.length, 0);
});

test('gate: malformed deny-list → exit 2', () => {
  const tmp = makeTempDir('malformed');
  const diff = makeDiff({ added: ['Hello Zorblax'], untouched: [] });

  const badDeny = writeDenyList(tmp, ['client|Zorblax']); // missing placeholder
  const { exitCode, report } = gate({
    diffText: diff,
    denyListPath: badDeny,
  });

  assert.equal(exitCode, 2);
  assert.equal(report, null);
});

test('gate: empty deny-list → noop, exit 0', () => {
  const tmp = makeTempDir('empty');
  const diff = makeDiff({ added: ['Hello Zorblax'], untouched: [] });

  const emptyDeny = writeDenyList(tmp, ['# just a comment']);
  const { report, exitCode } = gate({
    diffText: diff,
    denyListPath: emptyDeny,
  });

  assert.equal(exitCode, 0);
  assert.equal(report.noop, true);
});

test('gate: blocking finding on added listed term', () => {
  const tmp = makeTempDir('blocking');
  const diff = makeDiff({
    added: ['Hello Zorblax'],
    untouched: ['Line 1'],
  });

  const denyList = writeDenyList(tmp, ['client|Zorblax|[CLIENT]']);

  const { report, exitCode } = gate({
    diffText: diff,
    denyListPath: denyList,
  });

  assert.equal(exitCode, 1);
  assert.equal(report.blockingCount, 1);
  assert.equal(report.findings.length, 1);
  assert.equal(report.findings[0].kind, 'client');
  assert.equal(report.findings[0].term, 'Zorblax');
  assert.equal(report.findings[0].line, 2); // added line number
});

test('gate: advisory for already-tainted untouched line', () => {
  const tmp = makeTempDir('advisory');
  const diff = makeDiff({
    added: ['New line'],
    untouched: ['Old line with Zorblax'],
  });

  const denyList = writeDenyList(tmp, ['client|Zorblax|[CLIENT]']);

  const { report, exitCode } = gate({
    diffText: diff,
    denyListPath: denyList,
  });

  assert.equal(exitCode, 0);
  assert.equal(report.advisoryCount, 1);
  assert.equal(report.advisory.length, 1);
  assert.equal(report.advisory[0].kind, 'client');
  assert.equal(report.advisory[0].status, 'already-tainted');
});

test('gate: hard-coded client data path detected', () => {
  const tmp = makeTempDir('hardcoded');
  const diff = makeDiff({
    added: ['const data = "/media/model-cache/client-data/repo1/";'],
    untouched: [],
  });

  const denyList = writeDenyList(tmp, ['client|Zorblax|[CLIENT]']);

  const { report, exitCode } = gate({
    diffText: diff,
    denyListPath: denyList,
  });

  assert.equal(exitCode, 1);
  assert.equal(report.blockingCount, 1);
  assert.equal(report.findings.length, 1);
  assert.equal(report.findings[0].kind, 'hardcoded-path');
});

test('gate: AGNOSTIC_GATE_MODE makes advisory-only', () => {
  const tmp = makeTempDir('dry-run');
  const diff = makeDiff({
    added: ['Hello Zorblax'],
    untouched: [],
  });

  const denyList = writeDenyList(tmp, ['client|Zorblax|[CLIENT]']);

  // Without AGNOSTIC_GATE_MODE, blocking findings should be present
  const { report: report1, exitCode: exitCode1 } = gate({
    diffText: diff,
    denyListPath: denyList,
  });
  assert.equal(exitCode1, 1);
  assert.equal(report1.blockingCount, 1);

  // With AGNOSTIC_GATE_MODE, should be advisory-only
  const { report: report2, exitCode: exitCode2 } = gate({
    diffText: diff,
    denyListPath: denyList,
  });
  // Note: gate() reads process.env directly, so we need to set it before calling
  process.env.AGNOSTIC_GATE_MODE = '1';
  const { report: report3, exitCode: exitCode3 } = gate({
    diffText: diff,
    denyListPath: denyList,
  });
  assert.equal(exitCode3, 0);
  assert.equal(report3.blockingCount, 1); // findings still present
  assert.equal(report3.advisoryCount, 0);
  delete process.env.AGNOSTIC_GATE_MODE;
});

test('gate: multiple files in diff', () => {
  const tmp = makeTempDir('multi');
  const diff = `diff --git a/file1.txt b/file1.txt
index abc1234..def5678 100644
--- a/file1.txt
+++ b/file1.txt
@@ -1,2 +1,3 @@
 Line 1
+Added Zorblax here
 Line 2
diff --git a/file2.txt b/file2.txt
index abc1234..def5678 100644
--- a/file2.txt
+++ b/file2.txt
@@ -1,2 +1,3 @@
 Line 1
+Added Jessica here
 Line 2
`;

  const denyList = writeDenyList(tmp, [
    'client|Zorblax|[CLIENT]',
    'person|Jessica|[PERSON]',
  ]);

  const { report, exitCode } = gate({
    diffText: diff,
    denyListPath: denyList,
  });

  assert.equal(exitCode, 1);
  assert.equal(report.blockingCount, 2);
  assert.equal(report.findings.length, 2);
});

test('parseUnifiedDiff: parses added and untouched lines', () => {
  const diff = `diff --git a/test.txt b/test.txt
index abc1234..def5678 100644
--- a/test.txt
+++ b/test.txt
@@ -1,3 +1,4 @@
 Line 1
+Added line
 Line 2
 Line 3
`;

  const files = parseUnifiedDiff(diff);
  assert.equal(files.length, 1);
  assert.equal(files[0].fileName, 'test.txt');
  assert.equal(files[0].added.length, 1);
  assert.equal(files[0].added[0].text, 'Added line');
  assert.equal(files[0].added[0].lineNo, 2);
  assert.equal(files[0].untouched.length, 3);
});

test('parseUnifiedDiff: handles multiple hunks', () => {
  const diff = `diff --git a/test.txt b/test.txt
index abc1234..def5678 100644
--- a/test.txt
+++ b/test.txt
@@ -1,2 +1,3 @@
 Line 1
+Added in hunk 1
 Line 2
@@ -10,2 +11,3 @@
 Line 10
+Added in hunk 2
 Line 11
`;

  const files = parseUnifiedDiff(diff);
  assert.equal(files[0].added.length, 2);
  assert.equal(files[0].added[0].lineNo, 2);
  assert.equal(files[0].added[1].lineNo, 12);
});

test('isHardcodedClientDataPath: detects client data path', () => {
  assert.equal(isHardcodedClientDataPath('const x = "/media/model-cache/client-data/repo/";'), true);
  assert.equal(isHardcodedClientDataPath('path = "/media/model-cache/client-data/repo/file.txt"'), true);
  assert.equal(isHardcodedClientDataPath('const x = "/other/path";'), false);
  assert.equal(isHardcodedClientDataPath(''), false);
});

test('CLI: gate command with file input', () => {
  const tmp = makeTempDir('cli');
  const diffFile = path.join(tmp, 'diff.txt');
  const reportPath = path.join(tmp, 'report.json');

  const diff = makeDiff({
    added: ['Hello Zorblax'],
    untouched: [],
  });
  fs.writeFileSync(diffFile, diff, 'utf8');

  const denyList = writeDenyList(tmp, ['client|Zorblax|[CLIENT]']);

  try {
    execFileSync('node', [
      path.resolve(__dirname, 'client-gate.js'),
      'gate',
      diffFile,
      '--report',
      reportPath,
    ], {
      env: { ...process.env, CLIENT_DENY_LIST: denyList },
      encoding: 'utf8',
    });
    assert.fail('expected exit 1');
  } catch (err) {
    assert.equal(err.status, 1);
  }

  assert.ok(fs.existsSync(reportPath));
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(report.blockingCount, 1);
});

test('CLI: gate command with stdin input', () => {
  const tmp = makeTempDir('cli-stdin');
  const reportPath = path.join(tmp, 'report.json');

  const diff = makeDiff({
    added: ['Hello Zorblax'],
    untouched: [],
  });
  const denyList = writeDenyList(tmp, ['client|Zorblax|[CLIENT]']);

  try {
    const proc = execFileSync('node', [
      path.resolve(__dirname, 'client-gate.js'),
      'gate',
      '-',
      '--report',
      reportPath,
    ], {
      env: { ...process.env, CLIENT_DENY_LIST: denyList },
      input: diff,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    assert.fail('expected exit 1');
  } catch (err) {
    assert.equal(err.status, 1);
  }

  assert.ok(fs.existsSync(reportPath));
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(report.blockingCount, 1);
});
