'use strict';
require('./test-tmp-cleanup');

// What a boxed run can reach (src/test-box.js): its own folder and scratch folders, the system, its installed dependencies. Markers are harmless.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { boxed, didNotStart, BOXED_SPAWN } = require('./test-box.js');
const { defaultExec } = require('./branch-check-runner.js');
const { runAcceptanceCommand } = require('./acceptance-command-gate.js');

const scratch = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const git = (cwd, ...args) => assert.strictEqual(spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]).status, 0, args.join(' '));
// Nothing is inherited: a folder a setting of the caller names would be writable.
const run = (cwd, code, extra = {}) => {
  const env = { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, ...extra };
  const at = boxed(process.execPath, ['-e', code], { cwd, env });
  const r = spawnSync(at.cmd, at.args, { cwd, env, encoding: 'utf8', ...BOXED_SPAWN });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout;
};
const reads = (file) => `let t='';try{t=require('fs').readFileSync(${JSON.stringify(file)},'utf8')}catch{}process.stdout.write(String(t.includes('harmless')))`;
const writes = (file) => `let ok=true;try{require('fs').writeFileSync(${JSON.stringify(file)},'x')}catch{ok=false}process.stdout.write(String(ok))`;

test('a boxed command writes its own folder and reads nothing beside it', () => {
  const own = scratch('contain-own-');
  const outside = scratch('contain-outside-');
  put(path.join(outside, 'x.env'), 'harmless');
  assert.strictEqual(run(own, writes(path.join(own, 'made'))), 'true');
  assert.ok(fs.existsSync(path.join(own, 'made')));
  assert.strictEqual(run(own, reads(path.join(outside, 'x.env'))), 'false');
  run(own, writes(path.join(outside, 'made')));
  assert.ok(!fs.existsSync(path.join(outside, 'made')));
  assert.strictEqual(run(own, "process.stdout.write(String(Object.keys(require('os').networkInterfaces()).filter((n) => n !== 'lo').length))"), '0');
  assert.strictEqual(run(own, "process.stdout.write(String(process.env.PROBE_TOKEN))", { PROBE_TOKEN: 'harmless' }), 'undefined');
});

test('a main checkout: its settings files are covered and its git folder cannot be rewritten', () => {
  const repo = scratch('contain-repo-');
  git(repo, 'init', '-q');
  put(path.join(repo, 'x.env'), 'harmless');
  put(path.join(repo, 'x.env.example'), 'harmless');
  assert.strictEqual(run(repo, reads(path.join(repo, 'x.env'))), 'false');
  assert.strictEqual(run(repo, reads(path.join(repo, 'x.env.example'))), 'true');
  assert.strictEqual(run(repo, writes(path.join(repo, '.git', 'config'))), 'false');
});

test('a worktree gets the dependencies of its main checkout and nothing the draft links to', () => {
  const base = scratch('contain-wt-');
  const main = path.join(base, 'main');
  const wt = path.join(base, 'wt');
  put(path.join(main, 'a.txt'), 'one\n');
  git(main, 'init', '-q');
  git(main, 'add', 'a.txt');
  git(main, 'commit', '-q', '-m', 'base');
  git(main, 'worktree', 'add', '-q', '-b', 'draft', wt);
  put(path.join(main, 'node_modules', 'dep', 'index.js'), 'harmless');
  put(path.join(main, 'node_modules', 'vite', 'package.json'), '{}');
  put(path.join(main, 'x.env'), 'harmless');
  const keys = path.join(base, 'keys');
  put(path.join(keys, 'marker'), 'harmless');
  fs.symlinkSync(path.join(main, 'node_modules'), path.join(wt, 'node_modules'));
  fs.symlinkSync(keys, path.join(wt, '.venv'));
  assert.strictEqual(run(wt, reads('node_modules/dep/index.js')), 'true');
  assert.strictEqual(run(wt, writes(path.join(main, 'node_modules', 'dep', 'made'))), 'false');
  assert.strictEqual(run(wt, writes(path.join(main, 'node_modules', '.vite-temp', 'made'))), 'true', 'vitest has a cache folder of its own');
  assert.ok(!fs.existsSync(path.join(main, 'node_modules', '.vite-temp', 'made')), 'and nothing is left in it');
  assert.strictEqual(run(wt, reads(path.join(wt, '.venv', 'marker'))), 'false');
  assert.strictEqual(run(wt, reads(path.join(main, 'x.env'))), 'false');
});

test('a dependency folder linked by a path that goes through a link is found', () => {
  const real = scratch('contain-real-');
  const main = path.join(real, 'main');
  const wt = path.join(real, 'wt');
  put(path.join(main, 'node_modules', 'dep', 'index.js'), "module.exports = 'harmless';");
  git(main, 'init', '-q');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'x');
  git(main, 'worktree', 'add', '-q', '--detach', wt);
  const named = path.join(scratch('contain-named-'), 'link');
  fs.symlinkSync(real, named);
  fs.symlinkSync(path.join(named, 'main', 'node_modules'), path.join(wt, 'node_modules'));
  assert.strictEqual(run(wt, "process.stdout.write(require('dep'))"), 'harmless');
});

test('a sandbox that does not start is told apart from a command that failed', () => {
  const own = scratch('contain-start-');
  const env = { PATH: process.env.PATH, HOME: own, TMPDIR: own };
  const at = boxed(process.execPath, ['-e', 'process.exit(1)'], { cwd: own, env });
  const failed = spawnSync(at.cmd, at.args, { cwd: own, env, encoding: 'utf8', ...BOXED_SPAWN });
  assert.deepStrictEqual([failed.status, didNotStart(failed.stderr)], [1, false]);
  const broken = [...at.args];
  broken.splice(broken.indexOf('--tmpfs'), 0, '--ro-bind', path.join(own, 'absent'), '/absent');
  const r = spawnSync(at.cmd, broken, { cwd: own, env, encoding: 'utf8', ...BOXED_SPAWN });
  assert.deepStrictEqual([r.status !== 0, didNotStart(r.stderr)], [true, true], r.stderr);
});

test('the acceptance gate and the branch check say which it was', async () => {
  const own = scratch('contain-callers-');
  const gate = (command) => runAcceptanceCommand({ repoRoot: own, command }).checks[0].detail;
  assert.strictEqual(gate('echo said >&2; exit 3'), 'said\n');
  const thrown = runAcceptanceCommand({ repoRoot: own, command: 'true', exec: () => { throw Object.assign(new Error('x'), { status: 1, stderr: 'bwrap: no' }); } });
  assert.match(thrown.checks[0].detail, /was not run -- the sandbox did not start: bwrap: no/);
  const env = { PATH: process.env.PATH, HOME: own, TMPDIR: own };
  const failed = await defaultExec(process.execPath, ['-e', "console.error('said'); process.exit(1)"], { cwd: own, env, timeoutMs: 60000, isolate: true });
  assert.deepStrictEqual([failed.code, failed.stderr, failed.noBox], [1, 'said\n', undefined]);
  const gone = await defaultExec(process.execPath, ['-e', '0'], { cwd: path.join(own, 'absent'), env, timeoutMs: 60000, isolate: true });
  assert.strictEqual(gone.noBox, true);
});
