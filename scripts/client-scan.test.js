'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { scan, mask, isOwnerAuthored } = require('./client-scan.js');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `client-scan-${prefix}-`));
}

function writeDenyList(dir, lines) {
  const p = path.join(dir, 'denylist.txt');
  fs.writeFileSync(p, lines.join('\n') + '\n', 'utf8');
  return p;
}

function runScanCLI(repoDir, denyListPath) {
  const reportPath = path.join(repoDir, 'report.json');
  const args = [
    'node',
    path.resolve(__dirname, 'client-scan.js'),
    'scan',
    repoDir,
    '--report',
    reportPath,
  ];
  if (denyListPath) {
    // Use env var to inject the deny-list path.
    const env = { ...process.env, CLIENT_DENY_LIST: denyListPath };
    return { output: execFileSync('node', ['scripts/client-scan.js', 'scan', repoDir, '--report', reportPath], { env, encoding: 'utf8' }), reportPath };
  }
  try {
    const out = execFileSync('node', args, { encoding: 'utf8', env: { ...process.env, CLIENT_DENY_LIST: '' } });
    return { output: out, reportPath };
  } catch (err) {
    return { output: (err.stdout || '') + (err.stderr || ''), reportPath, exitCode: err.status };
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('scan: no deny-list configured → noop report, exit 0', () => {
  const tmp = makeTempDir('noop');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir);
  fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'hello world\n');

  const { report, exitCode } = scan({
    path: repoDir,
    reportPath: path.join(tmp, 'report.json'),
    denyListPath: null,
  });

  assert.equal(exitCode, 0);
  assert.equal(report.noop, true);
  assert.equal(report.findings.length, 0);
  assert.ok(fs.existsSync(path.join(tmp, 'report.json')));
  const written = JSON.parse(fs.readFileSync(path.join(tmp, 'report.json'), 'utf8'));
  assert.equal(written.noop, true);
});

test('scan: malformed deny-list → exit 2, no report written', () => {
  const tmp = makeTempDir('malformed');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir);
  fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'hello world\n');

  const badDeny = writeDenyList(tmp, ['client|Zorblax']); // missing placeholder field
  const { exitCode, report } = scan({
    path: repoDir,
    reportPath: path.join(tmp, 'report.json'),
    denyListPath: badDeny,
  });

  assert.equal(exitCode, 2);
  assert.equal(report, null);
  assert.equal(fs.existsSync(path.join(tmp, 'report.json')), false);
});

test('mask: malformed deny-list → exit 2, no files written', () => {
  const tmp = makeTempDir('malformed-mask');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir);
  fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'hello world\n');

  const badDeny = writeDenyList(tmp, ['client|Zorblax']);
  const { exitCode } = mask({
    path: repoDir,
    dryRun: false,
    denyListPath: badDeny,
  });

  assert.equal(exitCode, 2);
  // File should be unchanged.
  assert.equal(fs.readFileSync(path.join(repoDir, 'hello.txt'), 'utf8'), 'hello world\n');
});

test('isOwnerAuthored: owner present → true', () => {
  const tmp = makeTempDir('auth-ok');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir);
  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'alice@work.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Alice'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'f.txt'), 'x\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  const result = isOwnerAuthored({
    repoPath: repoDir,
    ownerIds: new Set(['alice@work.com']),
  });
  assert.equal(result, true);
});

test('isOwnerAuthored: owner absent → false', () => {
  const tmp = makeTempDir('auth-no');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir);
  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'bob@other.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Bob'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'f.txt'), 'x\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  const result = isOwnerAuthored({
    repoPath: repoDir,
    ownerIds: new Set(['alice@work.com']),
  });
  assert.equal(result, false);
});

test('scan: zero owner commits → repo skipped, recorded in skipped[]', () => {
  const tmp = makeTempDir('skip');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir);
  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'bob@other.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Bob'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'f.txt'), 'x\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  const denyList = writeDenyList(tmp, ['client|Zorblax|[CLIENT]']);

  const { report, exitCode } = scan({
    path: repoDir,
    reportPath: path.join(tmp, 'report.json'),
    denyListPath: denyList,
    ownerIds: new Set(['alice@work.com']),
  });

  assert.equal(exitCode, 0);
  assert.equal(report.skipped.length, 1);
  assert.equal(report.skipped[0].reason, 'not-owner-authored');
  assert.ok(report.skipped[0].authorCount >= 0);
  assert.equal(report.findings.length, 0);
});

