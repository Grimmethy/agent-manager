'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { rollout } = require('./rollout.js');
const { tempDir, git, put, makeRepo, fakeWikilink, fakeChecker } = require('./fixture.js');
const { MAP_REL } = require('../codebase-map-check.js');

const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');

function world(t) {
  const dir = tempDir(t, 'rollout');
  const own = makeRepo(path.join(dir, 'own'), { 'a.js': 'a\n' });
  const copy = makeRepo(path.join(dir, 'copied'), { 'lib/x.js': 'x' });
  const same = makeRepo(path.join(dir, 'other', 'own'), { 'b.js': 'b\n' });
  const env = {
    WIKI_INDEX_STATE_DIR: path.join(dir, 'state'),
    AGENT_MANAGER_PROJECTS_PATH: path.join(dir, 'projects.json'),
    WIKILINK_BIN: fakeWikilink(dir),
    ...fakeChecker(dir),
  };
  const repos = [
    { name: 'own', repoRoot: own },
    { name: 'copied', repoRoot: copy, copy: true },
    { name: 'own', repoRoot: same },
    { name: 'gone', repoRoot: path.join(dir, 'gone') },
  ];
  const asked = [];
  const call = async (o) => { asked.push(/File: (.*)/.exec(o.prompt)[1]); return { response: 'Does a thing.' }; };
  return { dir, own, copy, env, repos, asked, call };
}
const tracked = (repo) => git(repo, 'status', '--porcelain');

test('every repo is indexed, one failure is named and the run goes on, and a second run asks nothing again', async (t) => {
  const w = world(t);
  const seen = [];
  const out = await rollout({ env: w.env, repos: w.repos, call: w.call, onRow: (r) => seen.push(r.name) });
  assert.deepStrictEqual([out.mode, out.ok], ['dry-run', false]);
  const got = out.rows.map((r) => [r.name, r.kind, r.ok]);
  const want = [
    ['own', 'own', true],
    ['copied', 'copy', true],
    ['own', 'own', false],
    ['gone', 'own', false],
  ];
  assert.deepStrictEqual(got, want, JSON.stringify(out));
  assert.match(out.rows[2].reason, /used by another/);
  assert.ok(out.rows[3].reason);
  assert.deepStrictEqual(seen, ['own', 'copied', 'own', 'gone']);
  assert.ok(out.rows[0].mapWritten);
  assert.deepStrictEqual([tracked(w.own), tracked(w.copy)], ['', ''], 'a dry run writes into no repo');
  assert.ok(fs.existsSync(path.join(w.env.WIKI_INDEX_STATE_DIR, 'forks', 'copied.md')));
  assert.ok(fs.readFileSync(path.join(w.env.WIKI_INDEX_STATE_DIR, 'system-index.md'), 'utf8').includes('[[doc/forks/copied'));
  assert.ok(fs.existsSync(path.join(w.env.WIKI_INDEX_STATE_DIR, 'map-status.json')));
  const before = w.asked.length;
  await rollout({ env: w.env, repos: w.repos, call: w.call });
  assert.strictEqual(w.asked.length, before);
});

test('only the folders asked for are indexed; off does nothing; an unreadable list is said', async (t) => {
  const w = world(t);
  const out = await rollout({ env: w.env, repos: w.repos, call: w.call, only: [w.copy] });
  assert.deepStrictEqual(out.rows.map((r) => r.name), ['copied']);
  assert.deepStrictEqual(await rollout({ env: { ...w.env, WIKI_INDEX: 'off' }, repos: w.repos }), { ok: true, mode: 'off', rows: [] });
  assert.match((await rollout({ env: w.env })).reason, /projects list/);
});

