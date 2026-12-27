'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REAL_SCRIPT = path.join(__dirname, '..', 'scripts', 'register-project.sh');
const REAL_ENSURE = path.join(__dirname, '..', 'scripts', 'ensure-task-domains.sh');

// Builds a throwaway package tree containing a copy of the script, so PACKAGE_ROOT
// (and therefore projects.json) points into the temp dir, never the real repo.
function makeTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'register-project-test-'));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.mkdirSync(path.join(root, 'src', 'wiki-index'), { recursive: true });
  fs.copyFileSync(REAL_SCRIPT, path.join(root, 'scripts', 'register-project.sh'));
  const ensure = path.join(root, 'scripts', 'ensure-task-domains.sh');
  fs.copyFileSync(REAL_ENSURE, ensure);
  fs.chmodSync(ensure, 0o755);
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

test('same repo under another label (trailing slash and /./ in path): one entry remains, new label first', () => {
  const tree = makeTree();
  const file = path.join(tree.root, 'projects.json');
  fs.writeFileSync(file, JSON.stringify([
    { repoRoot: tree.repoDir + '/', pipelineDir: '/old/p', domainsPath: '/old/p/task-domains.json', label: 'old-label' },
    { repoRoot: tree.repoDir + '/./', pipelineDir: '/old/q', domainsPath: '/old/q/task-domains.json', label: 'older-label' },
    { repoRoot: '/other', pipelineDir: '/other/p', domainsPath: '/other/p/task-domains.json', label: 'keep-me' },
  ]));
  const res = run(tree, 'renamed');
  assert.equal(res.status, 0, res.stderr);
  const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
  const mine = entries.filter((e) => path.resolve(e.repoRoot) === tree.repoDir);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].label, 'renamed');
  assert.equal(entries[0].label, 'renamed');
  assert.equal(entries.length, 2);
  assert.ok(entries.some((e) => e.label === 'keep-me'));
});

test('task-domains.json absent: written with the full standard set', () => {
  const tree = makeTree();
  const stub = { 'std-domain': { workDirKind: 'repo' } };
  fs.writeFileSync(path.join(tree.root, 'src', 'task-domains-registry.js'),
    `module.exports = { getStandardDomains: () => (${JSON.stringify(stub)}) };\n`);
  const res = run(tree, 'new-project');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.readFileSync(path.join(tree.pipelineDir, 'task-domains.json'), 'utf8'),
    JSON.stringify(stub, null, 2) + '\n');
});

test('task-domains.json present: existing custom domain kept', () => {
  const tree = makeTree();
  const file = path.join(tree.pipelineDir, 'task-domains.json');
  fs.writeFileSync(path.join(tree.root, 'src', 'task-domains-registry.js'),
    'module.exports = { getStandardDomains: () => ({ \'std-domain\': { workDirKind: \'repo\' } }) };\n');
  const custom = { 'my-custom': { workDirKind: 'custom-kind' } };
  fs.writeFileSync(file, JSON.stringify(custom, null, 2) + '\n');
  const res = run(tree, 'new-project');
  assert.equal(res.status, 0, res.stderr);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(after['my-custom'], custom['my-custom']);
  assert.deepEqual(after['std-domain'], { workDirKind: 'repo' });
});

test('new project: Second Brain note and links entry created', () => {
  const tree = makeTree();
  const res = run(tree, 'new-project');
  assert.equal(res.status, 0, res.stderr);
  const note = path.join(tree.secondBrain, 'Projects', 'GitHub', 'new-project.md');
  assert.equal(fs.readFileSync(note, 'utf8'),
    '# new-project\n\n**Repo path:** `' + tree.repoDir + '`\n');
  const links = JSON.parse(fs.readFileSync(path.join(tree.secondBrain, '.agent-manager-project-links.json'), 'utf8'));
  assert.deepEqual(links, { 'Projects/GitHub/new-project.md': tree.repoDir });
});

test('existing Second Brain note is left byte-for-byte unchanged', () => {
  const tree = makeTree();
  const dir = path.join(tree.secondBrain, 'Projects', 'GitHub');
  fs.mkdirSync(dir, { recursive: true });
  const note = path.join(dir, 'new-project.md');
  const hand = 'hand-written notes\n';
  fs.writeFileSync(note, hand);
  const res = run(tree, 'new-project');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.readFileSync(note, 'utf8'), hand);
});

test('existing links file: other entries kept, new one added', () => {
  const tree = makeTree();
  const linksFile = path.join(tree.secondBrain, '.agent-manager-project-links.json');
  fs.writeFileSync(linksFile, JSON.stringify({ 'Projects/GitHub/other.md': '/x/other' }));
  const res = run(tree, 'new-project');
  assert.equal(res.status, 0, res.stderr);
  const links = JSON.parse(fs.readFileSync(linksFile, 'utf8'));
  assert.deepEqual(links, {
    'Projects/GitHub/other.md': '/x/other',
    'Projects/GitHub/new-project.md': tree.repoDir,
  });
});

test('projects.json top-level object (not a list): refused, exits nonzero, bytes unchanged', () => {
  const tree = makeTree();
  const file = path.join(tree.root, 'projects.json');
  const bad = '{}';
  fs.writeFileSync(file, bad);
  const res = run(tree, 'new-project');
  assert.notEqual(res.status, 0, res.stderr);
  assert.match(res.stderr, /not a list/);
  assert.equal(fs.readFileSync(file, 'utf8'), bad);
});

test('links file top-level list (not an object): refused, exits nonzero, bytes unchanged', () => {
  const tree = makeTree();
  const linksFile = path.join(tree.secondBrain, '.agent-manager-project-links.json');
  const bad = '[]';
  fs.writeFileSync(linksFile, bad);
  const res = run(tree, 'new-project');
  assert.notEqual(res.status, 0, res.stderr);
  assert.match(res.stderr, /not an object/);
  assert.equal(fs.readFileSync(linksFile, 'utf8'), bad);
});
