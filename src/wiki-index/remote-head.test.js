'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { resolveHead, showFile } = require('./remote-head.js');
const { listFiles } = require('./files.js');
const { writeSystemIndex } = require('./system.js');
const { mapStatus } = require('./map-status.js');
const { measureReach } = require('./reach.js');
const { tempDir, git, put, fakeWikilink } = require('./fixture.js');

const MAP = 'docs/agents/codebase-map.md';
const PAGE = 'docs/index/lag.md';

// A repo whose local checkout is on an old side branch, one commit AHEAD of what it knew and BEHIND origin, dirty, with base branch
// `base`. The map page and an index page exist only on origin's head. -> { dir, local, before }
function laggingRepo(t, base) {
  const dir = tempDir(t, 'lag');
  const origin = path.join(dir, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', base, origin]);
  const work = path.join(dir, 'work');
  execFileSync('git', ['clone', '-q', origin, work]);
  put(work, { 'a.js': 'a\n' });
  git(work, 'checkout', '-q', '-b', base);
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'start');
  git(work, 'push', '-q', 'origin', base);
  const local = path.join(dir, 'lag');
  execFileSync('git', ['clone', '-q', origin, local]);
  // The local checkout moves to a side branch with an unpushed commit and a dirty file: it cannot fast-forward.
  git(local, 'checkout', '-q', '-b', 'agent/old');
  put(local, { 'local-only.js': 'x\n' });
  git(local, 'add', '-A');
  git(local, 'commit', '-q', '-m', 'unpushed');
  put(local, { 'a.js': 'dirty\n' });
  // The remote moves on: the map and the index page land.
  put(work, { [MAP]: '| What | Context |\n|---|---|\n| `a.js` | [[doc/index/lag]] |\n', [PAGE]: '# lag\n\n<!-- wiki-index:start -->\n- `a.js` -- a file\n<!-- wiki-index:end -->\n' });
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'pages');
  git(work, 'push', '-q', 'origin', base);
  return { dir, local, origin };
}

const snapshot = (dir) => `${git(dir, 'rev-parse', 'HEAD', '--abbrev-ref', 'HEAD').trim()}|${git(dir, 'status', '--porcelain=v1')}|${fs.readFileSync(path.join(dir, 'a.js'), 'utf8')}`;

