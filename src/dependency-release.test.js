'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// One record per release case; every caller of the rule must give the same answer (src/dependency-release.js, 2026-12-13).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-rule-'));
const pipe = path.join(root, 'pipe');
const repo = path.join(root, 'repo');
process.env.AGENT_MANAGER_REPO_ROOT = repo;
process.env.AGENT_MANAGER_PIPELINE_DIR = pipe;
process.env.AGENT_MANAGER_PROJECTS_PATH = path.join(root, 'projects.json');
delete process.env.AGENT_MANAGER_MAIN_BRANCH;

function put(rel, record) {
  const file = path.join(pipe, 'queue', rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(record));
  return file;
}
const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' });

// id -> [released?, where the record sits, record]
const CASES = {
  'dep-merged': [true, 'done', { mergedAt: '2026-12-13T00:00:00Z' }],
  'dep-applied-direct': [true, 'done', { terminalDisposition: 'applied-direct' }],
  'dep-dismissed': [true, 'done', { terminalDisposition: 'dismissed' }],
  'dep-recorded': [true, 'done', { terminalDisposition: 'recorded' }],
  'dep-noop': [true, 'done', { domain: 'adhoc', terminalDisposition: 'noop', adhocResolution: 'no-changes-needed' }],
  'dep-empty-implemented-noop': [false, 'done', { domain: 'adhoc', terminalDisposition: 'noop', adhocResolution: 'implemented' }],
  'dep-stacked-piece': [true, 'done', { terminalDisposition: 'pending-merge', stacked: { branch: 'agent/hub' } }],
  'dep-built-unmerged': [false, 'done', { terminalDisposition: 'pending-merge' }],
  'dep-nested-hub-built': [true, 'coordinating', { stacked: { branch: 'agent/hub' }, subTasks: [{ status: 'pending-merge' }, { status: 'recorded' }] }],
  'dep-nested-hub-open': [false, 'coordinating', { stacked: { branch: 'agent/hub' }, subTasks: [{ status: 'pending-merge' }, { status: 'pending' }] }],
  'dep-replaced-by-redo': [true, null, null],
  'dep-archived': [true, 'done/_archived/2026-11', { mergedAt: '2026-11-13T00:00:00Z' }],
  'dep-archived-no-action': [true, 'done/_archived_no_action', { terminalDisposition: 'superseded' }],
  'dep-hand-merged': [true, 'done', { status: 'done' }],
  'dep-not-built': [false, 'blocked', { status: 'blocked' }],
  'dep-applied-abandoned': [false, 'done', { terminalDisposition: 'abandoned', history: [{ stage: 'applied', detail: 'agent/x' }, { stage: 'abandoned', detail: 'mistaken mark' }] }],
  'dep-applied-abandoned-merged': [true, 'done', { terminalDisposition: 'abandoned', mergedAt: '2026-12-13T00:00:00Z', history: [{ stage: 'applied', detail: 'agent/x' }] }],
  'dep-applied-abandoned-discarded': [true, 'done', { terminalDisposition: 'abandoned', history: [{ stage: 'applied', detail: 'agent/x' }, { stage: 'branch-verdict', detail: 'discard: superseded on main' }] }],
  'dep-abandoned-never-applied': [true, 'done', { terminalDisposition: 'abandoned', history: [{ stage: 'abandoned', detail: 'no branch' }] }],
  'dep-applied-abandoned-stacked': [true, 'done', { terminalDisposition: 'abandoned', stacked: { branch: 'agent/x' }, history: [{ stage: 'applied', detail: 'agent/x' }] }],
};
const EXPECTED = Object.fromEntries(Object.entries(CASES).map(([id, c]) => [id, c[0]]));

for (const [id, [, dir, record]] of Object.entries(CASES)) if (dir) put(path.join(dir, `${id}.json`), { id, ...record });
put('done/adhoc-redo-x.json', { id: 'adhoc-redo-x', mergedAt: '2026-12-13T00:00:00Z', replaces: ['dep-replaced-by-redo'] });

