'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REAL_SCRIPT = path.join(__dirname, '..', 'scripts', 'register-project.sh');

// Builds a throwaway package tree containing a copy of the script, so PACKAGE_ROOT
// (and therefore projects.json) points into the temp dir, never the real repo.
function makeTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'register-project-test-'));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.mkdirSync(path.join(root, 'src', 'wiki-index'), { recursive: true });
  fs.copyFileSync(REAL_SCRIPT, path.join(root, 'scripts', 'register-project.sh'));
  fs.writeFileSync(path.join(root, 'src', 'task-domains-registry.js'),
    'module.exports = { getStandardDomains: () => [] };\n');
  fs.writeFileSync(path.join(root, 'src', 'wiki-index', 'codebase-map.js'), 'process.exit(0);\n');
  const pipelineDir = path.join(root, 'pipeline');
  fs.mkdirSync(pipelineDir);
  const secondBrain = path.join(root, 'secondbrain');
  fs.mkdirSync(secondBrain);
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(repoDir);
  return { root, pipelineDir, secondBrain, repoDir };
}

function run(tree, name) {
  const script = path.join(tree.root, 'scripts', 'register-project.sh');
  return spawnSync('bash', [script, name, tree.repoDir, tree.pipelineDir], {
    env: { ...process.env, SECOND_BRAIN_DIR: tree.secondBrain },
    encoding: 'utf8',
  });
}

test('malformed projects.json: exits nonzero and leaves bytes unchanged', () => {
  const tree = makeTree();
  const file = path.join(tree.root, 'projects.json');
  const bad = '[{"repoRoot": "/other", "label": "keep-me"}';
  fs.writeFileSync(file, bad);
  const res = run(tree, 'new-project');
  assert.notEqual(res.status, 0, res.stderr);
  assert.equal(fs.readFileSync(file, 'utf8'), bad);
});

test('malformed Second Brain links file: exits nonzero and leaves bytes unchanged', () => {
  const tree = makeTree();
  const linksFile = path.join(tree.secondBrain, '.agent-manager-project-links.json');
  const bad = '{"Projects/GitHub/x.md": ';
  fs.writeFileSync(linksFile, bad);
  const res = run(tree, 'new-project');
  assert.notEqual(res.status, 0, res.stderr);
  assert.equal(fs.readFileSync(linksFile, 'utf8'), bad);
});

test('missing projects.json: exits 0 and contains exactly the new entry', () => {
  const tree = makeTree();
  const res = run(tree, 'new-project');
  assert.equal(res.status, 0, res.stderr);
  const entries = JSON.parse(fs.readFileSync(path.join(tree.root, 'projects.json'), 'utf8'));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].label, 'new-project');
  assert.equal(entries[0].repoRoot, tree.repoDir);
});

test('valid projects.json: existing entries kept and new one inserted first', () => {
  const tree = makeTree();
  const file = path.join(tree.root, 'projects.json');
  fs.writeFileSync(file, JSON.stringify([
    { repoRoot: '/a', pipelineDir: '/a/p', domainsPath: '/a/p/task-domains.json', label: 'alpha' },
    { repoRoot: '/b', pipelineDir: '/b/p', domainsPath: '/b/p/task-domains.json', label: 'beta' },
  ]));
  const res = run(tree, 'gamma');
  assert.equal(res.status, 0, res.stderr);
  const labels = JSON.parse(fs.readFileSync(file, 'utf8')).map((e) => e.label);
  assert.deepEqual(labels, ['gamma', 'alpha', 'beta']);
});
