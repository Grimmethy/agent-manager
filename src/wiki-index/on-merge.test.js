'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { onBranchMerged, runOnMerge, fileFriction, inScope } = require('./on-merge.js');
const { tempDir, git, put, makeRepo, fakeWikilink, fakeChecker } = require('./fixture.js');

const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');

function world(t) {
  const dir = tempDir(t, 'onmerge');
  const origin = path.join(dir, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const repo = makeRepo(path.join(dir, 'sample'), { 'a.js': 'a\n', 'docs/index/sample.md': '# m\n' });
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@example.invalid');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'fetch', '-q', 'origin');
  const pipelineDir = path.join(dir, 'pipeline');
  // The friction queue is the projects list entry of this checkout.
  const own = path.join(dir, 'own');
  put(own, { 'task-domains.json': '{"adhoc":{}}' });
  const projects = path.join(dir, 'projects.json');
  fs.writeFileSync(projects, JSON.stringify([{ repoRoot: PACKAGE_ROOT, pipelineDir: own, domainsPath: path.join(own, 'task-domains.json') }]));
  const env = {
    WIKI_INDEX_STATE_DIR: path.join(dir, 'state'), AGENT_MANAGER_PIPELINE_DIR: pipelineDir, AGENT_MANAGER_PROJECTS_PATH: projects, WIKILINK_BIN: fakeWikilink(dir), ...fakeChecker(dir),
  };
  const call = async () => ({ response: 'Does a thing.' });
  const options = { env, pipelineDir, call, repos: [{ name: 'sample', repoRoot: repo }] };
  return { dir, repo, pipelineDir, own, env, options };
}
const filed = (w) => { try { return fs.readdirSync(path.join(w.own, 'queue', 'adhoc')); } catch { return []; } };
const heads = (w) => git(w.repo, 'ls-remote', '--heads', 'origin').trim().split('\n').length;

test('only this checkout or a repo with index pages is indexed, and off does nothing', async (t) => {
  const w = world(t);
  assert.strictEqual(inScope(PACKAGE_ROOT), true);
  assert.strictEqual(inScope(w.repo), true);
  const bare = makeRepo(path.join(w.dir, 'bare'), { a: 'a' });
  assert.deepStrictEqual(await onBranchMerged(bare, w.options), { action: 'skipped', reason: 'the repo has no index pages yet' });
  assert.strictEqual((await onBranchMerged(w.repo, { ...w.options, env: { ...w.env, WIKI_INDEX: 'off' } })).action, 'skipped');
  assert.ok(!fs.existsSync(w.env.WIKI_INDEX_STATE_DIR));
});

test('dry run generates and counts, publishes nothing and files nothing', async (t) => {
  const w = world(t);
  const out = await onBranchMerged(w.repo, w.options);
  const row = out.rows[0];
  assert.deepStrictEqual([out.action, row.mode, row.clean, row.reach.state], ['ran', 'dry-run', true, 'checked']);
  assert.ok(row.changed > 0 && !row.published);
  assert.ok(row.fetches.fetched >= 1, 'the run says how many repos it fetched');
  assert.strictEqual(row.fetches.shared, 0, 'and how many fetches it shared: none overlapped');
  assert.strictEqual(heads(w), 1);
  assert.ok(fs.readFileSync(path.join(w.env.WIKI_INDEX_STATE_DIR, 'on-merge.log'), 'utf8').includes('"clean":true'));
  const bad = await onBranchMerged(w.repo, { ...w.options, call: async () => ({ response: '' }), env: { ...w.env, WIKI_INDEX_STATE_DIR: path.join(w.dir, 'state2') } });
  assert.deepStrictEqual([bad.rows[0].clean, bad.rows[0].wouldFile], [false, true]);
  assert.deepStrictEqual(filed(w), []);
});

test('a missing description stops the run before publish and files one premium task, not repeated while open', async (t) => {
  const w = world(t);
  const env = { ...w.env, WIKI_INDEX: 'on' };
  const failing = { ...w.options, env, call: async () => ({ response: '' }) };
  const first = (await onBranchMerged(w.repo, failing)).rows[0];
  assert.strictEqual(first.published, undefined, 'a page with no description stops the run before publish');
  assert.match(first.problems[0], /a step failed: \d+ description\(s\) missing for page\(s\) /);
  assert.strictEqual(filed(w).length, 1);
  const task = JSON.parse(fs.readFileSync(path.join(w.own, 'queue', 'adhoc', filed(w)[0]), 'utf8'));
  assert.deepStrictEqual([task.premiumPriority, task.kind], [true, 'friction']);
  assert.ok(!task.promptContext.rawText.includes('sample') && !task.title.includes('sample'), 'another repo is not named in the task');
  const second = (await onBranchMerged(w.repo, failing)).rows[0];
  assert.deepStrictEqual(second.friction, { open: true });
  assert.strictEqual(filed(w).length, 1);
});

test('a page with no path is named (unnamed page) when its description is missing', async (t) => {
  const w = world(t);
  const env = { ...w.env, WIKI_INDEX: 'on' };
  const generate = async () => ({ changed: [], failed: [], missing: [{ path: '', status: 'failed', reason: 'no description' }] });
  const row = await runOnMerge(w.repo, { ...w.options, env, generate });
  assert.match(row.problems[0], /description\(s\) missing for page\(s\) \(unnamed page\); first reason: no description/);
  assert.ok(!row.problems[0].includes('[object Object]'), row.problems[0]);
  assert.strictEqual(row.published, undefined, 'the run stops before publish');
});

test('a step that throws files the task and leaves the counts as they were', async (t) => {
  const w = world(t);
  const env = { ...w.env, WIKI_INDEX: 'on' };
  const row = await runOnMerge(w.repo, { ...w.options, env, generate: async () => { throw new Error('planted'); } });
  assert.match(row.problems[0], /a step failed: planted/);
  assert.ok(row.friction.filed);
  assert.strictEqual(row.reach, undefined);
  assert.ok(!fs.existsSync(path.join(w.env.WIKI_INDEX_STATE_DIR, 'reach.json')));
});

test('a rejected earlier index branch stops the run before anything is generated, and files the friction task once', async (t) => {
  const w = world(t);
  const env = { ...w.env, WIKI_INDEX: 'on' };
  const reason = 'the earlier index branch agent/adhoc-wiki-index-pages-of-sample-1000 was rejected (needs-work)';
  const seen = [];
  const run = () => runOnMerge(w.repo, {
    ...w.options,
    env,
    rejected: () => reason,
    generate: async () => { seen.push('generate'); return { changed: [], failed: [], missing: [] }; },
    writeMap: async () => { seen.push('writeMap'); return { ok: true, written: false }; },
    publish: () => { seen.push('publish'); return { ok: true, action: 'none' }; },
  });
  const row = await run();
  assert.deepStrictEqual(seen, []);
  assert.deepStrictEqual([row.skipped, row.published, row.problems, row.reach], [true, { ok: false, reason }, [reason], undefined]);
  assert.ok(row.friction.filed);
  assert.strictEqual(filed(w).length, 1);
  assert.deepStrictEqual((await run()).friction, { open: true });
  assert.strictEqual(filed(w).length, 1);
  assert.ok(fs.readFileSync(path.join(env.WIKI_INDEX_STATE_DIR, 'on-merge.log'), 'utf8').includes('"skipped":true'));
  assert.deepStrictEqual(seen, []);
});

test('a check that throws, or finds no rejection, leaves the full run as it is', async (t) => {
  const w = world(t);
  const env = { ...w.env, WIKI_INDEX: 'on' };
  const { generateRepoIndex } = require('./generate.js');
  let checks = 0;
  let generated = 0;
  const publishes = [];
  const run = (verdict) => runOnMerge(w.repo, {
    ...w.options,
    env,
    rejected: () => { checks += 1; return verdict(); },
    generate: async (...args) => { generated += 1; return generateRepoIndex(...args); },
    publish: (repo, pages) => { publishes.push(pages.length); return { ok: true, action: 'none' }; },
  });
  const thrown = await run(() => { throw new Error('no origin'); });
  const none = await run(() => null);
  assert.strictEqual(checks, 2);
  assert.strictEqual(generated, 2);
  assert.strictEqual(publishes.length, 2);
  for (const row of [thrown, none]) {
    assert.strictEqual(row.skipped, undefined);
    assert.strictEqual(row.published.ok, true);
  }
});

test('with publishing off the earlier index branch is not looked at', async (t) => {
  const w = world(t);
  let checks = 0;
  const row = await runOnMerge(w.repo, { ...w.options, rejected: () => { checks += 1; return 'x'; } });
  assert.strictEqual(checks, 0);
  assert.strictEqual(row.skipped, undefined);
  assert.strictEqual(row.mode, 'dry-run');
});

test('the task for this repo carries the reasons', (t) => {
  const w = world(t);
  const out = fileFriction(PACKAGE_ROOT, ['page not generated: x: planted reason'], w.env);
  const task = JSON.parse(fs.readFileSync(path.join(w.own, 'queue', 'adhoc', `${out.filed}.json`), 'utf8'));
  assert.match(task.promptContext.rawText, /planted reason/);
});

test('the sweep gets its own process at once, with the pipeline folder for the arbiter', async (t) => {
  const w = world(t);
  const spawned = [];
  const spawn = (cmd, args, options) => { spawned.push([cmd, args, options]); return { on() {}, unref() {} }; };
  assert.deepStrictEqual(await onBranchMerged(w.repo, { ...w.options, detach: true, spawn }), { action: 'started' });
  assert.deepStrictEqual(spawned[0][1].slice(1), [w.repo, '--pipeline-dir', w.pipelineDir]);
  assert.deepStrictEqual([spawned[0][2].detached, spawned[0][2].env.AGENT_MANAGER_PIPELINE_DIR], [true, w.pipelineDir]);
});

test('a merge during a run is run after it; a lock of a process that is gone is taken over', async (t) => {
  const w = world(t);
  let runs = 0;
  let during = null;
  const generate = async () => {
    runs += 1;
    if (runs === 1) during = await onBranchMerged(w.repo, { ...w.options, generate, alive: () => true });
    return { changed: [], failed: [], missing: [] };
  };
  const out = await onBranchMerged(w.repo, { ...w.options, generate, alive: () => true });
  assert.deepStrictEqual([during.action, runs, out.rows.length], ['queued', 2, 2]);
  fs.writeFileSync(path.join(w.env.WIKI_INDEX_STATE_DIR, 'on-merge-sample.lock'), '999999999');
  assert.strictEqual((await onBranchMerged(w.repo, { ...w.options, generate })).action, 'ran');
});

const MAP = 'docs/agents/codebase-map.md';

test('a merge in a repo without a map writes one on the same branch and records which repos have none', async (t) => {
  const w = world(t);
  const env = { ...w.env, WIKI_INDEX: 'on' };
  const row = (await onBranchMerged(w.repo, { ...w.options, env })).rows[0];
  assert.deepStrictEqual([row.clean, row.mapWritten, row.published.action], [true, true, 'published'], JSON.stringify(row));
  git(w.repo, 'fetch', '-q', 'origin');
  assert.ok(git(w.repo, 'show', `origin/${row.published.branch}:${MAP}`).includes('[[doc/index/sample-root]]'));
  const status = JSON.parse(fs.readFileSync(path.join(env.WIKI_INDEX_STATE_DIR, 'map-status.json'), 'utf8'));
  assert.deepStrictEqual(status.repos.map((r) => [r.name, r.hasMap]), [['sample', false]]);
});

test('a map that cannot be written files the task, and the pages still go out', async (t) => {
  const w = world(t);
  const env = { ...w.env, WIKI_INDEX: 'on' };
  const thrown = await runOnMerge(w.repo, { ...w.options, env, writeMap: async () => { throw new Error('planted map'); } });
  assert.match(thrown.problems[0], /the codebase map was not written: planted map/);
  assert.deepStrictEqual([thrown.published.action, !!thrown.friction.filed], ['published', true]);
  const refused = await runOnMerge(w.repo, { ...w.options, env, writeMap: async () => ({ ok: false, written: false, reason: 'no plan' }) });
  assert.match(refused.problems[0], /no plan/);
});

test('a detached run keeps the arbiter in this checkout instances folder', async (t) => {
  const w = world(t);
  const spawned = [];
  const spawn = (cmd, args, options) => { spawned.push(options.env); return { on() {}, unref() {} }; };
  await onBranchMerged(w.repo, { ...w.options, detach: true, spawn });
  assert.strictEqual(spawned[0].AGENT_MANAGER_INSTANCES_DIR, path.join(PACKAGE_ROOT, 'instances'));
});

test('a detached run does no git work in the caller: the status page and the scope check belong to the new process', async (t) => {
  const w = world(t);
  const spawn = () => ({ on() {}, unref() {} });
  // With an origin that cannot be reached any fetch in the caller would fail loudly or hang; the folder does not even exist here.
  const refresh = () => { throw new Error('the caller must not refresh'); };
  assert.deepStrictEqual(await onBranchMerged(path.join(w.repo, 'not-there'), { ...w.options, detach: true, spawn, refresh }), { action: 'started' });
});

test('the status page is refreshed by one run at a time; a merge meanwhile makes the running one read again', (t) => {
  const w = world(t);
  const { refreshOneAtATime } = require('./on-merge.js');
  const lock = path.join(w.env.WIKI_INDEX_STATE_DIR, 'feature-status.lock');
  fs.mkdirSync(w.env.WIKI_INDEX_STATE_DIR, { recursive: true });
  fs.writeFileSync(lock, '4242');
  let runs = 0;
  assert.deepStrictEqual(refreshOneAtATime(w.env, { alive: () => true, refresh: () => { runs += 1; } }), { queued: true });
  assert.strictEqual(runs, 0);
  const refresh = () => { runs += 1; if (runs === 1) fs.writeFileSync(`${lock}.again`, ''); return { ok: true }; };
  assert.deepStrictEqual(refreshOneAtATime(w.env, { alive: () => false, refresh }), { ok: true });   // the holder is gone: taken over, and the mark left meanwhile is honoured
  assert.strictEqual(runs, 2);
  assert.ok(!fs.existsSync(lock) && !fs.existsSync(`${lock}.again`));
});

const logRows = (stateDir) => fs.readFileSync(path.join(stateDir, 'on-merge.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('runOnMerge appends a JSON row with clean true to on-merge.log', async (t) => {
  const w = world(t);
  const row = await runOnMerge(w.repo, w.options);
  assert.strictEqual(row.clean, true, JSON.stringify(row.problems));
  const rows = logRows(w.env.WIKI_INDEX_STATE_DIR);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].clean, true);
  assert.strictEqual(rows[0].repo, 'sample');
});

