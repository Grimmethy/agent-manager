'use strict';
// Tests for .mjs handling in scripts/mutation-spot-check.js. Each case builds a
// real temp git repo, so nothing leaves the machine.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'mutation-spot-check.js');
const TEST_CMD = '"' + process.execPath + '" -e "process.exit(0)"';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
  return r.stdout.trim();
}

function writeIn(dir, rel, content) {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

// Commits baseFiles as the base, then commits changedFiles on top of it.
function scratchRepo(t, baseFiles, changedFiles) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-check-mjs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-q']);
  for (const [rel, content] of Object.entries(baseFiles)) writeIn(dir, rel, content);
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'base']);
  const base = git(dir, ['rev-parse', 'HEAD']);
  for (const [rel, content] of Object.entries(changedFiles)) writeIn(dir, rel, content);
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'branch']);
  return { dir, base };
}

function runCli(dir, base) {
  const r = spawnSync(
    process.execPath,
    [SCRIPT, '--repo', dir, '--base', base, '--tests', TEST_CMD],
    { encoding: 'utf8', timeout: 120000 },
  );
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function reportOf(res) {
  const lines = res.stdout.trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

const BASE = { 'README.md': 'base\n' };

test('an added .mjs source line with an operator is mutated (total 1 or more)', { timeout: 120000 }, (t) => {
  const { dir, base } = scratchRepo(t, BASE, {
    'viewer/x.mjs': 'export const big = (n, max) => n >= max;\n',
  });
  const res = runCli(dir, base);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(reportOf(res).total >= 1, res.stdout);
});

test('a changed .test.mjs file is never mutated (total 0)', { timeout: 120000 }, (t) => {
  const { dir, base } = scratchRepo(t, BASE, {
    'viewer/x.test.mjs': 'export const big = (n, max) => n >= max;\n',
  });
  const res = runCli(dir, base);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(reportOf(res).total, 0);
});

test('an added source line with nothing to mutate prints a note', { timeout: 120000 }, (t) => {
  const { dir, base } = scratchRepo(t, BASE, {
    'viewer/name.mjs': "export const name = 'viewer';\n",
  });
  const res = runCli(dir, base);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /nothing was tried/);
  assert.equal(reportOf(res).total, 0);
});

test('an added .js source line is still mutated (total 1, counts add up)', { timeout: 120000 }, (t) => {
  const { dir, base } = scratchRepo(t, BASE, {
    'lib.js': 'module.exports = (n, max) => n >= max;\n',
  });
  const res = runCli(dir, base);
  assert.equal(res.status, 0, res.stderr);
  const report = reportOf(res);
  assert.equal(report.total, 1);
  assert.equal(report.killed + report.survived, report.total);
});

test('non-JS paths are not source files', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const start = src.indexOf('function isSourceFile(');
  assert.notEqual(start, -1, 'isSourceFile not found in the script');
  const end = src.indexOf('\n}\n', start);
  assert.notEqual(end, -1, 'isSourceFile end not found in the script');
  const isSourceFile = new Function(src.slice(start, end + 3) + '\nreturn isSourceFile;')();
  assert.equal(isSourceFile('a.md'), false);
  assert.equal(isSourceFile('lib/x.js'), true);
  assert.equal(isSourceFile('viewer/x.test.mjs'), false);
  assert.equal(isSourceFile(''), false);
});