test('switched on, a repo with a remote is published once', async (t) => {
  const w = world(t);
  const origin = path.join(w.dir, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  git(w.own, 'config', 'user.name', 't');
  git(w.own, 'config', 'user.email', 't@example.invalid');
  git(w.own, 'remote', 'add', 'origin', origin);
  git(w.own, 'push', '-q', 'origin', 'main');
  const env = { ...w.env, WIKI_INDEX: 'on', WIKI_INDEX_ROLLOUT: 'on' };
  const repos = [{ name: 'own', repoRoot: w.own, pipelineDir: path.join(w.dir, 'pipeline') }];
  const first = await rollout({ env, repos, call: w.call });
  assert.deepStrictEqual([first.mode, first.rows[0].published], ['on', 'published'], JSON.stringify(first));
  assert.strictEqual((await rollout({ env, repos, call: w.call })).rows[0].published, 'waiting');
});

test('registering a repo runs the map step and still succeeds when that step fails, saying so', (t) => {
  const dir = tempDir(t, 'register');
  const pkg = path.join(dir, 'pkg');
  put(pkg, {
    'scripts/register-project.sh': fs.readFileSync(path.join(PACKAGE_ROOT, 'scripts', 'register-project.sh'), 'utf8'),
    'src/task-domains-registry.js': 'exports.getStandardDomains = () => ({});\n',
    'src/wiki-index/codebase-map.js': "console.log('map step ' + process.argv.slice(2).join(' ')); process.exit(Number(process.env.STUB_EXIT || 0));\n",
  });
  fs.mkdirSync(path.join(dir, 'pipe'));
  const script = path.join(pkg, 'scripts', 'register-project.sh');
  const run = (exit) => {
    const args = [script, 'n', '/some/repo', path.join(dir, 'pipe-' + exit)];
    const env = { ...process.env, SECOND_BRAIN_DIR: path.join(dir, 'brain'), STUB_EXIT: String(exit) };
    return require('child_process').spawnSync('bash', args, { encoding: 'utf8', env });
  };
  fs.mkdirSync(path.join(dir, 'pipe-0'));
  fs.mkdirSync(path.join(dir, 'pipe-1'));
  const fine = run(0);
  assert.strictEqual(fine.status, 0, fine.stderr);
  assert.ok(fine.stdout.includes(`map step /some/repo --pipeline-dir ${path.join(dir, 'pipe-0')}`), fine.stdout);
  assert.ok(!fine.stderr.includes('map step failed'));
  const failed = run(1);
  assert.strictEqual(failed.status, 0, failed.stderr);
  assert.match(failed.stderr, /the map step failed/);
  assert.ok(JSON.parse(fs.readFileSync(path.join(pkg, 'projects.json'), 'utf8')).some((e) => e.repoRoot === '/some/repo'));
});

test('a publish whose codebase map is not merged reports pending-map; once the map is in the checkout it reports the islands count', async (t) => {
  const w = world(t);
  const origin = path.join(w.dir, 'origin-map.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  git(w.own, 'config', 'user.name', 't');
  git(w.own, 'config', 'user.email', 't@example.invalid');
  git(w.own, 'remote', 'add', 'origin', origin);
  git(w.own, 'push', '-q', 'origin', 'main');
  const env = { ...w.env, WIKI_INDEX: 'on', WIKI_INDEX_ROLLOUT: 'on' };
  const repos = [{ name: 'own', repoRoot: w.own, pipelineDir: path.join(w.dir, 'pipeline') }];
  const first = await rollout({ env, repos, call: w.call });
  assert.strictEqual(first.rows[0].reach.state, 'pending-map', JSON.stringify(first));
  assert.strictEqual(first.rows[0].reach.islands, undefined);
  put(w.own, { [MAP_REL]: '# Codebase Map\n' });
  git(w.own, 'add', '-A');
  git(w.own, 'commit', '-q', '-m', 'merge the codebase map');
  git(w.own, 'push', '-q', 'origin', 'main');
  const second = await rollout({ env, repos, call: w.call });
  assert.strictEqual(typeof second.rows[0].reach.islands, 'number', JSON.stringify(second));
});

test('the projects list gives each repo the folder its task records go into', (t) => {
  const dir = tempDir(t, 'rollout-list');
  const list = path.join(dir, 'projects.json');
  fs.writeFileSync(list, JSON.stringify([{ repoRoot: '/a', pipelineDir: '/a-pipeline' }, { repoRoot: '/b' }]));
  const { registeredRepos } = require('./state.js');
  assert.deepStrictEqual(registeredRepos({ AGENT_MANAGER_PROJECTS_PATH: list }).map((r) => r.pipelineDir), ['/a-pipeline', undefined]);
});

test('a codebase map that is only in the checkout, not on origin, is still pending-map', async (t) => {
  const w = world(t);
  const origin = path.join(w.dir, 'origin-checkout-map.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  git(w.own, 'config', 'user.name', 't');
  git(w.own, 'config', 'user.email', 't@example.invalid');
  git(w.own, 'remote', 'add', 'origin', origin);
  git(w.own, 'push', '-q', 'origin', 'main');
  put(w.own, { [MAP_REL]: '# Codebase Map\n' });
  const env = { ...w.env, WIKI_INDEX: 'on', WIKI_INDEX_ROLLOUT: 'on' };
  const repos = [{ name: 'own', repoRoot: w.own, pipelineDir: path.join(w.dir, 'pipeline') }];
  const out = await rollout({ env, repos, call: w.call });
  assert.strictEqual(out.rows[0].reach.state, 'pending-map', JSON.stringify(out));
});

test('a repo with no origin counts its codebase map from its own folder, not pending-map', async (t) => {
  const w = world(t);
  put(w.own, { [MAP_REL]: '# Codebase Map\n' });
  const env = { ...w.env, WIKI_INDEX: 'on', WIKI_INDEX_ROLLOUT: 'on' };
  const repos = [{ name: 'own', repoRoot: w.own, pipelineDir: path.join(w.dir, 'pipeline') }];
  const out = await rollout({ env, repos, call: w.call });
  assert.ok(out.rows[0].reach, JSON.stringify(out));
  assert.notStrictEqual(out.rows[0].reach.state, 'pending-map', JSON.stringify(out));
});

test('each repo row counts its files whose model call failed; the other repos still run, in the same order', async (t) => {
  const w = world(t);
  const second = makeRepo(path.join(w.dir, 'second'), { 'b.js': 'b\n' });
  const repos = [w.repos[0], w.repos[1], { name: 'second', repoRoot: second }, w.repos[3]];
  const call = async (o) => {
    if (o.prompt.includes('a.js')) throw new Error('boom');
    return /one JSON object per line/.test(o.prompt) ? { response: '{"id":1,"d":"Does a thing."}' } : { response: 'Does a thing.' };
  };
  const seen = [];
  const out = await rollout({ env: w.env, repos, call, onRow: (r) => seen.push(r.name) });
  assert.deepStrictEqual(seen, ['own', 'copied', 'second', 'gone'], 'the roll-out order is unchanged');
  assert.deepStrictEqual(out.rows.map((r) => [r.name, r.failedFiles]), [['own', 1], ['copied', 0], ['second', 0], ['gone', 0]], JSON.stringify(out));
  assert.strictEqual(out.rows[0].ok, false, 'a failed file makes its repo not clean');
  assert.strictEqual(out.rows[2].ok, true, 'the next repo still runs and succeeds');
});