test('a failed run appends a row with clean false and no clean true entry to on-merge.log', async (t) => {
  const w = world(t);
  const stateDir = path.join(w.dir, 'state-fail');
  const row = await runOnMerge(w.repo, { ...w.options, env: { ...w.env, WIKI_INDEX_STATE_DIR: stateDir }, call: async () => ({ response: '' }) });
  assert.strictEqual(row.clean, false);
  const rows = logRows(stateDir);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].clean, false);
  assert.strictEqual(rows.filter((r) => r.clean === true).length, 0);
});

// inScope: a true and a false case for each head kind (ref, local, unreadable) and for the bare-repo skip, each asserted directly.
test('inScope is true for a checkout with the page on origin or in its folder, and false for a folder, origin base or unreadable head without it', (t) => {
  const w = world(t);
  const { resolveHead } = require('./remote-head.js');
  assert.strictEqual(resolveHead(w.repo).kind, 'ref');
  assert.strictEqual(inScope(w.repo), true);
  const local = makeRepo(path.join(w.dir, 'l1', 'sample'), { 'docs/index/sample.md': '# m\n' });
  assert.strictEqual(resolveHead(local).kind, 'local');
  assert.strictEqual(inScope(local), true);
  const bare = makeRepo(path.join(w.dir, 'l2', 'bare'), { a: 'a' });
  assert.strictEqual(resolveHead(bare).kind, 'local');
  assert.strictEqual(inScope(bare), false);
  const noPage = makeRepo(path.join(w.dir, 'l3', 'sample'), { 'a.js': 'a\n' });
  assert.strictEqual(inScope(noPage), false);
  const origin2 = path.join(w.dir, 'origin2.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin2]);
  const lacks = makeRepo(path.join(w.dir, 'l4', 'sample'), { 'a.js': 'a\n' });
  git(lacks, 'remote', 'add', 'origin', origin2);
  git(lacks, 'push', '-q', 'origin', 'main');
  assert.strictEqual(resolveHead(lacks).kind, 'ref');
  assert.strictEqual(inScope(lacks), false);
  const origin3 = path.join(w.dir, 'origin3.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin3]);
  const unread = makeRepo(path.join(w.dir, 'l5', 'sample'), { 'docs/index/sample.md': '# m\n' });
  git(unread, 'remote', 'add', 'origin', origin3);
  assert.strictEqual(resolveHead(unread).kind, 'unreadable');
  assert.strictEqual(inScope(unread), false);
});

// ownQueue, seen through the queue that fileFriction hands to queueAdhocTask: the stub records it and writes nothing.
test('the friction queue is this checkout pipeline folder when the projects entry matches, and the package fallback otherwise', (t) => {
  const w = world(t);
  const qat = require('../queue-adhoc-task.js');
  const real = qat.queueAdhocTask;
  const captured = (env) => {
    let got = null;
    qat.queueAdhocTask = (task, queue) => { got = queue; return { record: { id: 'stub' } }; };
    try { fileFriction(w.repo, ['x'], env); } finally { qat.queueAdhocTask = real; }
    return got;
  };
  let n = 0;
  const envWith = (text) => { n += 1; const file = path.join(w.dir, `projects-${n}.json`); fs.writeFileSync(file, text); return { ...w.env, AGENT_MANAGER_PROJECTS_PATH: file }; };
  const fallback = { pipelineDir: PACKAGE_ROOT, domainsPath: path.join(PACKAGE_ROOT, 'task-domains.json') };
  assert.deepStrictEqual(captured(envWith(JSON.stringify([{ repoRoot: PACKAGE_ROOT, pipelineDir: w.own, domainsPath: path.join(w.own, 'my-domains.json') }]))), { pipelineDir: w.own, domainsPath: path.join(w.own, 'my-domains.json') });
  assert.deepStrictEqual(captured(envWith(JSON.stringify([{ repoRoot: PACKAGE_ROOT, pipelineDir: w.own }]))), { pipelineDir: w.own, domainsPath: path.join(w.own, 'task-domains.json') });
  assert.deepStrictEqual(captured(envWith(JSON.stringify([{ repoRoot: w.repo, pipelineDir: w.own }]))), fallback);
  assert.deepStrictEqual(captured(envWith(JSON.stringify([{ repoRoot: PACKAGE_ROOT }]))), fallback);
  assert.deepStrictEqual(captured(envWith('not json')), fallback);
});

// openTask, seen through fileFriction: a matching task in an open state holds the friction task; the same task in done does not.
test('a friction task is held while a matching task is open, and filed again once that task is in done', (t) => {
  const w = world(t);
  const first = fileFriction(w.repo, ['x'], w.env);
  assert.ok(first.filed);
  assert.deepStrictEqual(fileFriction(w.repo, ['x'], w.env), { open: true });
  fs.mkdirSync(path.join(w.own, 'queue', 'done'), { recursive: true });
  fs.renameSync(path.join(w.own, 'queue', 'adhoc', `${first.filed}.json`), path.join(w.own, 'queue', 'done', `${first.filed}.json`));
  const again = fileFriction(w.repo, ['x'], w.env);
  assert.strictEqual(again.open, undefined);
  assert.ok(again.filed);
});

// mapInCheckout, seen through the reach state of a run in on mode: pending-map until the map is in the checkout and on origin.
test('the reach waits for the codebase map to be in the checkout and on origin, and counts once it is', async (t) => {
  const { MAP_REL } = require('../codebase-map-check.js');
  const w = world(t);
  const base = { ...w.options, env: { ...w.env, WIKI_INDEX: 'on' }, writeMap: async () => ({ ok: true, written: false }), publish: () => ({ ok: true, action: 'none' }) };
  assert.strictEqual((await runOnMerge(w.repo, base)).reach.state, 'pending-map');
  put(w.repo, { [MAP_REL]: '# map\n' });
  git(w.repo, 'add', '-A');
  git(w.repo, 'commit', '-q', '-m', 'map');
  git(w.repo, 'push', '-q', 'origin', 'main');
  assert.strictEqual((await runOnMerge(w.repo, base)).reach.state, 'checked');
});