for (const base of ['main', 'master']) {
  test(`a checkout behind origin (base ${base}) is read from the remote head, and the checkout is left as it was`, (t) => {
    const { dir, local } = laggingRepo(t, base);
    const env = { WIKI_INDEX_STATE_DIR: path.join(dir, 'state') };
    const before = snapshot(local);
    // origin/HEAD is not always set: the base is then found by name.
    git(local, 'remote', 'set-head', 'origin', '-d');
    assert.strictEqual(fs.existsSync(path.join(local, PAGE)), false);

    const head = resolveHead(local);
    assert.strictEqual(head.kind, 'ref');
    assert.strictEqual(head.base, base);
    assert.match(showFile(local, head.ref, PAGE), /# lag/);

    const system = writeSystemIndex([{ name: 'lag', repoRoot: local }], { env });
    assert.deepStrictEqual([system.indexed, system.notIndexed], [['lag'], []]);

    const status = mapStatus({ env, repos: [{ name: 'lag', repoRoot: local }], check: (root) => ({ map: fs.existsSync(path.join(root, MAP)) ? 'present' : 'missing', missing: [], drifted: [], overruns: [], links: { checked: true, unresolved: [], malformed: [] } }) });
    assert.deepStrictEqual([status.repos[0].state, status.repos[0].hasMap], ['read', true]);

    const files = listFiles(local, { ref: head.ref });
    assert.deepStrictEqual(files.files.map((f) => f.path).sort(), ['a.js', MAP, PAGE]);
    const reach = measureReach(local, { env: { ...env, WIKILINK_BIN: fakeWikilink(dir) }, repoName: 'lag' });
    assert.strictEqual(reach.state, 'checked');
    assert.strictEqual(reach.files, 3);
    assert.ok(!reach.islandPaths.includes('local-only.js'));
    assert.deepStrictEqual(reach.islandPaths, [MAP], 'the index page of the remote head is read: it reaches a.js');

    assert.strictEqual(snapshot(local), before, 'the checkout is not changed');
  });
}

test('an origin that cannot be read is named "remote unreadable", never "no map page"; a repo with no origin is read in place', (t) => {
  const { dir, local } = laggingRepo(t, 'main');
  const env = { WIKI_INDEX_STATE_DIR: path.join(dir, 'state') };
  git(local, 'remote', 'set-url', 'origin', path.join(dir, 'gone.git'));
  git(local, 'update-ref', '-d', 'refs/remotes/origin/main');
  git(local, 'update-ref', '-d', 'refs/remotes/origin/HEAD');
  const system = writeSystemIndex([{ name: 'lag', repoRoot: local }], { env });
  assert.deepStrictEqual(system.indexed, []);
  assert.match(system.notIndexed[0].reason, /^remote unreadable/);
  const status = mapStatus({ env, repos: [{ name: 'lag', repoRoot: local }] });
  assert.strictEqual(status.repos[0].state, 'unreadable');
  assert.match(status.repos[0].reason, /^remote unreadable/);
  const reach = measureReach(local, { env: { ...env, WIKILINK_BIN: fakeWikilink(dir) }, repoName: 'lag' });
  assert.strictEqual(reach.state, 'unchecked');
  assert.match(reach.reason, /remote unreadable/);

  const solo = tempDir(t, 'solo');
  put(solo, { [PAGE.replace('lag', 'solo')]: '# solo\n' });
  execFileSync('git', ['init', '-q', '-b', 'main', solo]);
  assert.strictEqual(resolveHead(solo).kind, 'local');
  assert.deepStrictEqual(writeSystemIndex([{ name: 'solo', repoRoot: solo }], { env }).indexed, ['solo']);
});

// Each run is its own process, as on a merge. A wrapper named git in front of the real one writes a line per fetch and can make it slow or fail.
function fetchWorld(t) {
  const world = laggingRepo(t, 'main');
  const bin = path.join(world.dir, 'bin');
  const log = path.join(world.dir, 'fetches');
  const real = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  put(bin, { git: `#!/bin/bash\nfor a in "$@"; do if [ "$a" = fetch ]; then echo "$$" >> '${log}'; sleep "\${FAKE_SLOW:-0}"; [ -n "$FAKE_FAIL" ] && { echo no-network >&2; exit 1; }; fi; done\nexec '${real}' "$@"\n` });
  fs.chmodSync(path.join(bin, 'git'), 0o755);
  const run = (env = {}) => new Promise((resolve, reject) => {
    const code = `const m = require(${JSON.stringify(path.join(__dirname, 'remote-head.js'))}); const head = m.resolveHead(${JSON.stringify(world.local)}); console.log(JSON.stringify({ head, counts: m.fetchCounts }))`;
    execFile(process.execPath, ['-e', code], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env } }, (e, out) => (e ? reject(e) : resolve(JSON.parse(out))));
  });
  const mark = path.join(world.local, '.git', 'wiki-index-fetch');
  return { ...world, run, mark, fetches: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0) };
}

test('runs that overlap share one fetch; a run that starts later fetches again', async (t) => {
  const w = fetchWorld(t);
  const all = await Promise.all([1, 2, 3, 4].map(() => w.run({ FAKE_SLOW: '1.5' })));
  // The first fetch starts before the last process may have started, so at most one more is needed; never one per run.
  assert.ok(w.fetches() <= 2, `${w.fetches()} fetches for 4 runs`);
  assert.strictEqual(all.reduce((n, r) => n + r.counts.shared, 0), 4 - w.fetches());
  for (const r of all) assert.strictEqual(r.head.kind, 'ref');
  const before = w.fetches();
  assert.deepStrictEqual((await w.run()).counts, { fetched: 1, shared: 0 });
  assert.strictEqual(w.fetches(), before + 1);
});

test('only a good fetch that started after the run did is shared', async (t) => {
  const w = fetchWorld(t);
  fs.writeFileSync(w.mark, `${Date.now() - 1000}\n`);
  assert.deepStrictEqual((await w.run()).counts, { fetched: 1, shared: 0 }, 'started before the run');
  fs.writeFileSync(w.mark, `${Date.now() + 3600 * 1000}\n`);
  assert.deepStrictEqual((await w.run()).counts, { fetched: 1, shared: 0 }, 'a time in the future');
  fs.writeFileSync(w.mark, 'garbage\n');
  assert.deepStrictEqual((await w.run()).counts, { fetched: 1, shared: 0 }, 'not a time');
  const good = fs.readFileSync(w.mark, 'utf8');
  const failed = await w.run({ FAKE_FAIL: '1' });
  assert.deepStrictEqual([failed.head.stale, failed.counts], ['no-network', { fetched: 0, shared: 0 }]);
  assert.strictEqual(fs.readFileSync(w.mark, 'utf8'), good, 'a failed fetch is not recorded as a good one');
});

test('with no place for the lock the run fetches alone', async (t) => {
  const w = fetchWorld(t);
  fs.mkdirSync(w.mark);
  assert.deepStrictEqual((await w.run()).counts, { fetched: 1, shared: 0 });
  assert.strictEqual(w.fetches(), 1);
});