test('scan: allowed term suppressed in findings', () => {
  const tmp = makeTempDir('allow');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir);
  fs.writeFileSync(
    path.join(repoDir, 'f.txt'),
    'Hello Zorblax and Squarble.\n'
  );

  const denyList = writeDenyList(tmp, [
    'client|Zorblax|[CLIENT]',
    'client|Squarble|[CLIENT]',
    'allow|Squarble',
  ]);

  const { report, exitCode } = scan({
    path: repoDir,
    reportPath: path.join(tmp, 'report.json'),
    denyListPath: denyList,
  });

  assert.equal(exitCode, 1);
  // Only Zorblax should be a finding.
  assert.equal(report.findings.length, 1);
  assert.equal(report.findings[0].file, 'f.txt');
  assert.equal(report.findings[0].kind, 'client');
  assert.equal(report.allowed, 1);
});

test('mask: replaces terms with placeholders', () => {
  const tmp = makeTempDir('mask-replace');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir);
  fs.writeFileSync(
    path.join(repoDir, 'f.txt'),
    'Hello Zorblax.\n'
  );

  const denyList = writeDenyList(tmp, ['client|Zorblax|[CLIENT]']);

  const { exitCode } = mask({
    path: repoDir,
    dryRun: false,
    denyListPath: denyList,
  });

  assert.equal(exitCode, 0);
  const result = fs.readFileSync(path.join(repoDir, 'f.txt'), 'utf8');
  assert.equal(result, 'Hello [CLIENT].\n');
});

test('mask: dry-run reports counts without writing', () => {
  const tmp = makeTempDir('mask-dry');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir);
  fs.writeFileSync(
    path.join(repoDir, 'f.txt'),
    'Hello Zorblax.\n'
  );

  const denyList = writeDenyList(tmp, ['client|Zorblax|[CLIENT]']);

  const { exitCode } = mask({
    path: repoDir,
    dryRun: true,
    denyListPath: denyList,
  });

  assert.equal(exitCode, 0);
  // File should be unchanged.
  const result = fs.readFileSync(path.join(repoDir, 'f.txt'), 'utf8');
  assert.equal(result, 'Hello Zorblax.\n');
});

test('mask: idempotent — second run changes nothing', () => {
  const tmp = makeTempDir('mask-idem');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir);
  fs.writeFileSync(
    path.join(repoDir, 'f.txt'),
    'Hello Zorblax.\n'
  );

  const denyList = writeDenyList(tmp, ['client|Zorblax|[CLIENT]']);

  mask({ path: repoDir, dryRun: false, denyListPath: denyList });
  const first = fs.readFileSync(path.join(repoDir, 'f.txt'), 'utf8');

  mask({ path: repoDir, dryRun: false, denyListPath: denyList });
  const second = fs.readFileSync(path.join(repoDir, 'f.txt'), 'utf8');

  assert.equal(first, second);
  assert.equal(first, 'Hello [CLIENT].\n');
});

test('scan: binary file skipped and counted', () => {
  const tmp = makeTempDir('binary');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir);
  // Create a binary file with a NUL byte.
  const binPath = path.join(repoDir, 'data.bin');
  fs.writeFileSync(binPath, Buffer.from([0x00, 0x48, 0x69, 0x00]));
  fs.writeFileSync(path.join(repoDir, 'f.txt'), 'Hello Zorblax.\n');

  const denyList = writeDenyList(tmp, ['client|Zorblax|[CLIENT]']);

  const { report, exitCode } = scan({
    path: repoDir,
    reportPath: path.join(tmp, 'report.json'),
    denyListPath: denyList,
  });

  assert.equal(exitCode, 1);
  assert.equal(report.skippedBinary, 1);
  assert.equal(report.findings.length, 1);
});

test('CLI: scan with no deny-list → exit 0', () => {
  const tmp = makeTempDir('cli-noop');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir);
  fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'hello\n');
  const reportPath = path.join(tmp, 'report.json');

  // Ensure CLIENT_DENY_LIST is unset.
  const env = { ...process.env };
  delete env.CLIENT_DENY_LIST;

  execFileSync('node', [
    path.resolve(__dirname, 'client-scan.js'),
    'scan',
    repoDir,
    '--report',
    reportPath,
  ], { env, encoding: 'utf8' });

  const written = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(written.noop, true);
});

test('CLI: scan with malformed deny-list → exit 2', () => {
  const tmp = makeTempDir('cli-malformed');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir);
  fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'hello\n');

  const badDeny = writeDenyList(tmp, ['client|Zorblax']); // missing placeholder
  const reportPath = path.join(tmp, 'report.json');

  const env = { ...process.env, CLIENT_DENY_LIST: badDeny };
  try {
    execFileSync('node', [
      path.resolve(__dirname, 'client-scan.js'),
      'scan',
      repoDir,
      '--report',
      reportPath,
    ], { env, encoding: 'utf8' });
    assert.fail('expected exit 2');
  } catch (err) {
    assert.equal(err.status, 2);
  }
  assert.equal(fs.existsSync(reportPath), false);
});
