'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { refreshRepoCopy, nodeRefreshMode } = require('./node-refresh.js');
const { repoNameFor } = require('./state.js');

const run = (cwd, args) => {
  const r = spawnSync('git', ['-c', 'gc.auto=0', '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

// A bare origin, a seed that pushes to it, and a clone of it on main. The clone is the copy the node keeps.
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-refresh-test-'));
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const clone = path.join(root, 'proj');
  run(root, ['init', '-q', '--bare', '-b', 'main', origin]);
  run(root, ['init', '-q', '-b', 'main', seed]);
  write(path.join(seed, 'system-index.md'), '# index\n');
  write(path.join(seed, 'notes.txt'), 'not copied\n');
  write(path.join(seed, 'extra.md'), 'not copied\n');
  write(path.join(seed, 'repo-a', 'descriptions.json'), '{}\n');
  write(path.join(seed, 'repo-a', 'pages', 'p.md'), 'page\n');
  write(path.join(seed, 'repo-a', 'extra.md'), 'not copied\n');
  write(path.join(seed, '.hidden', 'descriptions.json'), '{}\n');
  write(path.join(seed, '.hidden', 'pages', 'h.md'), 'hidden\n');
  run(seed, ['add', '-A']);
  run(seed, ['commit', '-q', '-m', 'first']);
  run(seed, ['remote', 'add', 'origin', origin]);
  run(seed, ['push', '-q', 'origin', 'main']);
  run(root, ['clone', '-q', origin, clone]);
  const projects = path.join(root, 'projects.json');
  fs.writeFileSync(projects, JSON.stringify([{ label: 'proj', repoRoot: clone }]));
  const env = {
    AGENT_MANAGER_WIKI_NODE_REFRESH: 'on',
    WIKI_INDEX_STATE_DIR: path.join(root, 'state'),
    AGENT_MANAGER_PROJECTS_PATH: projects,
    HOME: root,
  };
  return { root, seed, clone, env, name: repoNameFor(clone) };
}

// Pushes one more commit from the seed, so the clone falls behind origin.
function pushNewCommit(f, rel, text) {
  write(path.join(f.seed, rel), text);
  run(f.seed, ['add', '-A']);
  run(f.seed, ['commit', '-q', '-m', 'next']);
  run(f.seed, ['push', '-q', 'origin', 'main']);
}

function assertSkipped(result, pattern) {
  assert.equal(result.status, 'skipped');
  assert.ok(result.reason && result.reason.length > 0);
  assert.match(result.reason, pattern);
}

test('the gate mode reads off, on and dry-run, and anything else is dry-run', () => {
  assert.equal(nodeRefreshMode({}), 'dry-run');
  assert.equal(nodeRefreshMode({ AGENT_MANAGER_WIKI_NODE_REFRESH: '' }), 'dry-run');
  assert.equal(nodeRefreshMode({ AGENT_MANAGER_WIKI_NODE_REFRESH: 'off' }), 'off');
  assert.equal(nodeRefreshMode({ AGENT_MANAGER_WIKI_NODE_REFRESH: ' ON ' }), 'on');
  assert.equal(nodeRefreshMode({ AGENT_MANAGER_WIKI_NODE_REFRESH: 'dry-run' }), 'dry-run');
  assert.equal(nodeRefreshMode({ AGENT_MANAGER_WIKI_NODE_REFRESH: 'yes' }), 'dry-run');
});

test('a clean copy behind origin fast-forwards and copies only the three parts', () => {
  const f = fixture();
  try {
    pushNewCommit(f, path.join('repo-a', 'pages', 'q.md'), 'new\n');
    const result = refreshRepoCopy(f.name, f.env);
    assert.equal(result.status, 'refreshed');
    assert.equal(run(f.clone, ['rev-parse', 'HEAD']), run(f.clone, ['rev-parse', 'origin/main']));
    assert.deepEqual(result.copied, ['repo-a/descriptions.json', 'repo-a/pages', 'system-index.md']);
    const dest = path.join(f.env.WIKI_INDEX_STATE_DIR, 'index', f.name);
    assert.ok(fs.existsSync(path.join(dest, 'repo-a', 'pages', 'q.md')));
    assert.equal(fs.existsSync(path.join(dest, 'notes.txt')), false);
    assert.equal(fs.existsSync(path.join(dest, 'extra.md')), false);
    assert.equal(fs.existsSync(path.join(dest, 'repo-a', 'extra.md')), false);
    assert.equal(fs.existsSync(path.join(dest, '.hidden')), false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('a dirty copy is skipped with a reason', () => {
  const f = fixture();
  try {
    write(path.join(f.clone, 'scratch.txt'), 'local edit\n');
    assertSkipped(refreshRepoCopy(f.name, f.env), /^dirty/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('a copy with local commits the remote lacks is skipped with a reason', () => {
  const f = fixture();
  try {
    write(path.join(f.clone, 'local.txt'), 'local\n');
    run(f.clone, ['add', '-A']);
    run(f.clone, ['commit', '-q', '-m', 'local only']);
    assertSkipped(refreshRepoCopy(f.name, f.env), /^ahead/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('a copy on another branch is skipped with a reason', () => {
  const f = fixture();
  try {
    run(f.clone, ['checkout', '-q', '-b', 'feature']);
    assertSkipped(refreshRepoCopy(f.name, f.env), /^other branch/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('a copy held by an in-use marker is skipped with a reason', () => {
  const f = fixture();
  try {
    write(path.join(f.env.WIKI_INDEX_STATE_DIR, 'in-use', `${f.name}.lock`), 'held\n');
    assertSkipped(refreshRepoCopy(f.name, f.env), /^in use/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('the default dry-run gate writes nothing', () => {
  const f = fixture();
  try {
    const env = { ...f.env };
    delete env.AGENT_MANAGER_WIKI_NODE_REFRESH;
    pushNewCommit(f, path.join('repo-a', 'pages', 'q.md'), 'new\n');
    const before = run(f.clone, ['rev-parse', 'HEAD']);
    const result = refreshRepoCopy(f.name, env);
    assert.equal(result.status, 'dry-run');
    assert.equal(run(f.clone, ['rev-parse', 'HEAD']), before);
    assert.equal(fs.existsSync(f.env.WIKI_INDEX_STATE_DIR), false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('the on and off gate values each select their own behaviour, and off writes nothing', () => {
  assert.equal(nodeRefreshMode({ AGENT_MANAGER_WIKI_NODE_REFRESH: 'on' }), 'on');
  assert.equal(nodeRefreshMode({ AGENT_MANAGER_WIKI_NODE_REFRESH: 'off' }), 'off');
  const f = fixture();
  try {
    const env = { ...f.env, AGENT_MANAGER_WIKI_NODE_REFRESH: 'off' };
    pushNewCommit(f, path.join('repo-a', 'pages', 'q.md'), 'new\n');
    const before = run(f.clone, ['rev-parse', 'HEAD']);
    assert.deepEqual(refreshRepoCopy(f.name, env), { status: 'off' });
    assert.equal(run(f.clone, ['rev-parse', 'HEAD']), before);
    assert.equal(fs.existsSync(f.env.WIKI_INDEX_STATE_DIR), false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('hidden directories are never copied, and a visible directory is still copied', () => {
  const f = fixture();
  try {
    pushNewCommit(f, path.join('visible', 'descriptions.json'), '{}\n');
    const result = refreshRepoCopy(f.name, f.env);
    assert.equal(result.status, 'refreshed');
    assert.ok(result.copied.includes('visible/descriptions.json'));
    assert.ok(!result.copied.some((rel) => rel.startsWith('.hidden')));
    const dest = path.join(f.env.WIKI_INDEX_STATE_DIR, 'index', f.name);
    assert.ok(fs.existsSync(path.join(dest, 'visible', 'descriptions.json')));
    assert.equal(fs.existsSync(path.join(dest, '.hidden')), false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