fs.mkdirSync(repo, { recursive: true });
git('init', '-q', '-b', 'main');
git('commit', '-q', '--allow-empty', '-m', 'by hand\n\nTask: dep-hand-merged (adhoc/manual)');
git('update-ref', 'refs/remotes/origin/main', 'HEAD');
fs.writeFileSync(process.env.AGENT_MANAGER_PROJECTS_PATH, JSON.stringify([{ repoRoot: repo, pipelineDir: pipe }]));

const rule = require('./dependency-release.js');
const pool = require('./pool-projects.js');
const { isDependencySatisfied } = require('./task-sources.js');

const answers = (ask) => Object.fromEntries(Object.keys(CASES).map((id) => [id, ask(id)]));
function snapshot(dir, out = {}) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) snapshot(p, out); else out[p] = `${fs.statSync(p).mtimeMs} ${fs.readFileSync(p, 'utf8')}`;
  }
  return out;
}

test('every read-only caller answers each release case the same way and writes nothing', () => {
  const before = snapshot(pipe);
  assert.deepStrictEqual(answers((id) => rule.dependencyReleased(pipe, id)), EXPECTED);
  assert.deepStrictEqual(answers((id) => rule.dependencyReleased(pipe, id, { repoRoot: repo })), EXPECTED);
  assert.deepStrictEqual(answers((id) => pool.dependencyReleased(pipe, id)), EXPECTED);
  assert.deepStrictEqual(answers((id) => pool.premiumTaskClaimable(pipe, { dependsOn: [id] })), EXPECTED);
  const pass = new Map();   // one cache over many asks, asked twice: same answers
  for (let i = 0; i < 2; i += 1) assert.deepStrictEqual(answers((id) => rule.dependencyReleased(pipe, id, { cache: pass })), EXPECTED);

  const cli = spawnSync('node', [path.join(__dirname, 'dependency-release.js'), pipe, '--repo', repo, ...Object.keys(CASES)], { encoding: 'utf8' });
  assert.deepStrictEqual(JSON.parse(cli.stdout), EXPECTED, cli.stderr);

  const py = spawnSync('python3', ['-c', 'import sys, json\nsys.path.insert(0, sys.argv[1])\nimport dependency_rule\nprint(json.dumps(dependency_rule.released(sys.argv[2], sys.argv[3:])))',
    path.join(__dirname, '..', 'python', 'dashboard'), pipe, ...Object.keys(CASES)], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  assert.deepStrictEqual(JSON.parse(py.stdout || 'null'), EXPECTED, py.stderr);

  assert.deepStrictEqual(snapshot(pipe), before, 'a read-only reader changed the queue');
});

test('the commit-trailer case is not asked of git when the caller switches it off', () => {
  assert.strictEqual(rule.dependencyReleased(pipe, 'dep-hand-merged', { repoRoot: null }), false);
});

test('a blank dependency blocks nothing', () => {
  assert.strictEqual(rule.dependencyReleased(pipe, '  '), true);
});

test('the lane claim gives the same answers, and alone stamps the hand-merged record', () => {
  assert.deepStrictEqual(answers((id) => isDependencySatisfied(pipe, id)), EXPECTED);
  const stamped = JSON.parse(fs.readFileSync(path.join(pipe, 'queue', 'done', 'dep-hand-merged.json'), 'utf8'));
  assert.strictEqual(stamped.mergedAtSource, 'reconciled-from-commit-trailer');
  assert.strictEqual(stamped.terminalDisposition, 'merged');
  assert.ok(stamped.mergedAt);
});

test('the lane claim still honours a source that says for itself what finished means', () => {
  require('./task-source-registry.js').registerTaskSource('dep_rule_probe', { priority: 99, next: () => null, apply: () => null, dependencyRelease: { releaseSignals: (r) => r.shipped === true } });
  put('done/dep-own-rule.json', { id: 'dep-own-rule', source: 'dep_rule_probe', shipped: true });
  assert.strictEqual(isDependencySatisfied(pipe, 'dep-own-rule'), true);
  assert.strictEqual(rule.dependencyReleased(pipe, 'dep-own-rule'), false);
});

test.after(() => fs.rmSync(root, { recursive: true, force: true }));
